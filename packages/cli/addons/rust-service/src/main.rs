//! {{service}}-service: an internal Rust microservice behind the NestLaravel gateway.
//!
//!     service serve [--port=8001]   HTTP API
//!     service outbox                publish stored events to Kafka
//!     service consume               handle events from other services
//!     service migrate

mod config;
mod consumers;
mod events;
mod gateway;
mod items;
#[cfg(feature = "kafka")]
mod kafka;

use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::get;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;

use crate::config::Config;

#[derive(Clone)]
pub struct App {
    pub config: Arc<Config>,
    pub db: PgPool,
}

const MIGRATIONS: &[(&str, &str)] = &[
    ("0001_platform", include_str!("../migrations/0001_platform.sql")),
    ("0002_items", include_str!("../migrations/0002_items.sql")),
];

/// Apply new migrations in order. An advisory lock makes it safe to run from several replicas.
async fn migrate(db: &PgPool) -> anyhow::Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(727274)").execute(&mut *tx).await?;
    sqlx::query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
        .execute(&mut *tx)
        .await?;
    for (name, sql) in MIGRATIONS {
        let done: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE name = $1)")
            .bind(name)
            .fetch_one(&mut *tx)
            .await?;
        if done {
            continue;
        }
        sqlx::raw_sql(sql).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO schema_migrations (name) VALUES ($1)").bind(name).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

/// Resolves on SIGINT or SIGTERM.
async fn shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate()).expect("signal handler");
        tokio::select! {
            _ = terminate.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

fn router(app: App) -> Router {
    let up = |State(app): State<App>| async move {
        match sqlx::query("SELECT 1").execute(&app.db).await {
            Ok(_) => StatusCode::OK,
            Err(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    };
    let api = items::routes().layer(axum::middleware::from_fn_with_state(app.clone(), gateway::verify));
    Router::new().route("/up", get(up)).merge(api).with_state(app)
}

async fn serve(app: App, args: &[String]) -> anyhow::Result<()> {
    let option = |name: &str, fallback: &str| args.iter().find_map(|a| a.strip_prefix(name)).unwrap_or(fallback).to_string();
    let address = format!("{}:{}", option("--host=", "127.0.0.1"), option("--port=", "80"));
    let listener = tokio::net::TcpListener::bind(&address).await?;
    gateway::prune(app.db.clone());
    tracing::info!(address, "listening");
    axum::serve(listener, router(app)).with_graceful_shutdown(shutdown()).await?;
    Ok(())
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().json().with_target(false).init();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map_or("serve", String::as_str);
    let config = Config::load();
    let db = PgPoolOptions::new().max_connections(20).connect(&config.database_url).await?;
    let app = App { config: Arc::new(config), db };
    match command {
        "migrate" => migrate(&app.db).await,
        "serve" => {
            // Locally the schema follows the code; in production run "migrate" as a release step.
            if app.config.env == "local" {
                migrate(&app.db).await?;
            }
            serve(app, &args).await
        }
        "outbox" | "consume" => {
            let idle = !app.config.kafka_enabled || (command == "consume" && consumers::TOPICS.is_empty());
            if idle {
                tracing::info!(command, "nothing to do: Kafka is disabled or no topics are subscribed");
                shutdown().await;
                return Ok(());
            }
            #[cfg(feature = "kafka")]
            {
                if command == "outbox" { kafka::outbox(app).await } else { kafka::consume(app).await }
            }
            #[cfg(not(feature = "kafka"))]
            anyhow::bail!("this build has no Kafka support: run it with \"cargo run --features kafka -- {command}\", or in Docker")
        }
        other => anyhow::bail!("unknown command {other} (serve, outbox, consume, migrate)"),
    }
}
