//! The service itself: change it as you like.

use std::collections::HashMap;

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use chrono::{DateTime, Utc};
use serde_json::{Map, Value, json};

use crate::kit::auth::{Backend, SignedIn, is_id, new_id};
use crate::kit::web::{self, Input, data, no_content};
use crate::kit::{Ctx, Error, Result};

const CHANNELS: [&str; 3] = ["email", "sms", "in_app"];

/// Plain text; {{name}} is replaced from the "data" of the request. Returns (subject, body).
fn template(name: &str) -> Option<(&'static str, &'static str)> {
    Some(match name {
        "welcome" => ("Welcome, {{name}}", "Hi {{name}},\n\nYour account is ready."),
        "order_shipped" => ("Order {{order}} is on its way", "Your order {{order}} has shipped."),
        _ => return None,
    })
}

pub fn routes() -> Router<Ctx> {
    Router::new()
        .route("/notifications/send", post(send))
        .route("/notifications/{id}", get(show))
        .route("/me/notifications", get(inbox))
        .route("/me/notifications/read-all", post(read_all))
        .route("/me/notifications/{id}/read", post(read))
        .route("/me/preferences", get(preferences).put(update_preferences))
}

/// The signed-in user; these endpoints share 120 requests a minute each.
async fn user(ctx: &Ctx, session: SignedIn) -> Result<String> {
    let id = session.0.user_id;
    web::throttle(&ctx.db, &format!("user:{id}"), 120).await?;
    Ok(id)
}

#[derive(sqlx::FromRow)]
struct Note {
    id: String,
    channel: String,
    subject: String,
    body: String,
    status: String,
    error: Option<String>,
    read_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
}

const COLUMNS: &str = "id::text, channel, subject, body, status, error, read_at, created_at";

fn iso(time: DateTime<Utc>) -> String {
    time.format("%Y-%m-%dT%H:%M:%S+00:00").to_string()
}

impl Note {
    fn summary(&self) -> Value {
        json!({
            "id": self.id, "channel": self.channel, "subject": self.subject, "body": self.body,
            "status": self.status, "read_at": self.read_at.map(iso), "created_at": iso(self.created_at),
        })
    }
}

struct Message {
    channels: Vec<String>,
    user_id: String,
    email: String,
    phone: String,
    subject: String,
    body: String,
    key: String,
    force: bool,
}

fn is_phone(value: &str) -> bool {
    value.strip_prefix('+').is_some_and(|d| (7..=15).contains(&d.len()) && !d.starts_with('0') && d.bytes().all(|b| b.is_ascii_digit()))
}

fn boolean(value: &Value) -> Option<bool> {
    match value {
        Value::Bool(b) => Some(*b),
        Value::Number(n) if n.as_i64() == Some(1) => Some(true),
        Value::Number(n) if n.as_i64() == Some(0) => Some(false),
        Value::String(s) if s == "1" => Some(true),
        Value::String(s) if s == "0" => Some(false),
        _ => None,
    }
}

fn parse(headers: &HeaderMap, body: &[u8]) -> Result<Message> {
    let mut input = Input::parse(headers, body)?;
    let list = input.value("channels").and_then(Value::as_array).cloned().unwrap_or_default();
    if list.is_empty() {
        input.invalid("channels", "The channels field is required.");
    }
    let mut channels: Vec<String> = vec![];
    for (i, value) in list.iter().enumerate() {
        let channel = value.as_str().unwrap_or_default();
        let field = format!("channels.{i}");
        if !CHANNELS.contains(&channel) {
            input.invalid(&field, format!("The selected {field} is invalid."));
        } else if channels.iter().any(|c| c == channel) {
            input.invalid(&field, format!("The {field} field has a duplicate value."));
        } else {
            channels.push(channel.to_string());
        }
    }
    let user_id = input.optional("user_id", 64);
    let email = input.optional("email", 255);
    let phone = input.optional("phone", 20);
    for (channel, field, value) in [("in_app", "user_id", &user_id), ("email", "email", &email), ("sms", "phone", &phone)] {
        if value.is_empty() && channels.iter().any(|c| c == channel) {
            input.invalid(field, format!("The {field} field is required."));
        }
    }
    if !email.is_empty() && email.parse::<lettre::Address>().is_err() {
        input.invalid("email", "The email field must be a valid email address.");
    }
    if !phone.is_empty() && !is_phone(&phone) {
        input.invalid("phone", "The phone field format is invalid.");
    }
    let name = input.optional("template", 100);
    let mut subject = input.optional("subject", 200);
    let mut text = input.optional("body", 10000);
    if name.is_empty() {
        for (field, value) in [("subject", &subject), ("body", &text)] {
            if value.is_empty() {
                input.invalid(field, format!("The {field} field is required when template is not present."));
            }
        }
    }
    let key = input.optional("idempotency_key", 100);
    let force = match input.value("force") {
        None | Some(Value::Null) => false,
        Some(value) => boolean(value).unwrap_or_else(|| {
            input.invalid("force", "The force field must be true or false.");
            false
        }),
    };
    input.finish()?;
    if !name.is_empty() {
        let (s, b) = template(&name).ok_or_else(|| Error::new(422, &format!("Unknown template \"{name}\".")))?;
        (subject, text) = (s.to_string(), b.to_string());
        let empty = Map::new();
        let values = input.value("data").and_then(Value::as_object).unwrap_or(&empty);
        for (key, value) in values {
            let replacement = match value {
                Value::String(v) => v.clone(),
                Value::Number(v) => v.to_string(),
                Value::Bool(v) => if *v { "1".to_string() } else { String::new() },
                _ => return Err(Error::new(422, &format!("data.{key} must be text or a number."))),
            };
            let placeholder = format!("{{{{{key}}}}}");
            subject = subject.replace(&placeholder, &replacement);
            text = text.replace(&placeholder, &replacement);
        }
    }
    Ok(Message { channels, user_id, email, phone, subject, body: text, key, force })
}

async fn send(State(ctx): State<Ctx>, _: Backend, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let message = parse(&headers, &body)?;
    let mut results = vec![];
    for channel in &message.channels {
        results.push(queue(&ctx, channel, &message).await?);
    }
    Ok(data(202, results))
}

async fn queue(ctx: &Ctx, channel: &str, message: &Message) -> Result<Value> {
    // Retrying a request with the same key returns the first result instead of sending twice.
    let key = (!message.key.is_empty()).then(|| format!("{}:{channel}", message.key));
    let existing = async || -> Result<Option<Value>> {
        let row: Option<(String, String)> = sqlx::query_as("SELECT id::text, status FROM notifications WHERE idempotency_key = $1")
            .bind(&key)
            .fetch_optional(&ctx.db)
            .await?;
        Ok(row.map(|(id, status)| json!({ "channel": channel, "id": id, "status": status })))
    };
    if let Some(found) = existing().await? {
        return Ok(found);
    }
    let user = (!message.user_id.is_empty()).then_some(message.user_id.as_str());
    if let Some(user) = user
        && !message.force
    {
        let disabled: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM preferences WHERE user_id = $1 AND channel = $2 AND NOT enabled)")
            .bind(user)
            .bind(channel)
            .fetch_one(&ctx.db)
            .await?;
        if disabled {
            return Ok(json!({ "channel": channel, "id": null, "status": "skipped" }));
        }
    }
    let id = new_id();
    let (recipient, status) = match channel {
        "email" => (Some(message.email.as_str()), "queued"),
        "sms" => (Some(message.phone.as_str()), "queued"),
        _ => (None, "sent"),
    };
    let inserted = sqlx::query(
        "INSERT INTO notifications (id, user_id, channel, recipient, subject, body, status, idempotency_key, sent_at)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $7::text = 'sent' THEN now() END) ON CONFLICT (idempotency_key) DO NOTHING",
    )
    .bind(&id)
    .bind(user)
    .bind(channel)
    .bind(recipient)
    .bind(&message.subject)
    .bind(&message.body)
    .bind(status)
    .bind(&key)
    .execute(&ctx.db)
    .await?;
    if inserted.rows_affected() == 0 {
        return existing().await?.ok_or_else(Error::not_found);
    }
    Ok(json!({ "channel": channel, "id": id, "status": status }))
}

async fn show(State(ctx): State<Ctx>, _: Backend, Path(id): Path<String>) -> Result<Response> {
    if !is_id(&id) {
        return Err(Error::not_found());
    }
    let note = sqlx::query_as::<_, Note>(&format!("SELECT {COLUMNS} FROM notifications WHERE id = $1::uuid"))
        .bind(&id)
        .fetch_optional(&ctx.db)
        .await?
        .ok_or_else(Error::not_found)?;
    let mut body = note.summary();
    body["error"] = json!(note.error);
    Ok(data(200, body))
}

/// The signed-in user's in-app inbox.
async fn inbox(State(ctx): State<Ctx>, session: SignedIn, Query(query): Query<HashMap<String, String>>) -> Result<Response> {
    let user = user(&ctx, session).await?;
    let page: i64 = query.get("page").and_then(|p| p.parse().ok()).unwrap_or(1).clamp(1, 1_000_000);
    let (total, unread): (i64, i64) = sqlx::query_as(
        "SELECT count(*), count(*) FILTER (WHERE read_at IS NULL) FROM notifications WHERE user_id = $1 AND channel = 'in_app'",
    )
    .bind(&user)
    .fetch_one(&ctx.db)
    .await?;
    let rows = sqlx::query_as::<_, Note>(&format!(
        "SELECT {COLUMNS} FROM notifications WHERE user_id = $1 AND channel = 'in_app' ORDER BY created_at DESC, id LIMIT 25 OFFSET $2"
    ))
    .bind(&user)
    .bind((page - 1) * 25)
    .fetch_all(&ctx.db)
    .await?;
    let list: Vec<Value> = rows.iter().map(Note::summary).collect();
    let meta = json!({ "unread": unread, "page": page, "last_page": ((total + 24) / 25).max(1) });
    Ok(Json(json!({ "data": list, "meta": meta })).into_response())
}

async fn read(State(ctx): State<Ctx>, session: SignedIn, Path(id): Path<String>) -> Result<Response> {
    let user = user(&ctx, session).await?;
    if !is_id(&id) {
        return Err(Error::not_found());
    }
    let note = sqlx::query_as::<_, Note>(&format!(
        "UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1::uuid AND user_id = $2 AND channel = 'in_app' RETURNING {COLUMNS}"
    ))
    .bind(&id)
    .bind(&user)
    .fetch_optional(&ctx.db)
    .await?
    .ok_or_else(Error::not_found)?;
    Ok(data(200, note.summary()))
}

async fn read_all(State(ctx): State<Ctx>, session: SignedIn) -> Result<Response> {
    let user = user(&ctx, session).await?;
    sqlx::query("UPDATE notifications SET read_at = now() WHERE user_id = $1 AND channel = 'in_app' AND read_at IS NULL")
        .bind(&user)
        .execute(&ctx.db)
        .await?;
    Ok(no_content())
}

async fn saved(ctx: &Ctx, user: &str) -> Result<Response> {
    let rows: Vec<(String, bool)> = sqlx::query_as("SELECT channel, enabled FROM preferences WHERE user_id = $1").bind(user).fetch_all(&ctx.db).await?;
    let enabled: Map<String, Value> = CHANNELS
        .iter()
        .map(|&channel| (channel.to_string(), json!(rows.iter().find(|(c, _)| c == channel).is_none_or(|(_, on)| *on))))
        .collect();
    Ok(data(200, enabled))
}

async fn preferences(State(ctx): State<Ctx>, session: SignedIn) -> Result<Response> {
    let user = user(&ctx, session).await?;
    saved(&ctx, &user).await
}

async fn update_preferences(State(ctx): State<Ctx>, session: SignedIn, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let user = user(&ctx, session).await?;
    let mut input = Input::parse(&headers, &body)?;
    let mut changes = vec![];
    for channel in CHANNELS {
        if !input.has(channel) {
            continue;
        }
        match input.value(channel).and_then(boolean) {
            Some(on) => changes.push((channel, on)),
            None => input.invalid(channel, format!("The {channel} field must be true or false.")),
        }
    }
    input.finish()?;
    for (channel, on) in changes {
        sqlx::query("INSERT INTO preferences (user_id, channel, enabled) VALUES ($1, $2, $3) ON CONFLICT (user_id, channel) DO UPDATE SET enabled = EXCLUDED.enabled")
            .bind(&user)
            .bind(channel)
            .bind(on)
            .execute(&ctx.db)
            .await?;
    }
    saved(&ctx, &user).await
}
