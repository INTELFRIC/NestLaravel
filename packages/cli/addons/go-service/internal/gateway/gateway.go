// Package gateway lets only the API gateway call this service. It verifies the same HMAC the PHP services verify.
package gateway

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const maxBody = 10 << 20

// Identity is the caller as authenticated by the gateway.
type Identity struct{ UserID, TenantID, CorrelationID string }

type key struct{}

// From returns the signed identity of the request.
func From(ctx context.Context) Identity {
	id, _ := ctx.Value(key{}).(Identity)
	return id
}

// Nonces remembers used nonces. Use reports false when the nonce was seen before.
type Nonces interface {
	Use(ctx context.Context, nonce string, ttl time.Duration) (bool, error)
}

// Signature is the gateway's canonical string, signed with HMAC-SHA256.
func Signature(secret, timestamp, nonce, method, pathAndQuery string, body []byte, userID, tenantID string) string {
	hash := sha256.Sum256(body)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(strings.Join([]string{timestamp, nonce, strings.ToUpper(method), pathAndQuery, hex.EncodeToString(hash[:]), userID, tenantID}, "\n")))
	return hex.EncodeToString(mac.Sum(nil))
}

// Verify rejects anything the gateway did not sign: unsigned, altered, expired or replayed.
func Verify(secrets []string, ttl time.Duration, nonces Nonces, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if len(secrets) == 0 {
			// Fail closed: an unconfigured service must never be reachable.
			deny(w, http.StatusServiceUnavailable, "Service authentication is not configured.")
			return
		}
		timestamp := r.Header.Get("X-Gateway-Timestamp")
		nonce := r.Header.Get("X-Gateway-Nonce")
		signature := r.Header.Get("X-Gateway-Signature")
		userID, tenantID := r.Header.Get("X-Gateway-User"), r.Header.Get("X-Gateway-Tenant")

		seconds, err := strconv.ParseInt(timestamp, 10, 64)
		if err != nil || nonce == "" || len(nonce) > 128 || signature == "" {
			deny(w, http.StatusUnauthorized, "Missing gateway signature.")
			return
		}
		if age := time.Since(time.Unix(seconds, 0)); age > ttl+time.Second || age < -ttl {
			deny(w, http.StatusUnauthorized, "Gateway signature expired.")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
		if err != nil {
			deny(w, http.StatusRequestEntityTooLarge, "Request body is too large.")
			return
		}
		valid := false
		for _, secret := range secrets {
			expected := Signature(secret, timestamp, nonce, r.Method, r.RequestURI, body, userID, tenantID)
			valid = valid || hmac.Equal([]byte(expected), []byte(signature))
		}
		if !valid {
			deny(w, http.StatusUnauthorized, "Invalid gateway signature.")
			return
		}
		fresh, err := nonces.Use(r.Context(), nonce, 2*ttl)
		if err != nil {
			slog.Error("replay protection unavailable", "error", err)
			deny(w, http.StatusServiceUnavailable, "Replay protection unavailable.")
			return
		}
		if !fresh {
			deny(w, http.StatusUnauthorized, "Gateway signature already used.")
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		identity := Identity{UserID: userID, TenantID: tenantID, CorrelationID: r.Header.Get("X-Correlation-ID")}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), key{}, identity)))
	})
}

func deny(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"success": false, "message": message})
}
