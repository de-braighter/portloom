package runtime

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"math/rand/v2"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
)

const maxUpstreamResponseBytes = 10 << 20

var pathPlaceholderPattern = regexp.MustCompile(`\{([^}]+)\}`)

// UpstreamClientConfig configures base URL, headers, and optional timeout override for one upstream.
type UpstreamClientConfig struct {
	BaseURL        string
	DefaultHeaders map[string]string
	Timeout        time.Duration
}

// NetHTTPBindingInvoker implements HTTPBindingInvoker on standard net/http with
// per-upstream timeouts and bounded exponential retry ONLY for idempotent verbs
// (GET/PUT/DELETE) or POST/PATCH carrying an Idempotency-Key.
type NetHTTPBindingInvoker struct {
	Document  *spec.Document
	Upstreams map[string]UpstreamClientConfig
	Client    *http.Client
}

func NewNetHTTPBindingInvoker(doc *spec.Document, upstreams map[string]UpstreamClientConfig) *NetHTTPBindingInvoker {
	return &NetHTTPBindingInvoker{
		Document:  doc,
		Upstreams: upstreams,
		Client:    &http.Client{},
	}
}

func (inv *NetHTTPBindingInvoker) Invoke(
	ctx context.Context,
	_ string,
	_ string,
	binding *spec.HTTPBinding,
	op *spec.HTTPOp,
	key string,
	requestPayload any,
	idempotencyKey string,
	execCtx core.ExecutionContext,
) (any, bool, error) {
	upstreamName := binding.Upstream
	cfg, ok := inv.Upstreams[upstreamName]
	if !ok || strings.TrimSpace(cfg.BaseURL) == "" {
		return nil, false, perrors.UpstreamError(upstreamName, 503, false,
			fmt.Sprintf("no base URL configured for upstream '%s'", upstreamName), nil)
	}

	upSpec := inv.Document.Extension.Upstreams[upstreamName]
	method, pathTpl, err := inv.resolveMethodAndPath(upstreamName, op)
	if err != nil {
		return nil, false, err
	}
	resolvedPath, err := substitutePathParams(pathTpl, key, requestPayload)
	if err != nil {
		return nil, false, err
	}
	targetURL := strings.TrimRight(cfg.BaseURL, "/") + resolvedPath

	timeout := 2 * time.Second
	if cfg.Timeout > 0 {
		timeout = cfg.Timeout
	} else if upSpec.Resilience != nil && upSpec.Resilience.Timeout > 0 {
		timeout = upSpec.Resilience.Timeout
	}

	var retryPolicy *spec.RetryPolicy
	if upSpec.Resilience != nil {
		retryPolicy = upSpec.Resilience.Retry
	}
	isIdempotent := method == "GET" || method == "PUT" || method == "DELETE" || strings.TrimSpace(idempotencyKey) != ""
	maxAttempts := 1
	if retryPolicy != nil && retryPolicy.MaxAttempts > 1 && isIdempotent {
		maxAttempts = retryPolicy.MaxAttempts
	}

	var bodyBytes []byte
	if method != "GET" && method != "DELETE" && requestPayload != nil {
		bodyBytes, err = json.Marshal(requestPayload)
		if err != nil {
			return nil, false, fmt.Errorf("marshal upstream request: %w", err)
		}
	}

	client := inv.Client
	if client == nil {
		client = &http.Client{}
	}

	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		reqCtx, cancel := context.WithTimeout(ctx, timeout)
		var bodyReader io.Reader
		if len(bodyBytes) > 0 {
			bodyReader = bytes.NewReader(bodyBytes)
		}
		req, reqErr := http.NewRequestWithContext(reqCtx, method, targetURL, bodyReader)
		if reqErr != nil {
			cancel()
			return nil, false, reqErr
		}
		req.Header.Set("Accept", "application/json, application/problem+json")
		if len(bodyBytes) > 0 {
			req.Header.Set("Content-Type", "application/json")
		}
		for k, v := range cfg.DefaultHeaders {
			req.Header.Set(k, v)
		}
		if idempotencyKey != "" {
			req.Header.Set("Idempotency-Key", idempotencyKey)
		}
		if execCtx.CorrelationID != "" {
			req.Header.Set("X-Correlation-Id", execCtx.CorrelationID)
		}
		if execCtx.Traceparent != "" {
			req.Header.Set("traceparent", execCtx.Traceparent)
		}

		resp, doErr := client.Do(req)
		if doErr != nil {
			cancel()
			lastErr = doErr
			if attempt < maxAttempts && !errors.Is(ctx.Err(), context.Canceled) {
				sleepBackoff(ctx, retryPolicy, attempt)
				continue
			}
			log.Printf("portloom upstream '%s' transport error: %v", upstreamName, doErr)
			return nil, false, perrors.UpstreamError(upstreamName, 503, true, "transport request failed", doErr)
		}

		respBody, readErr := io.ReadAll(io.LimitReader(resp.Body, maxUpstreamResponseBytes))
		_ = resp.Body.Close()
		cancel()
		if readErr != nil {
			lastErr = readErr
			if attempt < maxAttempts {
				sleepBackoff(ctx, retryPolicy, attempt)
				continue
			}
			log.Printf("portloom upstream '%s' read error: %v", upstreamName, readErr)
			return nil, false, perrors.UpstreamError(upstreamName, 503, true, "failed to read upstream response", readErr)
		}

		status := resp.StatusCode
		if status == http.StatusNotFound {
			return nil, false, nil
		}
		if status >= 200 && status < 300 {
			if status == http.StatusNoContent || len(bytes.TrimSpace(respBody)) == 0 {
				return nil, true, nil
			}
			var decoded any
			if err := json.Unmarshal(respBody, &decoded); err != nil {
				return nil, false, fmt.Errorf("decode upstream response from %s: %w", upstreamName, err)
			}
			return decoded, true, nil
		}
		if isRetryableStatus(status) && attempt < maxAttempts {
			sleepBackoff(ctx, retryPolicy, attempt)
			continue
		}
		return nil, false, translateUpstreamError(upstreamName, status, respBody)
	}
	return nil, false, perrors.UpstreamError(upstreamName, 503, true, "upstream call failed after retries", lastErr)
}

func (inv *NetHTTPBindingInvoker) resolveMethodAndPath(upstreamName string, op *spec.HTTPOp) (string, string, error) {
	if op.Method != "" && op.Path != "" {
		return strings.ToUpper(op.Method), op.Path, nil
	}
	if upDoc := inv.Document.UpstreamDocuments[upstreamName]; upDoc != nil && op.OperationID != "" {
		if upOp, ok := upDoc.OperationsByID[op.OperationID]; ok {
			return strings.ToUpper(upOp.Method), upOp.Path, nil
		}
	}
	return "", "", fmt.Errorf("cannot resolve HTTP method/path for upstream '%s' op '%s'", upstreamName, op.Name)
}

func substitutePathParams(pathTpl, key string, payload any) (string, error) {
	var missing string
	resolved := pathPlaceholderPattern.ReplaceAllStringFunc(pathTpl, func(match string) string {
		param := match[1 : len(match)-1]
		var val string
		if key != "" {
			val = key
		} else if m, ok := payload.(map[string]any); ok {
			if raw := readPath(m, param); raw != nil {
				val = fmt.Sprint(raw)
			}
		}
		if val == "" {
			missing = param
			return match
		}
		return url.PathEscape(val)
	})
	if missing != "" {
		return "", fmt.Errorf("missing path parameter '%s' for HTTP binding path '%s'", missing, pathTpl)
	}
	return resolved, nil
}

func isRetryableStatus(status int) bool {
	return status == 502 || status == 503 || status == 504
}

func translateUpstreamError(upstreamName string, status int, body []byte) error {
	trimmed := strings.TrimSpace(string(body))
	if trimmed != "" {
		snippet := trimmed
		if len(snippet) > 256 {
			snippet = snippet[:256] + "..."
		}
		log.Printf("portloom upstream '%s' returned HTTP %d: %s", upstreamName, status, snippet)
	} else {
		log.Printf("portloom upstream '%s' returned HTTP %d", upstreamName, status)
	}
	errorCode := ""
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if json.Unmarshal(body, &obj) == nil {
			if ec, ok := obj["errorCode"].(string); ok {
				errorCode = ec
			}
		}
	}
	switch status {
	case http.StatusBadRequest:
		return perrors.FieldValidationError(upstreamName, "request", "upstream rejected request (HTTP 400)")
	case http.StatusConflict:
		if errorCode == "OPTIMISTIC_LOCK_CONFLICT" {
			return perrors.OptimisticLockError(upstreamName, "remote", -1, -1)
		}
		return perrors.InvalidStateError(upstreamName, "remote", "CONFLICT", nil)
	case http.StatusUnprocessableEntity:
		if errorCode == "" {
			errorCode = "UPSTREAM_DOMAIN_ERROR"
		}
		return perrors.DomainError(errorCode,
			fmt.Sprintf("Upstream '%s' rejected request with HTTP 422", upstreamName),
			map[string]any{"upstream": upstreamName, "status": status})
	default:
		return perrors.UpstreamError(upstreamName, status, isRetryableStatus(status),
			fmt.Sprintf("upstream returned HTTP %d", status), nil)
	}
}

func sleepBackoff(ctx context.Context, policy *spec.RetryPolicy, attempt int) {
	base := policy.InitialDelay
	if base <= 0 {
		base = 200 * time.Millisecond
	}
	var delay time.Duration
	shift := attempt - 1
	if shift > 10 {
		shift = 10
	}
	switch policy.Backoff {
	case "fixed":
		delay = base
	case "exponential":
		delay = base << shift
	default:
		exp := base << shift
		half := exp / 2
		if half < time.Millisecond {
			half = time.Millisecond
		}
		delay = half + time.Duration(rand.Int64N(int64(exp-half+1)))
	}
	if delay > 2*time.Second {
		delay = 2 * time.Second
	}
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}
