// Package config reads settings from the environment, with a .env file for local runs.
package config

import (
	"bufio"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Name, Env, DatabaseURL string

	// Secrets the gateway may sign with: current first, then the previous one during rotation.
	Secrets      []string
	SignatureTTL time.Duration

	KafkaEnabled                                                bool
	Brokers                                                     []string
	GroupID, Topic, DLQSuffix                                   string
	ConsumerRetries, OutboxMaxAttempts                          int
	SecurityProtocol, SASLMechanism, SASLUsername, SASLPassword string
}

// Load reads ".env" (real environment variables win) and returns the settings.
func Load() Config {
	loadDotEnv(".env")
	c := Config{
		Name:              env("APP_NAME", "go-service"),
		Env:               env("APP_ENV", "production"),
		DatabaseURL:       env("DATABASE_URL", ""),
		SignatureTTL:      time.Duration(number("INTERNAL_SIGNATURE_TTL", 60)) * time.Second,
		KafkaEnabled:      env("KAFKA_ENABLED", "false") == "true",
		Brokers:           strings.Split(env("KAFKA_BROKERS", "127.0.0.1:9092"), ","),
		GroupID:           env("KAFKA_GROUP_ID", "go-service"),
		Topic:             env("KAFKA_TOPIC_DEFAULT", "domain.events"),
		DLQSuffix:         env("KAFKA_DLQ_SUFFIX", ".dlq"),
		ConsumerRetries:   number("KAFKA_CONSUMER_MAX_RETRIES", 3),
		OutboxMaxAttempts: number("KAFKA_OUTBOX_MAX_ATTEMPTS", 5),
		SecurityProtocol:  env("KAFKA_SECURITY_PROTOCOL", "plaintext"),
		SASLMechanism:     env("KAFKA_SASL_MECHANISM", "SCRAM-SHA-512"),
		SASLUsername:      env("KAFKA_SASL_USERNAME", ""),
		SASLPassword:      env("KAFKA_SASL_PASSWORD", ""),
	}
	for _, key := range []string{"INTERNAL_SERVICE_SECRET", "INTERNAL_SERVICE_SECRET_PREVIOUS"} {
		if value := env(key, ""); value != "" {
			c.Secrets = append(c.Secrets, value)
		}
	}
	return c
}

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

func number(key string, fallback int) int {
	if n, err := strconv.Atoi(os.Getenv(key)); err == nil {
		return n
	}
	return fallback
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
