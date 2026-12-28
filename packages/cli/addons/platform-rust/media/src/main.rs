//! media-service: file uploads, thumbnails and delivery.
//!
//!     service serve [--port=80]
//!     service migrate

mod content;
mod kit;
mod media;
mod storage;

const MIGRATIONS: &[(&str, &str)] = &[("0001_media", include_str!("../migrations/0001_media.sql"))];

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map_or("serve", String::as_str);
    let ctx = kit::boot().await?;
    match command {
        "migrate" => kit::migrate(&ctx.db, MIGRATIONS).await,
        "serve" => {
            if kit::migrate_on_start(&ctx.config) {
                kit::migrate(&ctx.db, MIGRATIONS).await?;
            }
            let routes = media::routes()?;
            kit::serve(ctx, &args, routes).await
        }
        other => anyhow::bail!("unknown command {other}"),
    }
}
