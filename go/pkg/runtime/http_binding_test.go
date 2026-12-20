package runtime

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"portloom.dev/portloom-go/pkg/core"
	"portloom.dev/portloom-go/pkg/spec"
)

func TestHTTPBindingRetryRules(t *testing.T) {
	var getAttempts atomic.Int32
	var postWithKeyAttempts atomic.Int32
	var postNoKeyAttempts atomic.Int32
	var seenKeys []string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/customers/1":
			n := getAttempts.Add(1)
			if n < 3 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"id":"1","blocked":false}`))
		case "/check-idemp":
			seenKeys = append(seenKeys, r.Header.Get("Idempotency-Key"))
			n := postWithKeyAttempts.Add(1)
			if n < 2 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"solvent":true}`))
		case "/check-unsafe":
			postNoKeyAttempts.Add(1)
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("SECRET_UPSTREAM_SQL_TRACE_DO_NOT_ECHO"))
		case "/missing/404":
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	doc := &spec.Document{
		Extension: spec.Extension{
			Upstreams: map[string]spec.Upstream{
				"up": {
					Name: "up",
					Resilience: &spec.ResiliencePolicy{
						Timeout: time.Second,
						Retry:   &spec.RetryPolicy{MaxAttempts: 3, Backoff: "fixed", InitialDelay: time.Millisecond},
					},
				},
			},
		},
	}
	inv := NewNetHTTPBindingInvoker(doc, map[string]UpstreamClientConfig{
		"up": {BaseURL: srv.URL},
	})
	binding := &spec.HTTPBinding{Upstream: "up"}

	// 1. GET retries 503 -> 503 -> 200
	val, found, err := inv.Invoke(context.Background(), "c", "read", binding,
		&spec.HTTPOp{Name: "read", Method: "GET", Path: "/customers/{id}"}, "1", nil, "", core.SystemContext())
	if err != nil || !found || val == nil {
		t.Fatalf("expected GET success after retry, got found=%v err=%v", found, err)
	}
	if getAttempts.Load() != 3 {
		t.Fatalf("expected 3 GET attempts, got %d", getAttempts.Load())
	}

	// 2. POST WITH idempotencyKey retries with identical Idempotency-Key
	_, found, err = inv.Invoke(context.Background(), "s", "check", binding,
		&spec.HTTPOp{Name: "check", Method: "POST", Path: "/check-idemp", IdempotencyKeyFrom: "id"},
		"", map[string]any{"id": "ord-1"}, "ord-1", core.SystemContext())
	if err != nil || !found {
		t.Fatalf("expected idempotent POST success, got found=%v err=%v", found, err)
	}
	if postWithKeyAttempts.Load() != 2 || len(seenKeys) != 2 || seenKeys[0] != "ord-1" || seenKeys[1] != "ord-1" {
		t.Fatalf("unexpected idempotent POST retries: attempts=%d keys=%v", postWithKeyAttempts.Load(), seenKeys)
	}

	// 3. POST WITHOUT idempotencyKey must NOT retry!
	_, _, err = inv.Invoke(context.Background(), "s", "unsafe", binding,
		&spec.HTTPOp{Name: "unsafe", Method: "POST", Path: "/check-unsafe"},
		"", map[string]any{"x": 1}, "", core.SystemContext())
	if err == nil {
		t.Fatalf("expected error from non-idempotent POST 503")
	}
	if strings.Contains(err.Error(), "SECRET_UPSTREAM_SQL_TRACE_DO_NOT_ECHO") {
		t.Fatalf("upstream raw error body was echoed verbatim to client error: %v", err)
	}
	if postNoKeyAttempts.Load() != 1 {
		t.Fatalf("non-idempotent POST must NOT retry; got %d attempts", postNoKeyAttempts.Load())
	}

	// 4. 404 returns found=false, err=nil
	_, found, err = inv.Invoke(context.Background(), "c", "read", binding,
		&spec.HTTPOp{Name: "read", Method: "GET", Path: "/missing/{id}"}, "404", nil, "", core.SystemContext())
	if err != nil || found {
		t.Fatalf("expected 404 -> (false, nil), got found=%v err=%v", found, err)
	}
}
