// Package kit is what every platform service shares: settings, database, HTTP, tokens and mail.
package kit

import (
	"bufio"
	"encoding/base64"
	"os"
	"strconv"
	"strings"
)

type Config struct {
	Name, Env, URL, DatabaseURL string
	// AppKey encrypts stored secrets and signs temporary links.
	AppKey []byte
	// Keys are PEM documents, carried in .env as base64.
	PublicKey, PrivateKey []byte
	Issuer, ServiceKey    string
	Origins               []string
	TrustProxy            bool
}

// Load reads ".env" (real environment variables win) and returns the settings.
func Load() Config {
	loadDotEnv(".env")
	return Config{
		Name:        Env("APP_NAME", "platform-service"),
		Env:         Env("APP_ENV", "production"),
		URL:         strings.TrimRight(Env("APP_URL", "http://localhost"), "/"),
		DatabaseURL: databaseURL(),
		AppKey:      decode(strings.TrimPrefix(Env("APP_KEY", ""), "base64:")),
		PublicKey:   decode(Env("AUTH_PUBLIC_KEY", "")),
		PrivateKey:  decode(Env("AUTH_PRIVATE_KEY", "")),
		Issuer:      Env("AUTH_ISSUER", "nestlaravel-auth"),
		ServiceKey:  Env("SERVICE_API_KEY", ""),
		Origins:     strings.Split(Env("CORS_ALLOWED_ORIGINS", ""), ","),
		TrustProxy:  Env("TRUSTED_PROXIES", "") != "",
	}
}

func Env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func Number(key string, fallback int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil {
		return n
	}
	return fallback
}

func decode(value string) []byte {
	bytes, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		return nil
	}
	return bytes
}

func loadDotEnv(path string) {
	file, err := os.Open(path)
	if err != nil {
		return
	}
	defer file.Close()
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		key, value, ok := strings.Cut(strings.TrimSpace(scanner.Text()), "=")
		if !ok || strings.HasPrefix(key, "#") {
			continue
		}
		if _, set := os.LookupEnv(key); !set {
			os.Setenv(key, strings.Trim(value, `"'`))
		}
	}
}
