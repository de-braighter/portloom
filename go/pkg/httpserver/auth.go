package httpserver

import (
	"context"
	"crypto"
	"crypto/hmac"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	perrors "portloom.dev/portloom-go/pkg/errors"
	"portloom.dev/portloom-go/pkg/spec"
)

const jwksRefetchCooldown = 5 * time.Second

// SecurityConfig controls Bearer JWT validation against JWKS_URL (RS256) or an optional HS256 secret.
type SecurityConfig struct {
	Enabled    bool
	JWKSURL    string
	HMACSecret string
}

// Authenticator verifies RS256 (JWKS) and optional HS256 Bearer JWTs and enforces OpenAPI scopes.
type Authenticator struct {
	cfg       SecurityConfig
	client    *http.Client
	mu        sync.RWMutex
	fetchMu   sync.Mutex
	lastFetch time.Time
	keys      map[string]*rsa.PublicKey
}

func NewAuthenticator(cfg SecurityConfig) *Authenticator {
	return &Authenticator{
		cfg:    cfg,
		client: &http.Client{Timeout: 2 * time.Second},
		keys:   make(map[string]*rsa.PublicKey),
	}
}

// Enabled reports whether Bearer JWT security enforcement is enabled.
func (a *Authenticator) Enabled() bool {
	return a != nil && a.cfg.Enabled
}

func (a *Authenticator) hasVerifier() bool {
	return strings.TrimSpace(a.cfg.JWKSURL) != "" || strings.TrimSpace(a.cfg.HMACSecret) != ""
}

// RequireScopes enforces Bearer authentication and required scopes for non-engine endpoints (e.g. composer routes)
// when security is enabled.
func (a *Authenticator) RequireScopes(ctx context.Context, operationID string, scopes []string, r *http.Request) (map[string]any, error) {
	if a == nil {
		return nil, nil
	}
	return a.AuthenticateAndAuthorize(ctx, spec.PathOperation{
		OperationID:    operationID,
		HasSecurity:    true,
		RequiredScopes: scopes,
	}, r)
}

// AuthenticateAndAuthorize validates the Bearer token and checks op.RequiredScopes.
func (a *Authenticator) AuthenticateAndAuthorize(ctx context.Context, op spec.PathOperation, r *http.Request) (map[string]any, error) {
	authHeader := r.Header.Get("Authorization")
	hasBearer := len(authHeader) > 7 && strings.EqualFold(authHeader[:7], "Bearer ")
	token := ""
	if hasBearer {
		token = strings.TrimSpace(authHeader[7:])
	}

	if !a.cfg.Enabled {
		if hasBearer && a.hasVerifier() {
			return a.verifyJWT(ctx, token)
		}
		return nil, nil
	}

	if !op.HasSecurity {
		if hasBearer && a.hasVerifier() {
			return a.verifyJWT(ctx, token)
		}
		return nil, nil
	}

	if !hasBearer || token == "" {
		return nil, perrors.UnauthorizedError(
			fmt.Sprintf("Missing Bearer token for secured operation '%s'", op.OperationID))
	}

	actor, err := a.verifyJWT(ctx, token)
	if err != nil {
		return nil, err
	}

	granted := make(map[string]bool)
	addClaimStrings(granted, actor["scopes"])

	for _, req := range op.RequiredScopes {
		if !granted[req] {
			return nil, perrors.ForbiddenError(req, op.OperationID)
		}
	}
	return actor, nil
}

func (a *Authenticator) verifyJWT(ctx context.Context, token string) (map[string]any, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, perrors.UnauthorizedError("Malformed JWT token")
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, perrors.UnauthorizedError("Malformed JWT header")
	}
	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, perrors.UnauthorizedError("Malformed JWT payload")
	}
	sigBytes, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, perrors.UnauthorizedError("Malformed JWT signature")
	}

	var header map[string]any
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return nil, perrors.UnauthorizedError("Invalid JWT header JSON")
	}
	alg, _ := header["alg"].(string)
	kid, _ := header["kid"].(string)
	if kid == "" {
		kid = "default"
	}

	signingInput := []byte(parts[0] + "." + parts[1])
	switch alg {
	case "RS256":
		if err := a.verifyRS256(ctx, kid, signingInput, sigBytes); err != nil {
			return nil, err
		}
	case "HS256":
		if err := a.verifyHS256(signingInput, sigBytes); err != nil {
			return nil, err
		}
	default:
		return nil, perrors.UnauthorizedError("Unsupported JWT alg: " + alg)
	}

	dec := json.NewDecoder(strings.NewReader(string(payloadBytes)))
	dec.UseNumber()
	var claims map[string]any
	if err := dec.Decode(&claims); err != nil {
		return nil, perrors.UnauthorizedError("Invalid JWT claims JSON")
	}
	expUnix, err := parseRequiredExpClaim(claims["exp"])
	if err != nil {
		return nil, err
	}
	if time.Now().Unix() > expUnix+5 {
		return nil, perrors.UnauthorizedError("JWT token has expired")
	}

	actor := make(map[string]any)
	userID, _ := claims["userId"].(string)
	if userID == "" {
		userID, _ = claims["sub"].(string)
	}
	if userID == "" {
		userID = "00000000-0000-0000-0000-000000000001"
	}
	actor["userId"] = userID
	for _, field := range []string{"tenantId", "email", "displayName"} {
		if val, ok := claims[field].(string); ok && strings.TrimSpace(val) != "" {
			actor[field] = strings.TrimSpace(val)
		}
	}

	roles := make([]string, 0)
	if rawRoles, ok := claims["roles"].([]any); ok {
		for _, r := range rawRoles {
			if s, ok := r.(string); ok {
				roles = append(roles, s)
			}
		}
	}
	actor["roles"] = roles

	scopes := make([]string, 0)
	if rawScopes, ok := claims["scopes"].([]any); ok {
		for _, s := range rawScopes {
			if str, ok := s.(string); ok {
				scopes = append(scopes, str)
			}
		}
	} else if scopeStr, ok := claims["scope"].(string); ok {
		for _, s := range strings.Fields(scopeStr) {
			scopes = append(scopes, s)
		}
	}
	actor["scopes"] = scopes
	return actor, nil
}

func parseRequiredExpClaim(raw any) (int64, error) {
	if raw == nil {
		return 0, perrors.UnauthorizedError("JWT token is missing required 'exp' claim")
	}
	switch v := raw.(type) {
	case json.Number:
		if n, err := v.Int64(); err == nil {
			return n, nil
		}
		f, err := v.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, perrors.UnauthorizedError("Invalid JWT 'exp' claim")
		}
		return int64(f), nil
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return 0, perrors.UnauthorizedError("Invalid JWT 'exp' claim")
		}
		return int64(v), nil
	case int64:
		return v, nil
	default:
		return 0, perrors.UnauthorizedError("Invalid JWT 'exp' claim")
	}
}

func validateJWKSURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", perrors.UnauthorizedError("RS256 token presented but no jwks-url is configured")
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", perrors.UnauthorizedError("JWKS URL must use http:// or https:// scheme")
	}
	return trimmed, nil
}

func (a *Authenticator) verifyHS256(signingInput, sigBytes []byte) error {
	if strings.TrimSpace(a.cfg.HMACSecret) == "" {
		return perrors.UnauthorizedError("HS256 token presented but no hmac-secret is configured")
	}
	mac := hmac.New(sha256.New, []byte(a.cfg.HMACSecret))
	mac.Write(signingInput)
	expected := mac.Sum(nil)
	if !hmac.Equal(expected, sigBytes) {
		return perrors.UnauthorizedError("Invalid JWT signature")
	}
	return nil
}

func (a *Authenticator) verifyRS256(ctx context.Context, kid string, signingInput, sigBytes []byte) error {
	jwksURL, err := validateJWKSURL(a.cfg.JWKSURL)
	if err != nil {
		return err
	}
	a.mu.RLock()
	pub := a.keys[kid]
	a.mu.RUnlock()

	if pub == nil {
		if err := a.refreshJWKS(ctx, jwksURL, kid); err != nil {
			return err
		}
		a.mu.RLock()
		pub = a.keys[kid]
		a.mu.RUnlock()
	}
	if pub == nil {
		return perrors.UnauthorizedError("Unknown JWK kid: " + kid)
	}
	digest := sha256.Sum256(signingInput)
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, digest[:], sigBytes); err != nil {
		return perrors.UnauthorizedError("Invalid JWT signature")
	}
	return nil
}

func (a *Authenticator) refreshJWKS(ctx context.Context, jwksURL, wantedKid string) error {
	a.fetchMu.Lock()
	defer a.fetchMu.Unlock()

	a.mu.RLock()
	if a.keys[wantedKid] != nil {
		a.mu.RUnlock()
		return nil
	}
	last := a.lastFetch
	a.mu.RUnlock()

	if !last.IsZero() && time.Since(last) < jwksRefetchCooldown {
		return nil
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, jwksURL, nil)
	if err != nil {
		log.Printf("portloom invalid jwks url: %v", err)
		return perrors.UnauthorizedError("Invalid JWKS URL")
	}
	a.mu.Lock()
	a.lastFetch = time.Now()
	a.mu.Unlock()

	resp, err := a.client.Do(req)
	if err != nil {
		log.Printf("portloom failed to fetch jwks: %v", err)
		return perrors.UnauthorizedError("Failed to fetch JWKS")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return perrors.UnauthorizedError(fmt.Sprintf("JWKS endpoint returned HTTP %d", resp.StatusCode))
	}
	var doc struct {
		Keys []struct {
			Kty string `json:"kty"`
			Kid string `json:"kid"`
			N   string `json:"n"`
			E   string `json:"e"`
		} `json:"keys"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&doc); err != nil {
		log.Printf("portloom failed to decode jwks json: %v", err)
		return perrors.UnauthorizedError("Failed to parse JWKS JSON")
	}

	parsed := make(map[string]*rsa.PublicKey, len(doc.Keys))
	for _, k := range doc.Keys {
		if k.Kty != "RSA" {
			continue
		}
		nBytes, errN := base64.RawURLEncoding.DecodeString(k.N)
		eBytes, errE := base64.RawURLEncoding.DecodeString(k.E)
		if errN != nil || errE != nil || len(nBytes) == 0 || len(eBytes) == 0 {
			continue
		}
		n := new(big.Int).SetBytes(nBytes)
		e := int(new(big.Int).SetBytes(eBytes).Int64())
		if e <= 1 {
			continue
		}
		kid := k.Kid
		if kid == "" {
			kid = "default"
		}
		parsed[kid] = &rsa.PublicKey{N: n, E: e}
	}
	a.mu.Lock()
	a.keys = parsed
	a.mu.Unlock()
	return nil
}

func addClaimStrings(target map[string]bool, raw any) {
	switch v := raw.(type) {
	case []string:
		for _, s := range v {
			target[s] = true
		}
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok {
				target[s] = true
			}
		}
	}
}
