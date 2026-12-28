//! The service itself: change it as you like.

use axum::Json;
use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use chrono::{DateTime, Duration, Utc};
use serde_json::{Value, json};
use sqlx::types::Json as Jsonb;
use sqlx::{PgPool, Row};

use crate::kit::auth::{AUDIENCE, Claims, SignedIn, components, hash, is_id, new_id, random, sign};
use crate::kit::web::{self, ClientIp, Input, data, message, no_content};
use crate::kit::{Ctx, Error, Result, env, mail, number};
use crate::security::{check_password, decrypt, encrypt, hash_password, totp_match, totp_secret};

pub fn routes() -> Router<Ctx> {
    Router::new()
        .route("/.well-known/jwks.json", get(jwks))
        .route("/auth/register", post(register))
        .route("/auth/login", post(login))
        .route("/auth/refresh", post(refresh))
        .route("/auth/forgot-password", post(forgot_password))
        .route("/auth/reset-password", post(reset_password))
        .route("/auth/verify-email", post(verify_email))
        .route("/auth/me", get(me).put(update_profile).delete(delete_account))
        .route("/auth/logout", post(logout))
        .route("/auth/email/resend", post(resend_verification))
        .route("/auth/change-password", post(change_password))
        .route("/auth/sessions", get(sessions))
        .route("/auth/sessions/{id}", delete(revoke_session))
        .route("/auth/2fa/setup", post(setup_two_factor))
        .route("/auth/2fa/confirm", post(confirm_two_factor))
        .route("/auth/2fa/disable", post(disable_two_factor))
}

fn access_ttl() -> i64 {
    number("ACCESS_TOKEN_MINUTES", 15) * 60
}

fn frontend() -> String {
    env("APP_FRONTEND_URL", "http://localhost:3000").trim_end_matches('/').to_string()
}

/// Public endpoints share 30 requests a minute per client address.
async fn open(ctx: &Ctx, ip: &ClientIp) -> Result<()> {
    web::throttle(&ctx.db, &format!("auth:{}", ip.0), 30).await
}

struct User {
    id: String,
    name: String,
    email: String,
    password: String,
    roles: Vec<String>,
    recovery_codes: Vec<String>,
    verified: bool,
    two_factor: bool,
    totp_secret: String,
}

impl User {
    fn profile(&self) -> Value {
        json!({ "id": self.id, "name": self.name, "email": self.email, "roles": self.roles, "email_verified": self.verified, "two_factor": self.two_factor })
    }
}

/// `column` is "id::text" or "email".
async fn find(db: &PgPool, column: &str, value: &str) -> Result<Option<User>> {
    let sql = format!(
        "SELECT id::text, name, email, password, roles, recovery_codes, totp_secret,
                email_verified_at IS NOT NULL, totp_confirmed_at IS NOT NULL FROM users WHERE {column} = $1"
    );
    let Some(row) = sqlx::query(&sql).bind(value).fetch_optional(db).await? else {
        return Ok(None);
    };
    Ok(Some(User {
        id: row.try_get(0)?,
        name: row.try_get(1)?,
        email: row.try_get(2)?,
        password: row.try_get(3)?,
        roles: row.try_get::<Jsonb<Vec<String>>, _>(4)?.0,
        recovery_codes: row.try_get::<Option<Jsonb<Vec<String>>>, _>(5)?.map(|j| j.0).unwrap_or_default(),
        totp_secret: row.try_get::<Option<String>, _>(6)?.unwrap_or_default(),
        verified: row.try_get(7)?,
        two_factor: row.try_get(8)?,
    }))
}

/// A short-lived access token and a single-use refresh token. Only hashes are stored.
async fn issue(ctx: &Ctx, headers: &HeaderMap, ip: &ClientIp, user: &User, family: Option<String>) -> Result<Value> {
    let family = family.unwrap_or_else(new_id);
    let refresh = random(64);
    let agent: String = headers.get("user-agent").and_then(|v| v.to_str().ok()).unwrap_or_default().chars().take(250).collect();
    sqlx::query("INSERT INTO refresh_tokens (user_id, family, token_hash, ip, user_agent, expires_at) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)")
        .bind(&user.id)
        .bind(&family)
        .bind(hash(&refresh))
        .bind(&ip.0)
        .bind(agent)
        .bind(Utc::now() + Duration::days(number("REFRESH_TOKEN_DAYS", 30)))
        .execute(&ctx.db)
        .await?;
    let now = Utc::now().timestamp();
    let ttl = access_ttl();
    let claims = Claims {
        iss: ctx.config.issuer.clone(),
        aud: AUDIENCE.to_string(),
        sub: user.id.clone(),
        sid: family,
        email: user.email.clone(),
        roles: user.roles.clone(),
        iat: now,
        exp: now + ttl,
    };
    let access = sign(&claims, &ctx.config.private_key)?;
    Ok(json!({ "token_type": "Bearer", "access_token": access, "expires_in": ttl, "refresh_token": refresh }))
}

async fn revoke_family(db: &PgPool, family: &str) -> Result<()> {
    sqlx::query("UPDATE refresh_tokens SET revoked_at = now() WHERE family = $1::uuid AND revoked_at IS NULL")
        .bind(family)
        .execute(db)
        .await?;
    Ok(())
}

/// Signs the user out everywhere, except in the family `except`.
async fn revoke_all(db: &PgPool, user_id: &str, except: &str) -> Result<()> {
    sqlx::query("UPDATE refresh_tokens SET revoked_at = now() WHERE user_id = $1::uuid AND revoked_at IS NULL AND family::text <> $2")
        .bind(user_id)
        .bind(except)
        .execute(db)
        .await?;
    Ok(())
}

async fn one_time(db: &PgPool, user_id: &str, purpose: &str, valid: Duration) -> Result<String> {
    let token = random(64);
    sqlx::query("DELETE FROM one_time_tokens WHERE user_id = $1::uuid AND purpose = $2").bind(user_id).bind(purpose).execute(db).await?;
    sqlx::query("INSERT INTO one_time_tokens (user_id, purpose, token_hash, expires_at) VALUES ($1::uuid, $2, $3, $4)")
        .bind(user_id)
        .bind(purpose)
        .bind(hash(&token))
        .bind(Utc::now() + valid)
        .execute(db)
        .await?;
    Ok(token)
}

/// Spend a link token. The delete decides the winner when it is used twice at once.
async fn redeem(db: &PgPool, token: &str, purpose: &str) -> Result<User> {
    let spent: Option<(String, bool)> = sqlx::query_as(
        "DELETE FROM one_time_tokens WHERE token_hash = $1 AND purpose = $2 RETURNING user_id::text, expires_at > now()",
    )
    .bind(hash(token))
    .bind(purpose)
    .fetch_optional(db)
    .await?;
    let bad = || Error::new(422, "This link is invalid or has expired.");
    let Some((user_id, true)) = spent else { return Err(bad()) };
    find(db, "id::text", &user_id).await?.ok_or_else(bad)
}

/// The signed-in user, only while their session has not been signed out.
async fn current_user(db: &PgPool, session: &SignedIn) -> Result<User> {
    let actor = &session.0;
    if !is_id(&actor.session_id) || !is_id(&actor.user_id) {
        return Err(Error::unauthenticated());
    }
    let active: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM refresh_tokens WHERE family = $1::uuid AND revoked_at IS NULL)")
        .bind(&actor.session_id)
        .fetch_one(db)
        .await?;
    if !active {
        return Err(Error::unauthenticated());
    }
    find(db, "id::text", &actor.user_id).await?.ok_or_else(Error::unauthenticated)
}

/// Signed-in endpoints share 60 requests a minute per user.
async fn session_user(ctx: &Ctx, session: &SignedIn) -> Result<User> {
    web::throttle(&ctx.db, &format!("user:{}", session.0.user_id), 60).await?;
    current_user(&ctx.db, session).await
}

fn email(input: &mut Input) -> String {
    let value = input.required("email", 255).to_lowercase();
    if !value.is_empty() && value.parse::<lettre::Address>().is_err() {
        input.invalid("email", "The email field must be a valid email address.");
    }
    value
}

fn new_password(input: &mut Input) -> String {
    let value = input.required("password", 200);
    if !value.is_empty() && value.chars().count() < 10 {
        input.invalid("password", "The password field must be at least 10 characters.");
    }
    value
}

// Hashing is deliberately slow, so it runs off the request threads.
async fn hashed(password: String) -> Result<String> {
    Ok(tokio::task::spawn_blocking(move || hash_password(&password)).await??)
}

async fn checked(password: String, stored: String) -> Result<bool> {
    Ok(tokio::task::spawn_blocking(move || check_password(&password, &stored)).await?)
}

/// Creates a token and mails its link, after the response.
fn send_link(ctx: &Ctx, user_id: String, to: String, purpose: &'static str) {
    let db = ctx.db.clone();
    let (page, subject, intro, valid) = match purpose {
        "verify" => ("verify-email", "Verify your email", "Confirm your email address:", Duration::hours(24)),
        _ => ("reset-password", "Reset your password", "Reset your password (valid for 60 minutes):", Duration::hours(1)),
    };
    ctx.later.spawn(async move {
        let sent = match one_time(&db, &user_id, purpose, valid).await {
            Ok(token) => mail::send(&to, subject, &format!("{intro}\n{}/{page}?token={token}", frontend())).await,
            Err(_) => return,
        };
        if let Err(error) = sent {
            tracing::error!(purpose, error = %error, "could not send mail");
        }
    });
}

async fn register(State(ctx): State<Ctx>, ip: ClientIp, headers: HeaderMap, body: Bytes) -> Result<Response> {
    open(&ctx, &ip).await?;
    if env("AUTH_REGISTRATION", "true") == "false" {
        return Err(Error::new(403, "Registration is closed."));
    }
    let mut input = Input::parse(&headers, &body)?;
    let name = input.required("name", 100);
    let address = email(&mut input);
    let password = new_password(&mut input);
    let taken = "The email has already been taken.";
    if !address.is_empty() && find(&ctx.db, "email", &address).await?.is_some() {
        input.invalid("email", taken);
    }
    input.finish()?;
    let inserted: Option<String> = sqlx::query_scalar(
        "INSERT INTO users (id, name, email, password) VALUES ($1::uuid, $2, $3, $4) ON CONFLICT (email) DO NOTHING RETURNING id::text",
    )
    .bind(new_id())
    .bind(&name)
    .bind(&address)
    .bind(hashed(password).await?)
    .fetch_optional(&ctx.db)
    .await?;
    let id = inserted.ok_or_else(|| Error::invalid("email", taken))?;
    let user = find(&ctx.db, "id::text", &id).await?.ok_or_else(Error::not_found)?;
    send_link(&ctx, user.id.clone(), user.email.clone(), "verify");
    let mut tokens = issue(&ctx, &headers, &ip, &user, None).await?;
    tokens["user"] = user.profile();
    Ok(data(201, tokens))
}

async fn login(State(ctx): State<Ctx>, ip: ClientIp, headers: HeaderMap, body: Bytes) -> Result<Response> {
    open(&ctx, &ip).await?;
    let mut input = Input::parse(&headers, &body)?;
    let address = input.required("email", 255).to_lowercase();
    let password = input.required("password", 200);
    let otp = input.optional("otp", 10);
    let recovery = input.optional("recovery_code", 40);
    input.finish()?;

    let throttle = format!("login:{address}|{}", ip.0);
    if web::attempts(&ctx.db, &throttle).await? >= 5 {
        return Err(Error::new(429, "Too many attempts. Try again in a minute."));
    }
    let user = find(&ctx.db, "email", &address).await?;
    // Checked for unknown emails too, so response time does not reveal which accounts exist.
    static DUMMY: tokio::sync::OnceCell<String> = tokio::sync::OnceCell::const_new();
    let stored = match &user {
        Some(user) => user.password.clone(),
        None => DUMMY.get_or_try_init(|| hashed("not-a-password".to_string())).await?.clone(),
    };
    let correct = checked(password, stored).await?;
    let Some(user) = user.filter(|_| correct) else {
        web::hit(&ctx.db, &throttle).await?;
        return Err(Error::new(401, "These credentials do not match our records."));
    };
    if user.two_factor && !second_factor(&ctx, &user, &otp, &recovery).await? {
        if !otp.is_empty() || !recovery.is_empty() {
            web::hit(&ctx.db, &throttle).await?;
        }
        let body = json!({ "message": "A two-factor code is required.", "two_factor_required": true });
        return Ok((axum::http::StatusCode::UNAUTHORIZED, Json(body)).into_response());
    }
    web::clear(&ctx.db, &throttle).await?;
    let mut tokens = issue(&ctx, &headers, &ip, &user, None).await?;
    tokens["user"] = user.profile();
    Ok(data(200, tokens))
}

async fn second_factor(ctx: &Ctx, user: &User, otp: &str, recovery: &str) -> Result<bool> {
    let changed = if !otp.is_empty() {
        let secret = decrypt(&ctx.config.app_key, &user.totp_secret)?;
        let Some(step) = totp_match(&secret, otp) else { return Ok(false) };
        // A code is accepted once: replaying it inside its 30 seconds fails.
        sqlx::query("UPDATE users SET totp_last_step = $2 WHERE id = $1::uuid AND (totp_last_step IS NULL OR totp_last_step < $2)")
            .bind(&user.id)
            .bind(step)
            .execute(&ctx.db)
            .await?
    } else if !recovery.is_empty() && user.recovery_codes.contains(&hash(recovery)) {
        sqlx::query("UPDATE users SET recovery_codes = recovery_codes - $2::text WHERE id = $1::uuid AND recovery_codes ? $2::text")
            .bind(&user.id)
            .bind(hash(recovery))
            .execute(&ctx.db)
            .await?
    } else {
        return Ok(false);
    };
    Ok(changed.rows_affected() > 0)
}

/// Rotation: each refresh token works once. A second use means it was copied, so the whole sign-in ends.
async fn refresh(State(ctx): State<Ctx>, ip: ClientIp, headers: HeaderMap, body: Bytes) -> Result<Response> {
    open(&ctx, &ip).await?;
    let mut input = Input::parse(&headers, &body)?;
    let token = input.required("refresh_token", 200);
    input.finish()?;
    let invalid = || Error::new(401, "Invalid refresh token.");
    let row: Option<(i64, String, String, bool)> = sqlx::query_as(
        "SELECT id, user_id::text, family::text, revoked_at IS NULL AND expires_at > now() FROM refresh_tokens WHERE token_hash = $1",
    )
    .bind(hash(&token))
    .fetch_optional(&ctx.db)
    .await?;
    let Some((id, user_id, family, true)) = row else { return Err(invalid()) };
    let first = sqlx::query("UPDATE refresh_tokens SET used_at = now() WHERE id = $1 AND used_at IS NULL").bind(id).execute(&ctx.db).await?;
    if first.rows_affected() == 0 {
        revoke_family(&ctx.db, &family).await?;
        return Err(invalid());
    }
    let user = find(&ctx.db, "id::text", &user_id).await?.ok_or_else(invalid)?;
    Ok(data(200, issue(&ctx, &headers, &ip, &user, Some(family)).await?))
}

/// Also the introspection endpoint: unlike local verification it rejects signed-out sessions at once.
async fn me(State(ctx): State<Ctx>, session: SignedIn) -> Result<Response> {
    Ok(data(200, session_user(&ctx, &session).await?.profile()))
}

async fn logout(State(ctx): State<Ctx>, session: SignedIn) -> Result<Response> {
    if is_id(&session.0.session_id) {
        revoke_family(&ctx.db, &session.0.session_id).await?;
    }
    Ok(no_content())
}

async fn forgot_password(State(ctx): State<Ctx>, ip: ClientIp, headers: HeaderMap, body: Bytes) -> Result<Response> {
    open(&ctx, &ip).await?;
    let mut input = Input::parse(&headers, &body)?;
    let address = email(&mut input);
    input.finish()?;
    // Looked up after the response so that timing does not reveal whether the account exists.
    let later = ctx.clone();
    ctx.later.spawn(async move {
        if let Ok(Some(user)) = find(&later.db, "email", &address).await {
            send_link(&later, user.id, user.email, "reset");
        }
    });
    Ok(message("If that account exists, a reset link is on its way."))
}

async fn reset_password(State(ctx): State<Ctx>, ip: ClientIp, headers: HeaderMap, body: Bytes) -> Result<Response> {
    open(&ctx, &ip).await?;
    let mut input = Input::parse(&headers, &body)?;
    let token = input.required("token", 200);
    let password = new_password(&mut input);
    input.finish()?;
    let user = redeem(&ctx.db, &token, "reset").await?;
    sqlx::query("UPDATE users SET password = $2, email_verified_at = COALESCE(email_verified_at, now()), updated_at = now() WHERE id = $1::uuid")
        .bind(&user.id)
        .bind(hashed(password).await?)
        .execute(&ctx.db)
        .await?;
    revoke_all(&ctx.db, &user.id, "").await?;
    Ok(message("Password changed. Sign in again."))
}

async fn verify_email(State(ctx): State<Ctx>, ip: ClientIp, headers: HeaderMap, body: Bytes) -> Result<Response> {
    open(&ctx, &ip).await?;
    let mut input = Input::parse(&headers, &body)?;
    let token = input.required("token", 200);
    input.finish()?;
    let user = redeem(&ctx.db, &token, "verify").await?;
    sqlx::query("UPDATE users SET email_verified_at = now(), updated_at = now() WHERE id = $1::uuid").bind(&user.id).execute(&ctx.db).await?;
    Ok(message("Email verified."))
}

async fn resend_verification(State(ctx): State<Ctx>, session: SignedIn) -> Result<Response> {
    let user = session_user(&ctx, &session).await?;
    if !user.verified {
        send_link(&ctx, user.id, user.email, "verify");
    }
    Ok(message("Sent if your email is not verified yet."))
}

/// A new email address needs the password: whoever controls the address can reset the password.
async fn update_profile(State(ctx): State<Ctx>, session: SignedIn, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let mut user = session_user(&ctx, &session).await?;
    let mut input = Input::parse(&headers, &body)?;
    let name = input.required("name", 100);
    let address = email(&mut input);
    let password = input.optional("password", 200);
    let moved = address != user.email;
    if !address.is_empty() && moved && find(&ctx.db, "email", &address).await?.is_some() {
        input.invalid("email", "The email has already been taken.");
    }
    input.finish()?;
    if moved && !checked(password, user.password.clone()).await? {
        return Err(Error::new(422, "Enter your password to change the email address."));
    }
    sqlx::query("UPDATE users SET name = $2, email = $3, email_verified_at = CASE WHEN email = $3 THEN email_verified_at END, updated_at = now() WHERE id = $1::uuid")
        .bind(&user.id)
        .bind(&name)
        .bind(&address)
        .execute(&ctx.db)
        .await?;
    user.name = name;
    user.email = address;
    if moved {
        user.verified = false;
        // Links sent to the old address stop working.
        sqlx::query("DELETE FROM one_time_tokens WHERE user_id = $1::uuid").bind(&user.id).execute(&ctx.db).await?;
        send_link(&ctx, user.id.clone(), user.email.clone(), "verify");
    }
    Ok(data(200, user.profile()))
}

async fn delete_account(State(ctx): State<Ctx>, session: SignedIn, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let user = confirmed(&ctx, &session, &headers, &body).await?;
    // Sessions and link tokens go with the user (foreign keys cascade).
    sqlx::query("DELETE FROM users WHERE id = $1::uuid").bind(&user.id).execute(&ctx.db).await?;
    Ok(no_content())
}

async fn change_password(State(ctx): State<Ctx>, session: SignedIn, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let user = session_user(&ctx, &session).await?;
    let mut input = Input::parse(&headers, &body)?;
    let current = input.required("current_password", 200);
    let password = new_password(&mut input);
    input.finish()?;
    if !checked(current, user.password).await? {
        return Err(Error::new(422, "The current password is wrong."));
    }
    sqlx::query("UPDATE users SET password = $2, updated_at = now() WHERE id = $1::uuid")
        .bind(&user.id)
        .bind(hashed(password).await?)
        .execute(&ctx.db)
        .await?;
    revoke_all(&ctx.db, &user.id, &session.0.session_id).await?;
    Ok(message("Password changed."))
}

async fn sessions(State(ctx): State<Ctx>, session: SignedIn) -> Result<Response> {
    let user = session_user(&ctx, &session).await?;
    let rows: Vec<(String, String, String, DateTime<Utc>)> = sqlx::query_as(
        "SELECT family::text, ip, user_agent, created_at FROM refresh_tokens
         WHERE user_id = $1::uuid AND revoked_at IS NULL AND used_at IS NULL AND expires_at > now() ORDER BY created_at DESC",
    )
    .bind(&user.id)
    .fetch_all(&ctx.db)
    .await?;
    let list: Vec<Value> = rows
        .into_iter()
        .map(|(family, ip, agent, created)| {
            json!({ "id": family, "ip": ip, "user_agent": agent, "last_active": created.format("%Y-%m-%d %H:%M:%S").to_string(), "current": family == session.0.session_id })
        })
        .collect();
    Ok(data(200, list))
}

async fn revoke_session(State(ctx): State<Ctx>, session: SignedIn, Path(family): Path<String>) -> Result<Response> {
    let user = session_user(&ctx, &session).await?;
    if !is_id(&family) {
        return Err(Error::not_found());
    }
    let owned: bool = sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM refresh_tokens WHERE family = $1::uuid AND user_id = $2::uuid)")
        .bind(&family)
        .bind(&user.id)
        .fetch_one(&ctx.db)
        .await?;
    if !owned {
        return Err(Error::not_found());
    }
    revoke_family(&ctx.db, &family).await?;
    Ok(no_content())
}

/// Changing 2FA needs the password again, so a stolen access token is not enough.
async fn confirmed(ctx: &Ctx, session: &SignedIn, headers: &HeaderMap, body: &[u8]) -> Result<User> {
    let user = session_user(ctx, session).await?;
    let mut input = Input::parse(headers, body)?;
    let password = input.required("password", 200);
    input.finish()?;
    if !checked(password, user.password.clone()).await? {
        return Err(Error::new(422, "The password is wrong."));
    }
    Ok(user)
}

/// Step 1: a new secret to scan. Two-factor is not active until a code from it is confirmed.
async fn setup_two_factor(State(ctx): State<Ctx>, session: SignedIn, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let user = confirmed(&ctx, &session, &headers, &body).await?;
    if user.two_factor {
        return Err(Error::new(409, "Two-factor authentication is already on."));
    }
    let secret = totp_secret();
    sqlx::query("UPDATE users SET totp_secret = $2 WHERE id = $1::uuid")
        .bind(&user.id)
        .bind(encrypt(&ctx.config.app_key, &secret)?)
        .execute(&ctx.db)
        .await?;
    let encode = |v: &str| percent_encoding::utf8_percent_encode(v, percent_encoding::NON_ALPHANUMERIC).to_string();
    let label = encode(&format!("{}:{}", ctx.config.name, user.email));
    let url = format!("otpauth://totp/{label}?secret={secret}&issuer={}", encode(&ctx.config.name));
    Ok(data(200, json!({ "secret": secret, "otpauth_url": url })))
}

async fn confirm_two_factor(State(ctx): State<Ctx>, session: SignedIn, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let user = session_user(&ctx, &session).await?;
    let mut input = Input::parse(&headers, &body)?;
    let otp = input.required("otp", 10);
    input.finish()?;
    if user.totp_secret.is_empty() || user.two_factor {
        return Err(Error::new(409, "Start the setup first."));
    }
    let secret = decrypt(&ctx.config.app_key, &user.totp_secret)?;
    let step = totp_match(&secret, &otp).ok_or_else(|| Error::new(422, "That code is not valid."))?;
    let codes: Vec<String> = (0..8).map(|_| random(10)).collect();
    let hashes: Vec<String> = codes.iter().map(|c| hash(c)).collect();
    sqlx::query("UPDATE users SET totp_confirmed_at = now(), totp_last_step = $2, recovery_codes = $3, updated_at = now() WHERE id = $1::uuid")
        .bind(&user.id)
        .bind(step)
        .bind(Jsonb(hashes))
        .execute(&ctx.db)
        .await?;
    // Shown once; only hashes are kept.
    Ok(data(200, json!({ "recovery_codes": codes })))
}

async fn disable_two_factor(State(ctx): State<Ctx>, session: SignedIn, headers: HeaderMap, body: Bytes) -> Result<Response> {
    let user = confirmed(&ctx, &session, &headers, &body).await?;
    sqlx::query("UPDATE users SET totp_secret = NULL, totp_confirmed_at = NULL, totp_last_step = NULL, recovery_codes = NULL WHERE id = $1::uuid")
        .bind(&user.id)
        .execute(&ctx.db)
        .await?;
    Ok(no_content())
}

async fn jwks(State(ctx): State<Ctx>) -> Result<Json<Value>> {
    let (n, e) = components(&ctx.config.public_key).ok_or_else(|| anyhow::anyhow!("AUTH_PUBLIC_KEY is not set"))?;
    let encode = |v: Vec<u8>| URL_SAFE_NO_PAD.encode(v);
    Ok(Json(json!({ "keys": [{ "kty": "RSA", "alg": "RS256", "use": "sig", "n": encode(n), "e": encode(e) }] })))
}

/// Grant or remove a role; it applies from the next token.
pub async fn role(db: &PgPool, mut args: Vec<String>) -> anyhow::Result<()> {
    let remove = args.iter().any(|a| a == "--remove");
    args.retain(|a| a != "--remove");
    let [email, role] = args.as_slice() else { anyhow::bail!("usage: role <email> <role> [--remove]") };
    let email = email.to_lowercase();
    let current: Option<Jsonb<Vec<String>>> = sqlx::query_scalar("SELECT roles FROM users WHERE email = $1").bind(&email).fetch_optional(db).await?;
    let mut roles = current.ok_or_else(|| anyhow::anyhow!("no user with email {email}"))?.0;
    roles.retain(|r| r != role);
    if !remove {
        roles.push(role.clone());
    }
    sqlx::query("UPDATE users SET roles = $2, updated_at = now() WHERE email = $1").bind(&email).bind(Jsonb(&roles)).execute(db).await?;
    println!("{email}: {} (applies from the next token)", roles.join(", "));
    Ok(())
}
