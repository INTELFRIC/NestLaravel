//! The service itself: change it as you like.

use axum::Router;
use axum::body::{Body, Bytes};
use axum::extract::multipart::Multipart;
use axum::extract::{DefaultBodyLimit, Extension, Path, Query, State};
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::Sha256;
use sqlx::PgPool;

use crate::content::{detect, extension, thumbnail as preview};
use crate::kit::auth::{Actor, SignedInOrBackend, is_id, new_id};
use crate::kit::web::{self, ClientIp, data, no_content};
use crate::kit::{Ctx, Error, Result, number};
use crate::storage::Disks;

const SIGNED_URL_MINUTES: i64 = 10;

fn max_kb() -> usize {
    usize::try_from(number("MEDIA_MAX_KB", 10240)).unwrap_or(10240)
}

pub fn routes() -> anyhow::Result<Router<Ctx>> {
    Ok(Router::new()
        .route("/public/{id}", get(public))
        .route("/signed/{id}", get(signed))
        .route("/media", get(index).post(store))
        .route("/media/{id}", get(show).delete(destroy))
        .route("/media/{id}/download", get(download))
        .route("/media/{id}/thumbnail", get(thumbnail))
        .route("/media/{id}/signed-url", post(sign))
        .layer(DefaultBodyLimit::max(max_kb() * 1024 + 64 * 1024))
        .layer(Extension(Disks::load()?)))
}

/// Guarded endpoints share 120 requests a minute per caller.
async fn limit(ctx: &Ctx, actor: &Actor, ip: &ClientIp) -> Result<()> {
    let key = if actor.user_id.is_empty() { format!("ip:{}", ip.0) } else { format!("user:{}", actor.user_id) };
    web::throttle(&ctx.db, &key, 120).await
}

#[derive(sqlx::FromRow)]
struct Media {
    id: String,
    owner_id: String,
    disk: String,
    path: String,
    thumbnail_path: Option<String>,
    name: String,
    mime: String,
    size: i64,
    visibility: String,
    created_at: DateTime<Utc>,
}

const COLUMNS: &str = "id::text, owner_id, disk, path, thumbnail_path, name, mime, size, visibility, created_at";

impl Media {
    /// Public links come from APP_URL, never from the request's Host header.
    fn summary(&self, ctx: &Ctx) -> Value {
        json!({
            "id": self.id, "owner_id": self.owner_id, "name": self.name, "mime": self.mime, "size": self.size,
            "visibility": self.visibility, "has_thumbnail": self.thumbnail_path.is_some(),
            "public_url": (self.visibility == "public").then(|| format!("{}/api/public/{}", ctx.config.url, self.id)),
            "created_at": self.created_at.format("%Y-%m-%dT%H:%M:%S+00:00").to_string(),
        })
    }
}

async fn find(db: &PgPool, id: &str) -> Result<Media> {
    if !is_id(id) {
        return Err(Error::not_found());
    }
    sqlx::query_as::<_, Media>(&format!("SELECT {COLUMNS} FROM media WHERE id = $1::uuid"))
        .bind(id)
        .fetch_optional(db)
        .await?
        .ok_or_else(Error::not_found)
}

/// Someone else's file answers 404, not 403: ids of other users are not confirmed.
async fn owned(ctx: &Ctx, actor: &Actor, ip: &ClientIp, id: &str) -> Result<Media> {
    limit(ctx, actor, ip).await?;
    let media = find(&ctx.db, id).await?;
    if !actor.owns(&media.owner_id) {
        return Err(Error::not_found());
    }
    Ok(media)
}

async fn store(
    State(ctx): State<Ctx>,
    Extension(disks): Extension<Disks>,
    SignedInOrBackend(actor): SignedInOrBackend,
    ip: ClientIp,
    mut form: Multipart,
) -> Result<Response> {
    limit(&ctx, &actor, &ip).await?;
    let max = max_kb();
    let too_large = || Error::invalid("file", &format!("The file field must not be greater than {max} kilobytes."));
    let missing = || Error::invalid("file", "The file field is required.");
    let mut file: Option<(String, Bytes)> = None;
    let mut visibility = String::new();
    let mut owner = String::new();
    loop {
        let field = match form.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => break,
            Err(e) if e.status() == axum::http::StatusCode::PAYLOAD_TOO_LARGE => return Err(too_large()),
            Err(_) => return Err(missing()),
        };
        let name = field.name().unwrap_or_default().to_string();
        let file_name = field.file_name().map(str::to_string);
        let bytes = field.bytes().await.map_err(|_| too_large())?;
        match (name.as_str(), file_name) {
            ("file", Some(file_name)) => file = Some((file_name, bytes)),
            ("visibility", _) => visibility = String::from_utf8_lossy(&bytes).into_owned(),
            ("owner_id", _) => owner = String::from_utf8_lossy(&bytes).into_owned(),
            _ => {}
        }
    }
    let (name, bytes) = file.ok_or_else(missing)?;
    if bytes.len() > max * 1024 {
        return Err(too_large());
    }
    if visibility.is_empty() {
        visibility = "private".to_string();
    }
    if visibility != "private" && visibility != "public" {
        return Err(Error::invalid("visibility", "The selected visibility is invalid."));
    }
    // Only your backend may upload on someone's behalf.
    let owner = match (actor.is_service, owner.is_empty()) {
        (true, true) => return Err(Error::invalid("owner_id", "The owner id field is required.")),
        (false, false) => return Err(Error::invalid("owner_id", "The owner id field is prohibited.")),
        (true, false) if owner.len() > 64 => return Err(Error::invalid("owner_id", "The owner id field must not be greater than 64 characters.")),
        (true, false) => owner,
        (false, true) => actor.user_id.clone(),
    };

    let name: String = name.rsplit(['/', '\\']).next().unwrap_or_default().chars().take(200).collect();
    let mime = detect(&bytes, &name);
    let extension = extension(mime).ok_or_else(|| Error::new(422, &format!("Files of type {mime} are not accepted.")))?;
    let key = format!("{}/{}", Utc::now().format("%Y/%m"), new_id());
    let path = format!("{key}.{extension}");
    disks.put(&disks.current, &path, bytes.clone()).await?;

    let mut thumbnail_path = None;
    if mime.starts_with("image/") {
        let source = bytes.clone();
        if let Some(jpeg) = tokio::task::spawn_blocking(move || preview(&source)).await? {
            let target = format!("{key}_thumb.jpg");
            disks.put(&disks.current, &target, jpeg.into()).await?;
            thumbnail_path = Some(target);
        }
    }
    let media = sqlx::query_as::<_, Media>(&format!(
        "INSERT INTO media (id, owner_id, disk, path, thumbnail_path, name, mime, size, visibility)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING {COLUMNS}"
    ))
    .bind(new_id())
    .bind(owner)
    .bind(&disks.current)
    .bind(path)
    .bind(thumbnail_path)
    .bind(name)
    .bind(mime)
    .bind(i64::try_from(bytes.len())?)
    .bind(visibility)
    .fetch_one(&ctx.db)
    .await?;
    Ok(data(201, media.summary(&ctx)))
}

#[derive(Deserialize)]
struct Page {
    owner_id: Option<String>,
    page: Option<i64>,
}

async fn index(State(ctx): State<Ctx>, SignedInOrBackend(actor): SignedInOrBackend, ip: ClientIp, Query(query): Query<Page>) -> Result<Response> {
    limit(&ctx, &actor, &ip).await?;
    let owner = if actor.is_service { query.owner_id.unwrap_or_default() } else { actor.user_id };
    let page = query.page.unwrap_or(1).clamp(1, 1_000_000);
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM media WHERE $1 = '' OR owner_id = $1").bind(&owner).fetch_one(&ctx.db).await?;
    let rows = sqlx::query_as::<_, Media>(&format!(
        "SELECT {COLUMNS} FROM media WHERE $1 = '' OR owner_id = $1 ORDER BY created_at DESC, id LIMIT 25 OFFSET $2"
    ))
    .bind(&owner)
    .bind((page - 1) * 25)
    .fetch_all(&ctx.db)
    .await?;
    let list: Vec<Value> = rows.iter().map(|m| m.summary(&ctx)).collect();
    let meta = json!({ "page": page, "last_page": ((total + 24) / 25).max(1), "total": total });
    Ok(axum::Json(json!({ "data": list, "meta": meta })).into_response())
}

async fn show(State(ctx): State<Ctx>, SignedInOrBackend(actor): SignedInOrBackend, ip: ClientIp, Path(id): Path<String>) -> Result<Response> {
    Ok(data(200, owned(&ctx, &actor, &ip, &id).await?.summary(&ctx)))
}

/// Streams a file with headers that keep a browser from running it.
async fn send(disks: &Disks, disk: &str, key: &str, name: &str, mime: &str) -> Result<Response> {
    let file = disks.get(disk, key).await?;
    // Only images and PDFs render in the browser; everything else downloads.
    let disposition = if mime.starts_with("image/") || mime == "application/pdf" { "inline" } else { "attachment" };
    let mut safe: String = name.chars().filter(|&c| c.is_ascii() && !c.is_ascii_control() && c != '"' && c != '\\').collect();
    if safe.is_empty() {
        safe = "file".to_string();
    }
    let headers = [
        (header::CONTENT_TYPE, mime.to_string()),
        (header::CONTENT_LENGTH, file.meta.size.to_string()),
        (header::CONTENT_DISPOSITION, format!("{disposition}; filename=\"{safe}\"")),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        (header::CONTENT_SECURITY_POLICY, "default-src 'none'; img-src 'self'; sandbox".to_string()),
    ];
    Ok((headers, Body::from_stream(file.into_stream())).into_response())
}

async fn download(
    State(ctx): State<Ctx>,
    Extension(disks): Extension<Disks>,
    SignedInOrBackend(actor): SignedInOrBackend,
    ip: ClientIp,
    Path(id): Path<String>,
) -> Result<Response> {
    let m = owned(&ctx, &actor, &ip, &id).await?;
    send(&disks, &m.disk, &m.path, &m.name, &m.mime).await
}

async fn thumbnail(
    State(ctx): State<Ctx>,
    Extension(disks): Extension<Disks>,
    SignedInOrBackend(actor): SignedInOrBackend,
    ip: ClientIp,
    Path(id): Path<String>,
) -> Result<Response> {
    let m = owned(&ctx, &actor, &ip, &id).await?;
    let key = m.thumbnail_path.ok_or_else(Error::not_found)?;
    send(&disks, &m.disk, &key, "thumbnail.jpg", "image/jpeg").await
}

async fn public(State(ctx): State<Ctx>, Extension(disks): Extension<Disks>, Path(id): Path<String>) -> Result<Response> {
    let m = find(&ctx.db, &id).await?;
    if m.visibility != "public" {
        return Err(Error::not_found());
    }
    send(&disks, &m.disk, &m.path, &m.name, &m.mime).await
}

// The link is signed without the host, so it stays valid behind a reverse proxy.
fn mac(app_key: &[u8], id: &str, expires: i64) -> anyhow::Result<Hmac<Sha256>> {
    anyhow::ensure!(!app_key.is_empty(), "APP_KEY is not set");
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(app_key)?;
    mac.update(format!("/api/signed/{id}?expires={expires}").as_bytes());
    Ok(mac)
}

/// A short-lived link for `<img src>` and downloads, where no Authorization header can be sent.
async fn sign(State(ctx): State<Ctx>, SignedInOrBackend(actor): SignedInOrBackend, ip: ClientIp, Path(id): Path<String>) -> Result<Response> {
    let media = owned(&ctx, &actor, &ip, &id).await?;
    let at = Utc::now() + chrono::Duration::minutes(SIGNED_URL_MINUTES);
    let signature = hex::encode(mac(&ctx.config.app_key, &media.id, at.timestamp())?.finalize().into_bytes());
    let url = format!("{}/api/signed/{}?expires={}&signature={signature}", ctx.config.url, media.id, at.timestamp());
    Ok(data(200, json!({ "url": url, "expires_at": at.format("%Y-%m-%dT%H:%M:%S+00:00").to_string() })))
}

#[derive(Deserialize)]
struct Signed {
    #[serde(default)]
    expires: String,
    #[serde(default)]
    signature: String,
}

async fn signed(State(ctx): State<Ctx>, Extension(disks): Extension<Disks>, Path(id): Path<String>, Query(query): Query<Signed>) -> Result<Response> {
    let refused = || Error::new(403, "Invalid signature.");
    let expires: i64 = query.expires.parse().map_err(|_| refused())?;
    let given = hex::decode(&query.signature).map_err(|_| refused())?;
    if Utc::now().timestamp() > expires || mac(&ctx.config.app_key, &id, expires)?.verify_slice(&given).is_err() {
        return Err(refused());
    }
    let m = find(&ctx.db, &id).await?;
    send(&disks, &m.disk, &m.path, &m.name, &m.mime).await
}

async fn destroy(
    State(ctx): State<Ctx>,
    Extension(disks): Extension<Disks>,
    SignedInOrBackend(actor): SignedInOrBackend,
    ip: ClientIp,
    Path(id): Path<String>,
) -> Result<Response> {
    let media = owned(&ctx, &actor, &ip, &id).await?;
    sqlx::query("DELETE FROM media WHERE id = $1::uuid").bind(&media.id).execute(&ctx.db).await?;
    for key in [Some(media.path), media.thumbnail_path].into_iter().flatten() {
        if let Err(error) = disks.delete(&media.disk, &key).await {
            tracing::error!(key, error = %error, "could not delete a stored file");
        }
    }
    Ok(no_content())
}
