//! The example module: replace it with your own domain.

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::App;
use crate::events::{self, Event};
use crate::gateway::Identity;

#[derive(Serialize, sqlx::FromRow)]
struct Item {
    id: String,
    name: String,
    created_at: DateTime<Utc>,
}

/// Routes are under /api/v1/{{service}}, the path the gateway forwards.
pub fn routes() -> Router<App> {
    Router::new().route("/api/v1/{{service}}", get(list).post(create))
}

// Details stay in the log; callers only learn that it failed.
struct Failure(anyhow::Error);

impl<E: Into<anyhow::Error>> From<E> for Failure {
    fn from(error: E) -> Self {
        Self(error.into())
    }
}

impl IntoResponse for Failure {
    fn into_response(self) -> Response {
        tracing::error!(error = %format!("{:#}", self.0), "request failed");
        reply(StatusCode::INTERNAL_SERVER_ERROR, json!({ "success": false, "message": "Server error." }))
    }
}

fn reply(status: StatusCode, body: serde_json::Value) -> Response {
    (status, Json(body)).into_response()
}

// Every query is scoped to the signed tenant and user.
async fn list(State(app): State<App>, Extension(who): Extension<Identity>) -> Result<Response, Failure> {
    let items: Vec<Item> = sqlx::query_as(
        "SELECT id::text, name, created_at FROM items WHERE tenant_id = $1 AND owner_id = $2 ORDER BY created_at DESC LIMIT 50",
    )
    .bind(&who.tenant_id)
    .bind(&who.user_id)
    .fetch_all(&app.db)
    .await?;
    Ok(reply(StatusCode::OK, json!({ "success": true, "data": items })))
}

#[derive(Deserialize)]
struct Input {
    name: String,
}

async fn create(State(app): State<App>, Extension(who): Extension<Identity>, body: Bytes) -> Result<Response, Failure> {
    if who.user_id.is_empty() {
        return Ok(reply(StatusCode::UNAUTHORIZED, json!({ "success": false, "message": "Unauthenticated." })));
    }
    let name = serde_json::from_slice::<Input>(&body).map(|i| i.name.trim().to_string()).unwrap_or_default();
    if name.is_empty() || name.len() > 200 {
        let message = "name is required (at most 200 characters).";
        return Ok(reply(StatusCode::UNPROCESSABLE_ENTITY, json!({ "success": false, "message": message })));
    }
    let item = Item { id: uuid::Uuid::new_v4().to_string(), name, created_at: Utc::now() };

    // The row and its event commit together, or neither does.
    let mut tx = app.db.begin().await?;
    sqlx::query("INSERT INTO items (id, owner_id, tenant_id, name, created_at) VALUES ($1::uuid, $2, $3, $4, $5)")
        .bind(&item.id)
        .bind(&who.user_id)
        .bind(&who.tenant_id)
        .bind(&item.name)
        .bind(item.created_at)
        .execute(&mut *tx)
        .await?;
    let event = Event {
        kind: "{{snake}}.created",
        aggregate_type: "{{snake}}",
        aggregate_id: &item.id,
        payload: json!({ "id": item.id, "name": item.name, "owner_id": who.user_id }),
        tenant_id: &who.tenant_id,
        correlation_id: &who.correlation_id,
        causation_id: None,
    };
    events::publish(&mut tx, &app.config.name, &app.config.topic, event).await?;
    tx.commit().await?;
    Ok(reply(StatusCode::CREATED, json!({ "success": true, "data": item })))
}
