//! notifications-service: email, SMS and in-app notifications.
//!
//!     service serve [--port=80]
//!     service worker              sends queued email and SMS
//!     service migrate

mod deliver;
mod kit;
mod notifications;

const MIGRATIONS: &[(&str, &str)] = &[("0001_notifications", include_str!("../migrations/0001_notifications.sql"))];

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map_or("serve", String::as_str);
    let ctx = kit::boot().await?;
    match command {
        "migrate" => kit::migrate(&ctx.db, MIGRATIONS).await,
        "worker" => deliver::worker(ctx.db).await,
        "serve" => {
            if kit::migrate_on_start(&ctx.config) {
                kit::migrate(&ctx.db, MIGRATIONS).await?;
            }
            kit::serve(ctx, &args, notifications::routes()).await
        }
        other => anyhow::bail!("unknown command {other}"),
    }
}
