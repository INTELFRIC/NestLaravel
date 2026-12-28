//! Lets only the API gateway call this service. It verifies the same HMAC as the PHP and Go services.

use axum::Json;
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use hmac::{Hmac, Mac};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::PgPool;

use crate::App;

const MAX_BODY: usize = 10 << 20;

/// The caller as authenticated by the gateway.
#[derive(Clone)]
pub struct Identity {
    pub user_id: String,
    pub tenant_id: String,
    pub correlation_id: String,
}

fn canonical(fields: [&str; 4], body: &[u8], user_id: &str, tenant_id: &str) -> String {
    let [timestamp, nonce, method, path_and_query] = fields;
    [timestamp, nonce, &method.to_uppercase(), path_and_query, &hex::encode(Sha256::digest(body)), user_id, tenant_id].join("\n")
}

fn mac(secret: &str, message: &str) -> Hmac<Sha256> {
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes()).expect("any key length");
    mac.update(message.as_bytes());
    mac
}

fn deny(status: StatusCode, message: &str) -> Response {
    (status, Json(json!({ "success": false, "message": message }))).into_response()
}

/// Rejects anything the gateway did not sign: unsigned, altered, expired or replayed.
pub async fn verify(State(app): State<App>, request: Request, next: Next) -> Response {
    if app.config.secrets.is_empty() {
        // Fail closed: an unconfigured service must never be reachable.
        return deny(StatusCode::SERVICE_UNAVAILABLE, "Service authentication is not configured.");
    }
    let (mut parts, body) = request.into_parts();
    let header = |name: &str| parts.headers.get(name).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
    let (timestamp, nonce, signature) = (header("x-gateway-timestamp"), header("x-gateway-nonce"), header("x-gateway-signature"));
    let identity = Identity { user_id: header("x-gateway-user"), tenant_id: header("x-gateway-tenant"), correlation_id: header("x-correlation-id") };

    let Ok(seconds) = timestamp.parse::<i64>() else {
        return deny(StatusCode::UNAUTHORIZED, "Missing gateway signature.");
    };
    if nonce.is_empty() || nonce.len() > 128 || signature.is_empty() {
        return deny(StatusCode::UNAUTHORIZED, "Missing gateway signature.");
    }
    let age = chrono::Utc::now().timestamp().saturating_sub(seconds);
    if age > app.config.signature_ttl + 1 || age < -app.config.signature_ttl {
        return deny(StatusCode::UNAUTHORIZED, "Gateway signature expired.");
    }
    let Ok(bytes) = axum::body::to_bytes(body, MAX_BODY).await else {
        return deny(StatusCode::PAYLOAD_TOO_LARGE, "Request body is too large.");
    };
    let target = parts.uri.path_and_query().map(ToString::to_string).unwrap_or_default();
    let message = canonical([&timestamp, &nonce, parts.method.as_str(), &target], &bytes, &identity.user_id, &identity.tenant_id);
    let given = hex::decode(&signature).unwrap_or_default();
    if !app.config.secrets.iter().any(|secret| mac(secret, &message).verify_slice(&given).is_ok()) {
        return deny(StatusCode::UNAUTHORIZED, "Invalid gateway signature.");
    }
    // Used nonces live in the service database, so replicas agree on what was used.
    let stored = sqlx::query("INSERT INTO gateway_nonces (nonce, expires_at) VALUES ($1, now() + make_interval(secs => $2)) ON CONFLICT DO NOTHING")
        .bind(&nonce)
        .bind(2.0 * app.config.signature_ttl as f64)
        .execute(&app.db)
        .await;
    match stored {
        Ok(result) if result.rows_affected() == 1 => {}
        Ok(_) => return deny(StatusCode::UNAUTHORIZED, "Gateway signature already used."),
        Err(error) => {
            tracing::error!(error = %error, "replay protection unavailable");
            return deny(StatusCode::SERVICE_UNAVAILABLE, "Replay protection unavailable.");
        }
    }
    parts.extensions.insert(identity);
    next.run(Request::from_parts(parts, Body::from(bytes))).await
}

/// Deletes expired nonces.
pub fn prune(db: PgPool) {
    tokio::spawn(async move {
        let mut every = tokio::time::interval(std::time::Duration::from_secs(60));
        loop {
            every.tick().await;
            let _ = sqlx::query("DELETE FROM gateway_nonces WHERE expires_at < now()").execute(&db).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_signature_covers_every_signed_part() {
        let sign = |body: &[u8], user: &str| {
            hex::encode(mac("secret", &canonical(["1", "n", "post", "/api/v1/x?y=1"], body, user, "")).finalize().into_bytes())
        };
        assert_eq!(sign(b"{}", "u1"), sign(b"{}", "u1"));
        assert_ne!(sign(b"{}", "u1"), sign(b"{}", "u2"));
        assert_ne!(sign(b"{}", "u1"), sign(b"[]", "u1"));
    }
}
