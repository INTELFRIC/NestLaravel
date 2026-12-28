//! Email and SMS. In-app notifications are complete as soon as they are stored.

use std::time::Duration;

use sqlx::PgPool;

use crate::kit::{env, mail};

// Waits before the second and third attempt, in seconds.
const BACKOFF: [f64; 2] = [30.0, 300.0];

async fn send(id: &str, channel: &str, recipient: &str, subject: &str, body: &str) -> anyhow::Result<()> {
    if channel == "email" {
        return mail::send(recipient, subject, body).await;
    }
    // "log" sends nothing; "twilio" needs the three TWILIO_ values.
    if env("SMS_DRIVER", "log") == "log" {
        // The number and text are personal data: only the id is logged.
        tracing::info!(notification = id, "SMS not sent (SMS_DRIVER=log)");
        return Ok(());
    }
    let sid = env("TWILIO_SID", "");
    let base = env("TWILIO_URL", "https://api.twilio.com");
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()?
        .post(format!("{}/2010-04-01/Accounts/{sid}/Messages.json", base.trim_end_matches('/')))
        .basic_auth(&sid, Some(env("TWILIO_TOKEN", "")))
        .form(&[("To", recipient), ("From", &env("TWILIO_FROM", "")), ("Body", body)])
        .send()
        .await?
        .error_for_status()?;
    Ok(())
}

/// Sends the oldest due message and reports whether there was one. The row lock is the claim: a worker that
/// dies releases it. A crash after sending sends again (at least once).
async fn deliver_one(db: &PgPool) -> anyhow::Result<bool> {
    let mut tx = db.begin().await?;
    let due: Option<(String, String, String, String, String, i32)> = sqlx::query_as(
        "SELECT id::text, channel, recipient, subject, body, attempts FROM notifications
         WHERE status = 'queued' AND available_at <= now() ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;
    let Some((id, channel, recipient, subject, body, attempts)) = due else {
        return Ok(false);
    };
    match send(&id, &channel, &recipient, &subject, &body).await {
        Ok(()) => {
            sqlx::query("UPDATE notifications SET status = 'sent', sent_at = now(), attempts = attempts + 1, error = NULL WHERE id = $1::uuid")
                .bind(&id)
                .execute(&mut *tx)
                .await?;
        }
        Err(failure) => {
            tracing::warn!(notification = id, attempt = attempts + 1, error = %failure, "delivery failed");
            let text: String = format!("{failure:#}").chars().take(500).collect();
            let sql = match BACKOFF.get(usize::try_from(attempts)?) {
                Some(wait) => sqlx::query("UPDATE notifications SET attempts = attempts + 1, available_at = now() + make_interval(secs => $2) WHERE id = $1::uuid")
                    .bind(&id)
                    .bind(wait),
                None => sqlx::query("UPDATE notifications SET status = 'failed', attempts = attempts + 1, error = $2 WHERE id = $1::uuid")
                    .bind(&id)
                    .bind(text),
            };
            sql.execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(true)
}

pub async fn worker(db: PgPool) -> anyhow::Result<()> {
    let stop = crate::kit::shutdown();
    tokio::pin!(stop);
    loop {
        // A message being sent is finished even when the worker is asked to stop.
        let sent = deliver_one(&db).await.unwrap_or_else(|error| {
            tracing::error!(error = %error, "worker");
            false
        });
        let wait = if sent { Duration::ZERO } else { Duration::from_secs(1) };
        tokio::select! {
            () = &mut stop => return Ok(()),
            () = tokio::time::sleep(wait) => {}
        }
    }
}
