package uiclient

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

// TransportRequest represents a contract-driven operation invocation.
type TransportRequest struct {
	OperationID string
	PathParams  map[string]string
	Query       map[string]string
	Body        map[string]any
	Token       string
	IfMatch     string
}

// TransportResponse carries decoded JSON payload, HTTP status, and optional ETag.
type TransportResponse struct {
	Status int
	Data   any
	ETag   string
}

// Transport abstracts HTTP live backends (Spring Boot / Go / Rust / Python / Node.js) and in-memory mock adapters.
type Transport interface {
	Name() string
	Invoke(ctx context.Context, req TransportRequest) (*TransportResponse, error)
}

// HttpTransport executes OpenAPI operations against a live HTTP server with Bearer auth and ETag/If-Match.
type HttpTransport struct {
	baseURL string
	bundle  *ContractBundle
	client  *http.Client

	mu    sync.RWMutex
	etags map[string]string
}

// NewHttpTransport constructs a live HTTP transport for baseURL (e.g. http://localhost:8080).
func NewHttpTransport(baseURL string, bundle *ContractBundle) *HttpTransport {
	return &HttpTransport{
		baseURL: strings.TrimRight(baseURL, "/"),
		bundle:  bundle,
		client:  &http.Client{Timeout: 10 * time.Second},
		etags:   map[string]string{},
	}
}

// Name returns a concise display label for status chrome.
func (h *HttpTransport) Name() string {
	clean := strings.TrimPrefix(strings.TrimPrefix(h.baseURL, "http://"), "https://")
	return "HTTP·" + clean
}

// ETagFor returns the cached ETag for a resource path, if present.
func (h *HttpTransport) ETagFor(path string) string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.etags[path]
}

// Invoke sends an OpenAPI-governed HTTP request and maps RFC 9457 ProblemDetail errors.
func (h *HttpTransport) Invoke(ctx context.Context, req TransportRequest) (*TransportResponse, error) {
	spec, ok := h.bundle.Operations[req.OperationID]
	if !ok {
		return nil, NewProblemDetail(404, "Unknown Operation", fmt.Sprintf("operationId %q not found in OpenAPI contract", req.OperationID), "UNKNOWN_OPERATION", nil)
	}
	resolvedPath := spec.Path
	for _, pp := range spec.PathParams {
		val := req.PathParams[pp]
		resolvedPath = strings.ReplaceAll(resolvedPath, "{"+pp+"}", url.PathEscape(val))
	}
	target := h.baseURL + resolvedPath
	if len(req.Query) > 0 {
		q := url.Values{}
		for k, v := range req.Query {
			q.Set(k, v)
		}
		target += "?" + q.Encode()
	}

	var bodyReader io.Reader
	if spec.Method != http.MethodGet && spec.Method != http.MethodDelete {
		payload := req.Body
		if payload == nil {
			payload = map[string]any{}
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			return nil, fmt.Errorf("marshal request body: %w", err)
		}
		bodyReader = bytes.NewReader(raw)
	}

	httpReq, err := http.NewRequestWithContext(ctx, spec.Method, target, bodyReader)
	if err != nil {
		return nil, fmt.Errorf("build request: %w", err)
	}
	httpReq.Header.Set("Accept", "application/json, application/problem+json")
	httpReq.Header.Set("X-Portloom-Operation-Id", req.OperationID)
	if bodyReader != nil {
		httpReq.Header.Set("Content-Type", "application/json")
	}
	if req.Token != "" {
		httpReq.Header.Set("Authorization", "Bearer "+req.Token)
	}
	ifMatch := req.IfMatch
	if ifMatch == "" && spec.Method != http.MethodGet {
		ifMatch = h.lookupETagForMutation(resolvedPath)
	}
	if ifMatch != "" {
		httpReq.Header.Set("If-Match", ifMatch)
	}

	resp, err := h.client.Do(httpReq)
	if err != nil {
		return nil, NewProblemDetail(503, "Backend Unavailable", err.Error(), "NETWORK_ERROR", nil)
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, fmt.Errorf("read response: %w", err)
	}
	etag := resp.Header.Get("ETag")
	if etag != "" && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		h.mu.Lock()
		h.etags[resolvedPath] = etag
		h.mu.Unlock()
	}

	if resp.StatusCode >= 400 {
		var problem ProblemDetail
		if len(respBytes) > 0 && json.Unmarshal(respBytes, &problem) == nil && problem.Title != "" {
			if problem.Status == 0 {
				problem.Status = resp.StatusCode
			}
			return nil, &problem
		}
		return nil, NewProblemDetail(resp.StatusCode, http.StatusText(resp.StatusCode), strings.TrimSpace(string(respBytes)), "HTTP_ERROR", nil)
	}

	var data any
	if len(bytes.TrimSpace(respBytes)) > 0 {
		if err := json.Unmarshal(respBytes, &data); err != nil {
			return nil, fmt.Errorf("decode response for %s: %w", req.OperationID, err)
		}
	}
	return &TransportResponse{
		Status: resp.StatusCode,
		Data:   data,
		ETag:   etag,
	}, nil
}

func (h *HttpTransport) lookupETagForMutation(resolvedPath string) string {
	h.mu.RLock()
	defer h.mu.RUnlock()
	if tag, ok := h.etags[resolvedPath]; ok {
		return tag
	}
	if idx := strings.LastIndex(resolvedPath, "/"); idx > 0 {
		parent := resolvedPath[:idx]
		if tag, ok := h.etags[parent]; ok {
			return tag
		}
	}
	return ""
}
