package kit

import (
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
)

// Audience of every access token the auth service issues.
const Audience = "nestlaravel"

// Actor is who is calling: a signed-in user (from the access token) or your backend (service key).
type Actor struct {
	UserID, SessionID string
	Roles             []string
	IsService         bool
}

func (a Actor) Owns(ownerID string) bool {
	return a.IsService || slices.Contains(a.Roles, "admin") || (a.UserID != "" && a.UserID == ownerID)
}

type Claims struct {
	Issuer    string   `json:"iss"`
	Audience  string   `json:"aud"`
	Subject   string   `json:"sub"`
	SessionID string   `json:"sid,omitempty"`
	Email     string   `json:"email,omitempty"`
	Roles     []string `json:"roles"`
	IssuedAt  int64    `json:"iat"`
	Expires   int64    `json:"exp"`
}

var b64 = base64.RawURLEncoding

func PublicKey(pemBytes []byte) (*rsa.PublicKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("AUTH_PUBLIC_KEY is not set")
	}
	key, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	public, ok := key.(*rsa.PublicKey)
	if !ok {
		return nil, errors.New("AUTH_PUBLIC_KEY is not an RSA key")
	}
	return public, nil
}

func privateKey(pemBytes []byte) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("AUTH_PRIVATE_KEY is not set")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	private, ok := key.(*rsa.PrivateKey)
	if !ok {
		return nil, errors.New("AUTH_PRIVATE_KEY is not an RSA key")
	}
	return private, nil
}

// Sign makes an RS256 token.
func Sign(claims Claims, privatePEM []byte) (string, error) {
	key, err := privateKey(privatePEM)
	if err != nil {
		return "", err
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	data := b64.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`)) + "." + b64.EncodeToString(payload)
	hash := sha256.Sum256([]byte(data))
	signature, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, hash[:])
	if err != nil {
		return "", err
	}
	return data + "." + b64.EncodeToString(signature), nil
}

// Verify accepts RS256 only: the algorithm is never taken from the token.
func Verify(token string, publicPEM []byte, issuer string) (Claims, error) {
	var claims Claims
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return claims, errors.New("not a token")
	}
	key, err := PublicKey(publicPEM)
	if err != nil {
		return claims, err
	}
	signature, err := b64.DecodeString(parts[2])
	if err != nil {
		return claims, err
	}
	hash := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(key, crypto.SHA256, hash[:], signature); err != nil {
		return claims, err
	}
	payload, err := b64.DecodeString(parts[1])
	if err != nil {
		return claims, err
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return claims, err
	}
	if claims.Issuer != issuer || claims.Audience != Audience || claims.Subject == "" || claims.Expires <= time.Now().Unix() {
		return claims, fmt.Errorf("token refused")
	}
	return claims, nil
}

type actorKey struct{}

// ActorFrom returns the caller set by one of the guards below.
func ActorFrom(ctx context.Context) Actor {
	actor, _ := ctx.Value(actorKey{}).(Actor)
	return actor
}

func unauthenticated() error { return Fail(http.StatusUnauthorized, "Unauthenticated.") }

func userActor(c Config, r *http.Request) (Actor, bool) {
	token, found := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !found {
		return Actor{}, false
	}
	claims, err := Verify(token, c.PublicKey, c.Issuer)
	if err != nil {
		return Actor{}, false
	}
	return Actor{UserID: claims.Subject, SessionID: claims.SessionID, Roles: claims.Roles}, true
}

func isService(c Config, r *http.Request) bool {
	given := r.Header.Get("X-Api-Key")
	return len(c.ServiceKey) >= 32 && subtle.ConstantTimeCompare([]byte(c.ServiceKey), []byte(given)) == 1
}

func as(actor Actor, r *http.Request) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), actorKey{}, actor))
}

// Token admits a signed-in user.
func (c Config) Token(next Handler) Handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		actor, ok := userActor(c, r)
		if !ok {
			return unauthenticated()
		}
		return next(w, as(actor, r))
	}
}

// Service admits your backend.
func (c Config) Service(next Handler) Handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		if !isService(c, r) {
			return unauthenticated()
		}
		return next(w, as(Actor{IsService: true}, r))
	}
}

// TokenOrKey admits either.
func (c Config) TokenOrKey(next Handler) Handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		if isService(c, r) {
			return next(w, as(Actor{IsService: true}, r))
		}
		return c.Token(next)(w, r)
	}
}

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"

// Random returns n unguessable letters and digits.
func Random(n int) string {
	out := make([]byte, 0, n)
	buffer := make([]byte, n)
	for len(out) < n {
		if _, err := rand.Read(buffer); err != nil {
			panic(err)
		}
		for _, b := range buffer {
			// 248 = 4*62: larger bytes would favour some characters.
			if b < 248 && len(out) < n {
				out = append(out, alphabet[int(b)%62])
			}
		}
	}
	return string(out)
}

// Hash is how tokens are stored.
func Hash(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

// NewID returns a random (version 4) UUID.
func NewID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	b[6], b[8] = b[6]&0x0f|0x40, b[8]&0x3f|0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// IsID reports whether value has the shape of a UUID.
func IsID(value string) bool {
	if len(value) != 36 {
		return false
	}
	for i, r := range value {
		dash := i == 8 || i == 13 || i == 18 || i == 23
		if dash != (r == '-') || (!dash && !strings.ContainsRune("0123456789abcdefABCDEF", r)) {
			return false
		}
	}
	return true
}
