// Package gateway forwards /api/v1/{service} to the microservices, signed so that they accept nothing else.
//
// A service is reachable when GATEWAY_<NAME>_ENABLED is "true", with <NAME>_SERVICE_URL and
// <NAME>_SERVICE_SECRET set ("nestlaravel generate service" writes all three).
package gateway

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"app/platform"
)

const maxBody = 10 << 20

var client = &http.Client{
	Timeout:       10 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// Not passed on, in either direction.
var hopByHop = []string{"Connection", "Keep-Alive", "Proxy-Authenticate", "Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade"}

// Signature is the canonical string the services verify, signed with HMAC-SHA256.
func Signature(secret, timestamp, nonce, method, pathAndQuery string, body []byte, userID string) string {
	hash := sha256.Sum256(body)
	mac := hmac.New(sha256.New, []byte(secret))
	// The empty last field is the tenant.
	mac.Write([]byte(strings.Join([]string{timestamp, nonce, strings.ToUpper(method), pathAndQuery, hex.EncodeToString(hash[:]), userID, ""}, "\n")))
	return hex.EncodeToString(mac.Sum(nil))
}

func deny(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{"success": false, "message": message})
}

func random() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

// Handler proxies a signed-in user's request (access token of the auth service) to one service.
func Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, rest, _ := strings.Cut(r.URL.Path, "/v1/")
		name, _, _ := strings.Cut(rest, "/")
		key := strings.ToUpper(strings.ReplaceAll(name, "-", "_"))
		base := strings.TrimRight(os.Getenv(key+"_SERVICE_URL"), "/")
		secret := os.Getenv(key + "_SERVICE_SECRET")
		if name == "" || os.Getenv("GATEWAY_"+key+"_ENABLED") != "true" || base == "" || secret == "" || slices.Contains(strings.Split(r.URL.Path, "/"), "..") {
			deny(w, http.StatusNotFound, "Not found.")
			return
		}
		token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if token == "" {
			deny(w, http.StatusUnauthorized, "Unauthenticated.")
			return
		}
		user, err := platform.CurrentUser(r.Context(), token)
		if err != nil {
			slog.Error("gateway: authentication unavailable", "error", err)
			deny(w, http.StatusServiceUnavailable, "Authentication is unavailable.")
			return
		}
		if user == nil {
			deny(w, http.StatusUnauthorized, "Unauthenticated.")
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
		if err != nil {
			deny(w, http.StatusRequestEntityTooLarge, "Request body is too large.")
			return
		}
		request, err := http.NewRequestWithContext(r.Context(), r.Method, base+r.URL.RequestURI(), bytes.NewReader(body))
		if err != nil {
			deny(w, http.StatusBadGateway, "The service could not be reached.")
			return
		}
		request.Header = r.Header.Clone()
		for header := range request.Header {
			// The caller cannot speak for the gateway, and the service never sees their credentials.
			if strings.HasPrefix(header, "X-Gateway-") || header == "Authorization" || header == "Cookie" || slices.Contains(hopByHop, header) {
				request.Header.Del(header)
			}
		}
		timestamp, nonce := strconv.FormatInt(time.Now().Unix(), 10), random()
		request.Header.Set("X-Gateway-Timestamp", timestamp)
		request.Header.Set("X-Gateway-Nonce", nonce)
		request.Header.Set("X-Gateway-User", user.ID)
		request.Header.Set("X-Gateway-Signature", Signature(secret, timestamp, nonce, r.Method, request.URL.RequestURI(), body, user.ID))
		if request.Header.Get("X-Correlation-ID") == "" {
			request.Header.Set("X-Correlation-ID", random())
		}
		response, err := client.Do(request)
		if err != nil {
			slog.Error("gateway: service unreachable", "service", name, "error", err)
			deny(w, http.StatusBadGateway, "The service could not be reached.")
			return
		}
		defer response.Body.Close()
		for header, values := range response.Header {
			if !slices.Contains(hopByHop, header) {
				w.Header()[header] = values
			}
		}
		w.WriteHeader(response.StatusCode)
		_, _ = io.Copy(w, response.Body)
	})
}
