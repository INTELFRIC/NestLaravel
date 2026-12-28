use base64::Engine;
use base64::engine::general_purpose::STANDARD;

#[derive(Clone)]
pub struct Config {
    pub name: String,
    pub env: String,
    pub url: String,
    pub database_url: String,
    /// Encrypts stored secrets and signs temporary links.
    pub app_key: Vec<u8>,
    /// PEM documents, carried in .env as base64.
    pub public_key: Vec<u8>,
    pub private_key: Vec<u8>,
    pub issuer: String,
    pub service_key: String,
    pub origins: Vec<String>,
    pub trust_proxy: bool,
}

pub fn env(key: &str, fallback: &str) -> String {
    match std::env::var(key) {
        Ok(value) if !value.is_empty() => value,
        _ => fallback.to_string(),
    }
}

pub fn number(key: &str, fallback: i64) -> i64 {
    env(key, "").parse().unwrap_or(fallback)
}

fn decode(value: &str) -> Vec<u8> {
    STANDARD.decode(value).unwrap_or_default()
}

// DATABASE_URL, or the DB_* values that docker-compose.services.yml sets.
fn database_url() -> String {
    let url = env("DATABASE_URL", "");
    if !url.is_empty() {
        return url;
    }
    let escape = |value: String| percent_encoding::utf8_percent_encode(&value, percent_encoding::NON_ALPHANUMERIC).to_string();
    format!(
        "postgres://{}:{}@{}:{}/{}",
        escape(env("DB_USERNAME", "app")),
        escape(env("DB_PASSWORD", "")),
        env("DB_HOST", "127.0.0.1"),
        env("DB_PORT", "5432"),
        env("DB_DATABASE", "app"),
    )
}

impl Config {
    /// Reads ".env" (real environment variables win) and returns the settings.
    pub fn load() -> Self {
        let _ = dotenvy::dotenv();
        Self {
            name: env("APP_NAME", "platform-service"),
            env: env("APP_ENV", "production"),
            url: env("APP_URL", "http://localhost").trim_end_matches('/').to_string(),
            database_url: database_url(),
            app_key: decode(env("APP_KEY", "").trim_start_matches("base64:")),
            public_key: decode(&env("AUTH_PUBLIC_KEY", "")),
            private_key: decode(&env("AUTH_PRIVATE_KEY", "")),
            issuer: env("AUTH_ISSUER", "nestlaravel-auth"),
            service_key: env("SERVICE_API_KEY", ""),
            origins: env("CORS_ALLOWED_ORIGINS", "").split(',').map(str::to_string).collect(),
            trust_proxy: !env("TRUSTED_PROXIES", "").is_empty(),
        }
    }
}
