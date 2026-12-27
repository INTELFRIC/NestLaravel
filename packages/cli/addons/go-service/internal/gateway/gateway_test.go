package gateway

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

type memory map[string]bool

func (m memory) Use(_ context.Context, nonce string, _ time.Duration) (bool, error) {
	if m[nonce] {
		return false, nil
	}
	m[nonce] = true
	return true, nil
}

// Produced by the PHP GatewaySigner, so both sides are known to agree.
func TestSignatureMatchesThePHPGateway(t *testing.T) {
	got := Signature("test-secret", "1700000000", "nonce-1", "POST", "/api/v1/items?page=2", []byte(`{"name":"x"}`), "7", "acme")
	if want := "fe25731288d7bd516e187acd21a0ea8341ad9b82afc4f20c38362fe2aba391cb"; got != want {
		t.Fatalf("signature %s, want %s", got, want)
	}
}

func TestVerify(t *testing.T) {
	handler := Verify([]string{"new", "old"}, time.Minute, memory{}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if From(r.Context()).UserID != "7" {
			t.Error("identity was not passed on")
		}
	}))
	send := func(secret, nonce, body string, at time.Time, user string) int {
		timestamp := strconv.FormatInt(at.Unix(), 10)
		r := httptest.NewRequest("POST", "/api/v1/items", strings.NewReader(body))
		r.Header.Set("X-Gateway-Timestamp", timestamp)
		r.Header.Set("X-Gateway-Nonce", nonce)
		r.Header.Set("X-Gateway-User", user)
		r.Header.Set("X-Gateway-Signature", Signature(secret, timestamp, nonce, "POST", "/api/v1/items", []byte("{}"), "7", ""))
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w.Code
	}
	cases := []struct {
		name string
		got  int
		want int
	}{
		{"current secret", send("new", "a", "{}", time.Now(), "7"), 200},
		{"previous secret", send("old", "b", "{}", time.Now(), "7"), 200},
		{"replay", send("new", "a", "{}", time.Now(), "7"), 401},
		{"unknown secret", send("other", "c", "{}", time.Now(), "7"), 401},
		{"altered body", send("new", "d", `{"x":1}`, time.Now(), "7"), 401},
		{"altered user", send("new", "e", "{}", time.Now(), "8"), 401},
		{"expired", send("new", "f", "{}", time.Now().Add(-2*time.Minute), "7"), 401},
	}
	for _, c := range cases {
		if c.got != c.want {
			t.Errorf("%s: status %d, want %d", c.name, c.got, c.want)
		}
	}
	unconfigured := httptest.NewRecorder()
	Verify(nil, time.Minute, memory{}, handler).ServeHTTP(unconfigured, httptest.NewRequest("GET", "/", nil))
	if unconfigured.Code != 503 {
		t.Errorf("a service without a secret answered %d", unconfigured.Code)
	}
}
