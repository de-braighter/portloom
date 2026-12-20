package httpserver

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"portloom.dev/portloom-go/pkg/core"
	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/runtime"
	"portloom.dev/portloom-go/pkg/spec"
)

const maxRequestBodyBytes = 10 << 20

// ServerConfig configures the Portloom net/http router.
type ServerConfig struct {
	OpenAPIPath string
	CORSOrigin  string
	Security    SecurityConfig
}

// Server mounts GET /openapi.json and every OpenAPI path declaring x-portloom.flow
// onto a Go 1.22+ http.ServeMux.
type Server struct {
	engine      *runtime.Engine
	auth        *Authenticator
	openAPIPath string
	corsOrigin  string
	sanitized   []byte
	mux         *http.ServeMux
}

// NewServer builds a Portloom HTTP server from a validated Engine and ServerConfig.
func NewServer(engine *runtime.Engine, cfg ServerConfig) (*Server, error) {
	openAPIPath := cfg.OpenAPIPath
	if openAPIPath == "" {
		openAPIPath = "/openapi.json"
	}
	corsOrigin := cfg.CORSOrigin
	if corsOrigin == "" {
		corsOrigin = "http://localhost:4200"
	}
	sanitized, err := spec.SanitizedJSON(engine.Document)
	if err != nil {
		return nil, fmt.Errorf("sanitize openapi: %w", err)
	}
	s := &Server{
		engine:      engine,
		auth:        NewAuthenticator(cfg.Security),
		openAPIPath: openAPIPath,
		corsOrigin:  corsOrigin,
		sanitized:   sanitized,
		mux:         http.NewServeMux(),
	}
	s.mux.HandleFunc("GET "+openAPIPath, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(s.sanitized)
	})
	for _, op := range engine.Document.PathOperations {
		captured := op
		pattern := captured.Method + " " + captured.Path
		s.mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			s.handleOperation(w, r, captured)
		})
	}
	return s, nil
}

// Mux returns the underlying http.ServeMux so demo/custom endpoints can be mounted alongside generated routes.
func (s *Server) Mux() *http.ServeMux {
	return s.mux
}

// Authenticator returns the server's JWT Authenticator instance.
func (s *Server) Authenticator() *Authenticator {
	return s.auth
}

// Handler returns the CORS-wrapped http.Handler.
func (s *Server) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if s.corsOrigin == "*" {
			if origin != "" {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Add("Vary", "Origin")
			} else {
				w.Header().Set("Access-Control-Allow-Origin", "*")
			}
		} else {
			w.Header().Add("Vary", "Origin")
			if origin == s.corsOrigin || origin == "" {
				w.Header().Set("Access-Control-Allow-Origin", s.corsOrigin)
			}
		}
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")
		reqHeaders := r.Header.Get("Access-Control-Request-Headers")
		if reqHeaders == "" {
			reqHeaders = "Content-Type, Authorization, If-Match, X-Correlation-Id"
		}
		w.Header().Set("Access-Control-Allow-Headers", reqHeaders)
		w.Header().Set("Access-Control-Expose-Headers", "ETag")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		s.mux.ServeHTTP(w, r)
	})
}

func (s *Server) handleOperation(w http.ResponseWriter, r *http.Request, op spec.PathOperation) {
	actor, err := s.auth.AuthenticateAndAuthorize(r.Context(), op, r)
	if err != nil {
		perrors.WriteProblem(w, err)
		return
	}
	if err := ValidatePathParams(op, r.PathValue); err != nil {
		perrors.WriteProblem(w, err)
		return
	}

	isSearch := op.Binding.Flow.Flow == "search"
	key := r.PathValue(op.Binding.KeyParam)

	var bodyAny any
	var inputMap map[string]any
	var searchReq *core.SearchRequest

	if isSearch || op.RequestSchemaRef != "" {
		rawBody, err := readJSONBody(op.OperationID, r)
		if err != nil {
			perrors.WriteProblem(w, err)
			return
		}
		bodyAny = rawBody
		if err := ValidateRequestBody(s.engine.Document, op, isSearch, bodyAny); err != nil {
			perrors.WriteProblem(w, err)
			return
		}
	}

	if isSearch {
		req, err := parseSearchRequest(s.engine.Document, op, r, bodyAny)
		if err != nil {
			perrors.WriteProblem(w, err)
			return
		}
		searchReq = &req
	} else if bodyAny != nil {
		if m, ok := bodyAny.(map[string]any); ok {
			inputMap = normalizeNumbers(m)
		}
	}

	ifMatch, err := parseIfMatch(r.Header.Values("If-Match"))
	if err != nil {
		perrors.WriteProblem(w, err)
		return
	}
	execCtx := core.ExecutionContext{
		Actor:           actor,
		CorrelationID:   r.Header.Get("X-Correlation-Id"),
		Traceparent:     r.Header.Get("traceparent"),
		IfMatch:         ifMatch,
		SecurityEnabled: s.auth.Enabled(),
	}

	res, err := s.engine.ExecuteFlow(r.Context(), op.Binding.Flow, key, inputMap, searchReq, execCtx)
	if err != nil {
		perrors.WriteProblem(w, err)
		return
	}

	if res.SearchPage != nil {
		s.writeSearchResponse(w, op, *res.SearchPage)
		return
	}
	s.writeFlowResponse(w, op, res)
}

func (s *Server) writeSearchResponse(w http.ResponseWriter, op spec.PathOperation, page core.SearchResponse) {
	sl := s.engine.Document.Extension.Slices[op.Binding.Flow.Slice]
	itemSchemaRef := sl.Model.FromSchema
	if op.ResponseSchemaRef != "" && !strings.HasSuffix(op.ResponseSchemaRef, "PageDto") {
		itemSchemaRef = op.ResponseSchemaRef
	}
	items := make([]any, 0, len(page.Items))
	for _, entry := range page.Items {
		if sl.HTTP != nil {
			items = append(items, entry.Value)
			continue
		}
		wire, err := runtime.MapDomainToWire(s.engine.Document, sl, s.engine.Hooks, entry.Value, itemSchemaRef)
		if err != nil {
			perrors.WriteProblem(w, err)
			return
		}
		items = append(items, wire)
	}
	payload := map[string]any{
		"items":         items,
		"page":          page.Page,
		"size":          page.Size,
		"totalElements": page.TotalElements,
		"totalPages":    page.TotalPages(),
		"hasNext":       page.HasNext(),
	}
	writeJSON(w, http.StatusOK, payload)
}

func (s *Server) writeFlowResponse(w http.ResponseWriter, op spec.PathOperation, res runtime.FlowResult) {
	sl := s.engine.Document.Extension.Slices[op.Binding.Flow.Slice]
	var body map[string]any
	if sl.HTTP != nil {
		body = res.Value
	} else {
		var err error
		body, err = runtime.MapDomainToWire(s.engine.Document, sl, s.engine.Hooks, res.Value, op.ResponseSchemaRef)
		if err != nil {
			perrors.WriteProblem(w, err)
			return
		}
	}
	if op.Binding.IncludeAllowedFlows && body != nil {
		body["_allowedFlows"] = s.engine.AllowedHTTPOperationIDs(sl.Name, res.AllowedFlows)
		body["_blockedFlows"] = s.engine.BlockedHTTPOperationIDs(sl.Name, res.BlockedFlows)
		transitions := res.AllowedFlows
		if transitions == nil {
			transitions = []string{}
		}
		body["allowedTransitions"] = transitions
	}
	w.Header().Set("ETag", fmt.Sprintf("%q", strconv.FormatInt(res.Version, 10)))
	writeJSON(w, op.SuccessStatus, body)
}

func parseSearchRequest(doc *spec.Document, op spec.PathOperation, r *http.Request, body any) (core.SearchRequest, error) {
	q := r.URL.Query()
	page, err := parsePagination(q["page"], "page", 0, 0)
	if err != nil {
		return core.SearchRequest{}, err
	}
	size, err := parsePagination(q["size"], "size", 20, 1)
	if err != nil {
		return core.SearchRequest{}, err
	}
	sortField := q.Get("sortField")
	sortDir := q.Get("sortDirection")

	rawFilters := make(map[string]any)
	if m, ok := body.(map[string]any); ok {
		if nested, hasFilters := m["filters"].(map[string]any); hasFilters {
			for k, v := range nested {
				rawFilters[k] = v
			}
			if pv, ok := m["page"].(json.Number); ok {
				if n, err := pv.Int64(); err == nil {
					page = int(n)
				}
			}
			if sv, ok := m["size"].(json.Number); ok {
				if n, err := sv.Int64(); err == nil {
					size = int(n)
				}
			}
			if sf, ok := m["sortField"].(string); ok && sf != "" {
				sortField = sf
			}
			if sd, ok := m["sortDirection"].(string); ok && sd != "" {
				sortDir = sd
			}
		} else {
			for k, v := range m {
				rawFilters[k] = v
			}
		}
	}

	var filters []core.FilterComparison
	filterSchemas := op.SearchFilterSchemas
	if len(filterSchemas) == 0 && op.RequestSchemaRef != "" {
		if reqSchema := doc.ResolveSchemaRef(op.RequestSchemaRef); reqSchema != nil {
			filterSchemas = reqSchema.Properties
		}
	}
	for key, val := range rawFilters {
		if val == nil {
			continue
		}
		ps, ok := filterSchemas[key]
		if !ok {
			return core.SearchRequest{}, perrors.FieldValidationError(
				op.Binding.Flow.Slice, key, "is not an allowed search filter")
		}
		targetField := key
		filterOp := core.OpEq
		if ps != nil && ps.Filter != nil {
			if ps.Filter.Field != "" {
				targetField = ps.Filter.Field
			}
			if ps.Filter.Op != "" {
				filterOp = core.FilterOp(ps.Filter.Op)
			}
		}
		filters = append(filters, core.FilterComparison{
			Field: targetField,
			Op:    filterOp,
			Value: normalizeScalar(val),
		})
	}

	if page < 0 {
		return core.SearchRequest{}, perrors.FieldValidationError("request", "page", "must be an integer >= 0")
	}
	if size < 1 {
		return core.SearchRequest{}, perrors.FieldValidationError("request", "size", "must be an integer >= 1")
	}
	maxPageSize := op.Binding.MaxPageSize
	if maxPageSize <= 0 {
		maxPageSize = 100
	}
	if size > maxPageSize {
		size = maxPageSize
	}

	var sort []core.SortCriteria
	if strings.TrimSpace(sortField) != "" {
		dir := "ASC"
		if strings.EqualFold(sortDir, "DESC") {
			dir = "DESC"
		}
		sort = append(sort, core.SortCriteria{Field: sortField, Direction: dir})
	} else if op.Binding.DefaultSort != nil && op.Binding.DefaultSort.Field != "" {
		sort = append(sort, core.SortCriteria{
			Field:     op.Binding.DefaultSort.Field,
			Direction: op.Binding.DefaultSort.Direction,
		})
	}

	return core.SearchRequest{
		Filters: filters,
		Page:    page,
		Size:    size,
		Sort:    sort,
	}, nil
}

func readJSONBody(operationID string, r *http.Request) (any, error) {
	if r.Body == nil {
		return nil, nil
	}
	if r.ContentLength > maxRequestBodyBytes {
		return nil, perrors.PayloadTooLargeError(maxRequestBodyBytes)
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxRequestBodyBytes+1))
	if err != nil {
		var pe *perrors.ProblemError
		if errors.As(err, &pe) {
			return nil, pe
		}
		return nil, perrors.FieldValidationError(operationID, "payload", "failed to read request body")
	}
	if int64(len(raw)) > maxRequestBodyBytes {
		return nil, perrors.PayloadTooLargeError(maxRequestBodyBytes)
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	dec.UseNumber()
	var val any
	if err := dec.Decode(&val); err != nil {
		return nil, perrors.FieldValidationError(operationID, "payload", "invalid JSON payload")
	}
	return val, nil
}

func normalizeNumbers(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = normalizeScalar(v)
	}
	return out
}

func normalizeScalar(v any) any {
	switch x := v.(type) {
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i
		}
		if f, err := x.Float64(); err == nil {
			return f
		}
		return x.String()
	case map[string]any:
		return normalizeNumbers(x)
	case []any:
		arr := make([]any, len(x))
		for i, item := range x {
			arr[i] = normalizeScalar(item)
		}
		return arr
	default:
		return v
	}
}

var versionPattern = regexp.MustCompile(`^((W/)?"([0-9]+)"|([0-9]+))$`)
var integerPattern = regexp.MustCompile(`^-?[0-9]+$`)

const maxSafeInteger int64 = 9007199254740991

func parseIfMatch(headers []string) (*int64, error) {
	if len(headers) == 0 {
		return nil, nil
	}
	if len(headers) == 1 {
		match := versionPattern.FindStringSubmatch(strings.TrimSpace(headers[0]))
		if match != nil {
			value := match[3]
			if value == "" {
				value = match[4]
			}
			n, err := strconv.ParseInt(value, 10, 64)
			if err == nil && n <= maxSafeInteger {
				return &n, nil
			}
		}
	}
	return nil, perrors.FieldValidationError("request", "If-Match", "must be a valid numeric version ETag")
}

func parsePagination(values []string, field string, fallback, min int) (int, error) {
	if len(values) == 0 {
		return fallback, nil
	}
	raw := strings.TrimSpace(values[0])
	n, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || !integerPattern.MatchString(raw) || n < int64(min) || n > maxSafeInteger {
		return 0, perrors.FieldValidationError("request", field, fmt.Sprintf("must be an integer >= %d", min))
	}
	return int(n), nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
