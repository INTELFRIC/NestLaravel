//! Settings from the environment, with a .env file for local runs.

pub struct Config {
    pub name: String,
    pub env: String,
    pub database_url: String,
    /// Secrets the gateway may sign with: current first, then the previous one during rotation.
    pub secrets: Vec<String>,
    pub signature_ttl: i64,
    pub kafka_enabled: bool,
    pub topic: String,
}

pub fn env(key: &str, fallback: &str) -> String {
    match std::env::var(key) {
        Ok(value) if !value.is_empty() => value,
        _ => fallback.to_string(),
    }
}

impl Config {
    pub fn load() -> Self {
        let _ = dotenvy::dotenv();
        Self {
            name: env("APP_NAME", "rust-service"),
            env: env("APP_ENV", "production"),
            database_url: env("DATABASE_URL", ""),
            secrets: ["INTERNAL_SERVICE_SECRET", "INTERNAL_SERVICE_SECRET_PREVIOUS"].iter().map(|k| env(k, "")).filter(|v| !v.is_empty()).collect(),
            signature_ttl: env("INTERNAL_SIGNATURE_TTL", "60").parse().unwrap_or(60),
            kafka_enabled: env("KAFKA_ENABLED", "false") == "true",
            topic: env("KAFKA_TOPIC_DEFAULT", "domain.events"),
        }
    }
}
