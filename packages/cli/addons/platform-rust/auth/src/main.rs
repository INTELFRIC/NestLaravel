//! auth-service: accounts, tokens, email verification, password reset and two-factor sign-in.
//!
//!     service serve [--port=80]
//!     service migrate
//!     service role <email> <role> [--remove]

mod auth;
mod kit;
mod security;

const MIGRATIONS: &[(&str, &str)] = &[("0001_auth", include_str!("../migrations/0001_auth.sql"))];

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map_or("serve", String::as_str);
    let ctx = kit::boot().await?;
    match command {
        "migrate" => kit::migrate(&ctx.db, MIGRATIONS).await,
        "role" => auth::role(&ctx.db, args[1..].to_vec()).await,
        "serve" => {
            if kit::migrate_on_start(&ctx.config) {
                kit::migrate(&ctx.db, MIGRATIONS).await?;
            }
            kit::serve(ctx, &args, auth::routes()).await
        }
        other => anyhow::bail!("unknown command {other}"),
    }
}
