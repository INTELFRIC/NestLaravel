//! Forwards /api/v1/{service} to the microservices, signed so that they accept nothing else.
//!
//! A service is reachable when `GATEWAY_<NAME>_ENABLED` is "true", with `<NAME>_SERVICE_URL` and
//! `<NAME>_SERVICE_SECRET` set (`nestlaravel generate service` writes all three).

use std::sync::OnceLock;
use std::time::Duration;

use hmac::{Hmac, Mac};
use laravel::http::Request;
use laravel::prelude::*;
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::platform;

type Response = http::Response<axum::body::Body>;

const MAX_BODY: usize = 10 << 20;

/// Not passed on, in either direction.
const HOP_BY_HOP: [&str; 9] = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "content-length"];

pub fn routes(route: &mut Router) {
    route.any("/v1/{service}", proxy);
    route.any("/v1/{service}/{*path}", proxy);
}

/// The canonical string the services verify, signed with HMAC-SHA256.
pub fn signature(secret: &str, timestamp: &str, nonce: &str, method: &str, path_and_query: &str, body: &[u8], user_id: &str) -> String {
    let hash = hex::encode(Sha256::digest(body));
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(secret.as_bytes()).expect("any key length");
    // The empty last field is the tenant.
    mac.update([timestamp, nonce, &method.to_uppercase(), path_and_query, &hash, user_id, ""].join("\n").as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

fn deny(status: u16, message: &str) -> Response {
    let mut response = Response::new(axum::body::Body::from(json!({ "success": false, "message": message }).to_string()));
    *response.status_mut() = http::StatusCode::from_u16(status).unwrap_or(http::StatusCode::BAD_GATEWAY);
    response.headers_mut().insert(http::header::CONTENT_TYPE, http::HeaderValue::from_static("application/json"));
    response
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("HTTP client")
    })
}

/// Proxies a signed-in user's request (access token of the auth service) to one service.
async fn proxy(request: Request) -> Response {
    let token = request.bearer_token().unwrap_or_default().to_string();
    let request = request.into_http();
    let (parts, body) = request.into_parts();
    let path = parts.uri.path();
    let name = path.split_once("/v1/").map_or("", |(_, rest)| rest.split('/').next().unwrap_or_default());
    let key = name.to_uppercase().replace('-', "_");
    let setting = |suffix: &str| std::env::var(format!("{key}{suffix}")).unwrap_or_default();
    let base = setting("_SERVICE_URL").trim_end_matches('/').to_string();
    let secret = setting("_SERVICE_SECRET");
    let enabled = std::env::var(format!("GATEWAY_{key}_ENABLED")).is_ok_and(|v| v == "true");
    if name.is_empty() || !enabled || base.is_empty() || secret.is_empty() || path.split('/').any(|segment| segment == "..") {
        return deny(404, "Not found.");
    }
    if token.is_empty() {
        return deny(401, "Unauthenticated.");
    }
    let user = match platform::user(&token).await {
        Ok(Some(user)) => user,
        Ok(None) => return deny(401, "Unauthenticated."),
        Err(error) => {
            tracing::error!(%error, "gateway: authentication unavailable");
            return deny(503, "Authentication is unavailable.");
        }
    };
    let user_id = user["id"].as_str().unwrap_or_default().to_string();
    let Ok(body) = axum::body::to_bytes(body, MAX_BODY).await else {
        return deny(413, "Request body is too large.");
    };

    let target = parts.uri.path_and_query().map(|p| p.as_str().to_string()).unwrap_or_default();
    let mut headers = parts.headers.clone();
    // The caller cannot speak for the gateway, and the service never sees their credentials.
    let dropped: Vec<http::HeaderName> = headers
        .keys()
        .filter(|h| {
            let h = h.as_str();
            h.starts_with("x-gateway-") || h == "authorization" || h == "cookie" || h == "host" || HOP_BY_HOP.contains(&h)
        })
        .cloned()
        .collect();
    for header in dropped {
        headers.remove(header);
    }
    let timestamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs()).to_string();
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let signed = signature(&secret, &timestamp, &nonce, parts.method.as_str(), &target, &body, &user_id);
    for (header, value) in [("x-gateway-timestamp", &timestamp), ("x-gateway-nonce", &nonce), ("x-gateway-user", &user_id), ("x-gateway-signature", &signed)] {
        if let Ok(value) = http::HeaderValue::from_str(value) {
            headers.insert(header, value);
        }
    }
    if !headers.contains_key("x-correlation-id")
        && let Ok(value) = http::HeaderValue::from_str(&uuid::Uuid::new_v4().to_string())
    {
        headers.insert("x-correlation-id", value);
    }

    let sent = client().request(parts.method, format!("{base}{target}")).headers(headers).body(body).send().await;
    let upstream = match sent {
        Ok(upstream) => upstream,
        Err(error) => {
            tracing::error!(service = name, %error, "gateway: service unreachable");
            return deny(502, "The service could not be reached.");
        }
    };
    let status = upstream.status();
    let mut headers = upstream.headers().clone();
    for header in HOP_BY_HOP {
        headers.remove(header);
    }
    let Ok(bytes) = upstream.bytes().await else {
        return deny(502, "The service answered incompletely.");
    };
    let mut response = Response::new(axum::body::Body::from(bytes));
    *response.status_mut() = status;
    *response.headers_mut() = headers;
    response
}
