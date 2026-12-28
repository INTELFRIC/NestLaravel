//! What every platform service shares: settings, database, HTTP, tokens and mail.

// Each service uses its own part of this module.
#![allow(dead_code, unused_imports)]

pub mod auth;
pub mod config;
pub mod mail;
pub mod web;

use std::sync::Arc;

use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use tokio_util::task::TaskTracker;

pub use config::{Config, env, number};
pub use web::{Error, Result};

#[derive(Clone)]
pub struct Ctx {
    pub config: Arc<Config>,
    pub db: PgPool,
    /// Work that continues after the response, e.g. sending mail. Shutdown waits for it.
    pub later: TaskTracker,
}

/// Set up logging and settings, and connect to the database.
pub async fn boot() -> anyhow::Result<Ctx> {
    tracing_subscriber::fmt().json().with_target(false).init();
    let config = Config::load();
    let db = PgPoolOptions::new()
        .max_connections(20)
        .acquire_timeout(std::time::Duration::from_secs(10))
        .connect(&config.database_url)
        .await?;
    Ok(Ctx { config: Arc::new(config), db, later: TaskTracker::new() })
}

/// Apply new migrations in order. An advisory lock makes it safe to run from several replicas.
pub async fn migrate(db: &PgPool, migrations: &[(&str, &str)]) -> anyhow::Result<()> {
    let mut tx = db.begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(727274)").execute(&mut *tx).await?;
    sqlx::query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())")
        .execute(&mut *tx)
        .await?;
    for (name, sql) in migrations {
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
pub async fn shutdown() {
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

/// "serve [--port=80] [--host=127.0.0.1]"
pub async fn serve(ctx: Ctx, args: &[String], routes: axum::Router<Ctx>) -> anyhow::Result<()> {
    let option = |name: &str, fallback: &str| {
        args.iter().find_map(|a| a.strip_prefix(name)).unwrap_or(fallback).to_string()
    };
    let address = format!("{}:{}", option("--host=", "127.0.0.1"), option("--port=", "80"));
    let listener = tokio::net::TcpListener::bind(&address).await?;
    web::prune(ctx.db.clone());
    tracing::info!(address, "listening");
    let later = ctx.later.clone();
    let app = web::router(ctx, routes).into_make_service_with_connect_info::<std::net::SocketAddr>();
    axum::serve(listener, app).with_graceful_shutdown(shutdown()).await?;
    later.close();
    later.wait().await;
    Ok(())
}

/// Migrations run at start in development, or when Compose asks for it.
pub fn migrate_on_start(config: &Config) -> bool {
    config.env == "local" || env("RUN_MIGRATIONS", "0") == "1"
}
