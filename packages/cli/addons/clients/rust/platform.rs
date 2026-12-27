//! Calls to the platform services (auth, media, notifications).

use laravel::config::Section;
use laravel::http::client::{self, Attachment};
use serde_json::{Value, json};

#[derive(Clone, Section)]
pub struct Platform {
    #[env("PLATFORM_AUTH_URL", default = "http://127.0.0.1:8101")]
    pub auth_url: String,
    #[env("PLATFORM_MEDIA_URL", default = "http://127.0.0.1:8102")]
    pub media_url: String,
    #[env("PLATFORM_MEDIA_KEY")]
    pub media_key: Option<String>,
    #[env("PLATFORM_NOTIFICATIONS_URL", default = "http://127.0.0.1:8103")]
    pub notifications_url: String,
    #[env("PLATFORM_NOTIFICATIONS_KEY")]
    pub notifications_key: Option<String>,
}

fn settings() -> Platform {
    laravel::config().section::<Platform>().clone()
}

/// The signed-in user behind an access token, or `None` when it is invalid or signed out.
pub async fn user(access_token: &str) -> laravel::Result<Option<Value>> {
    let response = client::get(format!("{}/api/auth/me", settings().auth_url))
        .token(access_token)
        .await?;

    if response.status() == 401 {
        return Ok(None);
    }
    if !response.successful() {
        return Err(laravel::abort(502));
    }
    Ok(Some(response.json::<Value>()?["data"].clone()))
}

/// Queue a notification, e.g. `json!({"channels": ["email"], "email": .., "template": "welcome"})`.
pub async fn notify(message: Value) -> laravel::Result<()> {
    let platform = settings();
    client::post(format!("{}/api/notifications/send", platform.notifications_url))
        .header("X-Api-Key", platform.notifications_key.unwrap_or_default())
        .json(message)
        .ensure_successful()
        .await?;
    Ok(())
}

/// Store a file for a user and return its details.
pub async fn upload(owner_id: &str, path: &str, visibility: &str) -> laravel::Result<Value> {
    let platform = settings();
    let response = client::post(format!("{}/api/media", platform.media_url))
        .header("X-Api-Key", platform.media_key.unwrap_or_default())
        .attach("file", Attachment::from_path(path))
        .form(json!({ "owner_id": owner_id, "visibility": visibility }))
        .ensure_successful()
        .await?;
    Ok(response.json::<Value>()?["data"].clone())
}

/// A temporary link to a private file.
pub async fn signed_url(media_id: &str) -> laravel::Result<String> {
    let platform = settings();
    let response = client::post(format!("{}/api/media/{media_id}/signed-url", platform.media_url))
        .header("X-Api-Key", platform.media_key.unwrap_or_default())
        .ensure_successful()
        .await?;
    Ok(response.json::<Value>()?["data"]["url"].as_str().unwrap_or_default().to_string())
}
