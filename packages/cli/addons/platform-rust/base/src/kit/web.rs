use std::collections::BTreeMap;
use std::net::SocketAddr;

use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, FromRequestParts, Request, State};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use serde_json::{Map, Value, json};
use sqlx::PgPool;

use super::Ctx;

/// An answer with a status; anything unexpected is a 500.
pub struct Error {
    pub status: StatusCode,
    pub body: Value,
}

pub type Result<T> = std::result::Result<T, Error>;

impl Error {
    pub fn new(status: u16, message: &str) -> Self {
        Self { status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR), body: json!({ "message": message }) }
    }

    pub fn not_found() -> Self {
        Self::new(404, "Not found.")
    }

    pub fn unauthenticated() -> Self {
        Self::new(401, "Unauthenticated.")
    }

    /// A 422 for one field.
    pub fn invalid(field: &str, message: &str) -> Self {
        Self { status: StatusCode::UNPROCESSABLE_ENTITY, body: json!({ "message": message, "errors": { field: [message] } }) }
    }
}

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.status, Json(self.body)).into_response()
    }
}

/// Details stay in the log; callers only learn that it failed.
impl<E: Into<anyhow::Error>> From<E> for Error {
    fn from(error: E) -> Self {
        let error: anyhow::Error = error.into();
        tracing::error!(error = %format!("{error:#}"), "request failed");
        Self::new(500, "Server Error")
    }
}

pub fn data(status: u16, value: impl serde::Serialize) -> Response {
    (StatusCode::from_u16(status).unwrap_or(StatusCode::OK), Json(json!({ "data": value }))).into_response()
}

pub fn message(text: &str) -> Response {
    Json(json!({ "message": text })).into_response()
}

pub fn no_content() -> Response {
    StatusCode::NO_CONTENT.into_response()
}

/// A request body with the validation errors collected while reading it.
pub struct Input {
    values: Map<String, Value>,
    errors: BTreeMap<String, Vec<String>>,
    first: String,
}

impl Input {
    /// A JSON object or a form.
    pub fn parse(headers: &HeaderMap, body: &[u8]) -> Result<Self> {
        let form = headers
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("application/x-www-form-urlencoded"));
        let values = if form {
            form_urlencoded::parse(body).map(|(k, v)| (k.into_owned(), Value::String(v.into_owned()))).collect()
        } else if body.iter().all(u8::is_ascii_whitespace) {
            Map::new()
        } else {
            match serde_json::from_slice(body) {
                Ok(Value::Object(map)) => map,
                Ok(_) => Map::new(),
                Err(_) => return Err(Error::new(400, "The request body is not a JSON object.")),
            }
        };
        Ok(Self { values, errors: BTreeMap::new(), first: String::new() })
    }

    pub fn has(&self, field: &str) -> bool {
        self.values.contains_key(field)
    }

    pub fn value(&self, field: &str) -> Option<&Value> {
        self.values.get(field)
    }

    pub fn invalid(&mut self, field: &str, message: impl Into<String>) {
        let message = message.into();
        if self.first.is_empty() {
            self.first.clone_from(&message);
        }
        self.errors.entry(field.to_string()).or_default().push(message);
    }

    /// Text of at most `max` characters; empty when absent.
    pub fn optional(&mut self, field: &str, max: usize) -> String {
        match self.values.get(field) {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(value)) if value.chars().count() <= max => value.clone(),
            Some(Value::String(_)) => {
                self.invalid(field, format!("The {field} field must not be greater than {max} characters."));
                String::new()
            }
            Some(_) => {
                self.invalid(field, format!("The {field} field must be a string."));
                String::new()
            }
        }
    }

    pub fn required(&mut self, field: &str, max: usize) -> String {
        let value = self.optional(field, max);
        if value.is_empty() && !self.errors.contains_key(field) {
            self.invalid(field, format!("The {field} field is required."));
        }
        value
    }

    pub fn finish(&self) -> Result<()> {
        if self.errors.is_empty() {
            return Ok(());
        }
        Err(Error { status: StatusCode::UNPROCESSABLE_ENTITY, body: json!({ "message": self.first, "errors": self.errors }) })
    }
}

/// The peer address, or the forwarded one behind a trusted proxy.
pub struct ClientIp(pub String);

impl FromRequestParts<Ctx> for ClientIp {
    type Rejection = Error;

    async fn from_request_parts(parts: &mut Parts, ctx: &Ctx) -> Result<Self> {
        if ctx.config.trust_proxy
            && let Some(forwarded) = parts.headers.get("x-forwarded-for").and_then(|v| v.to_str().ok())
            && let Some(last) = forwarded.rsplit(',').next()
        {
            return Ok(Self(last.trim().to_string()));
        }
        let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_string());
        Ok(Self(peer.unwrap_or_default()))
    }
}

// Attempts are counted in the database, so every replica sees the same numbers.

/// Counts one attempt in a one-minute window and returns the total.
pub async fn hit(db: &PgPool, key: &str) -> Result<i32> {
    Ok(sqlx::query_scalar(
        "INSERT INTO rate_limits AS r (key, hits, expires_at) VALUES ($1, 1, now() + interval '1 minute')
         ON CONFLICT (key) DO UPDATE SET
             hits = CASE WHEN r.expires_at < now() THEN 1 ELSE r.hits + 1 END,
             expires_at = CASE WHEN r.expires_at < now() THEN now() + interval '1 minute' ELSE r.expires_at END
         RETURNING hits",
    )
    .bind(key)
    .fetch_one(db)
    .await?)
}

pub async fn attempts(db: &PgPool, key: &str) -> Result<i32> {
    let hits: Option<i32> = sqlx::query_scalar("SELECT hits FROM rate_limits WHERE key = $1 AND expires_at > now()")
        .bind(key)
        .fetch_optional(db)
        .await?;
    Ok(hits.unwrap_or(0))
}

pub async fn clear(db: &PgPool, key: &str) -> Result<()> {
    sqlx::query("DELETE FROM rate_limits WHERE key = $1").bind(key).execute(db).await?;
    Ok(())
}

/// At most `max` requests a minute for `key`.
pub async fn throttle(db: &PgPool, key: &str, max: i32) -> Result<()> {
    if hit(db, key).await? > max {
        return Err(Error::new(429, "Too Many Attempts."));
    }
    Ok(())
}

pub(super) fn prune(db: PgPool) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(std::time::Duration::from_secs(600));
        loop {
            every.tick().await;
            let _ = sqlx::query("DELETE FROM rate_limits WHERE expires_at < now()").execute(&db).await;
        }
    });
}

// Answers browsers from the listed origins.
async fn cors(State(ctx): State<Ctx>, request: Request<Body>, next: Next) -> Response {
    let origin = request.headers().get(header::ORIGIN).cloned();
    let allowed = origin.filter(|o| o.to_str().is_ok_and(|o| ctx.config.origins.iter().any(|a| a == o)));
    let preflight = allowed.is_some() && request.method() == Method::OPTIONS;
    let mut response = if preflight { no_content() } else { next.run(request).await };
    if let Some(origin) = allowed {
        let headers = response.headers_mut();
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.append(header::VARY, HeaderValue::from_static("Origin"));
        if preflight {
            headers.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, POST, PUT, DELETE, OPTIONS"));
            headers.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("Authorization, Content-Type, Accept, X-Api-Key"));
            headers.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        }
    }
    response
}

/// The whole HTTP surface of a service.
pub fn router(ctx: Ctx, routes: Router<Ctx>) -> Router {
    let up = |State(ctx): State<Ctx>| async move {
        match sqlx::query("SELECT 1").execute(&ctx.db).await {
            Ok(_) => StatusCode::OK,
            Err(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    };
    Router::new()
        .route("/up", get(up))
        .nest("/api", routes)
        .fallback(async || Error::not_found())
        .method_not_allowed_fallback(async || Error::new(405, "Method not allowed."))
        .layer(axum::middleware::from_fn_with_state(ctx.clone(), cors))
        .with_state(ctx)
}
