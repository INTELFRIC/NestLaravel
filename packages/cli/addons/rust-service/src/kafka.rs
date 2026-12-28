//! The outbox publisher and the consumer.

use std::time::Duration;

use rdkafka::ClientConfig;
use rdkafka::consumer::{CommitMode, Consumer, StreamConsumer};
use rdkafka::message::{Header, Message, OwnedHeaders};
use rdkafka::producer::{FutureProducer, FutureRecord};
use sqlx::PgPool;

use crate::config::env;
use crate::events::{self, Envelope};
use crate::{App, consumers};

fn settings() -> ClientConfig {
    let mut config = ClientConfig::new();
    let protocol = env("KAFKA_SECURITY_PROTOCOL", "plaintext");
    config.set("bootstrap.servers", env("KAFKA_BROKERS", "127.0.0.1:9092")).set("security.protocol", &protocol);
    if protocol.starts_with("sasl") {
        config
            .set("sasl.mechanism", env("KAFKA_SASL_MECHANISM", "SCRAM-SHA-512"))
            .set("sasl.username", env("KAFKA_SASL_USERNAME", ""))
            .set("sasl.password", env("KAFKA_SASL_PASSWORD", ""));
    }
    config
}

// Waits for all replicas and partitions by aggregate id, like the PHP producer (librdkafka).
fn producer() -> anyhow::Result<FutureProducer> {
    Ok(settings().set("acks", "all").set("enable.idempotence", "true").create()?)
}

async fn send(producer: &FutureProducer, topic: &str, key: &[u8], payload: &[u8], headers: OwnedHeaders) -> anyhow::Result<()> {
    let record = FutureRecord::to(topic).key(key).payload(payload).headers(headers);
    producer.send(record, Duration::from_secs(30)).await.map_err(|(error, _)| error)?;
    Ok(())
}

fn header(headers: OwnedHeaders, key: &str, value: &str) -> OwnedHeaders {
    headers.insert(Header { key, value: Some(value) })
}

/// Sends the oldest due event and reports whether there was one. The row lock is the claim: a publisher
/// that dies releases it, so nothing is stuck. A crash after sending sends again (at least once).
async fn publish_one(db: &PgPool, producer: &FutureProducer, max_attempts: i32, dlq: &str) -> anyhow::Result<bool> {
    let mut tx = db.begin().await?;
    let due: Option<(i64, i32, String, String, String, String, String)> = sqlx::query_as(
        "SELECT id, attempts, event_id::text, event_type, aggregate_id, topic, payload::text FROM outbox_messages
         WHERE status = 'pending' AND available_at <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED",
    )
    .fetch_optional(&mut *tx)
    .await?;
    let Some((id, attempts, event_id, event_type, aggregate_id, topic, payload)) = due else {
        return Ok(false);
    };
    let headers = header(header(OwnedHeaders::new(), "event_id", &event_id), "event_type", &event_type);
    match send(producer, &topic, aggregate_id.as_bytes(), payload.as_bytes(), headers.clone()).await {
        Ok(()) => {
            sqlx::query("UPDATE outbox_messages SET status = 'published', attempts = attempts + 1, published_at = now(), last_error = NULL WHERE id = $1")
                .bind(id)
                .execute(&mut *tx)
                .await?;
        }
        Err(failure) => {
            tracing::error!(event_id, error = %failure, "outbox");
            if attempts + 1 >= max_attempts {
                sqlx::query("UPDATE outbox_messages SET status = 'failed', attempts = attempts + 1, last_error = $2 WHERE id = $1")
                    .bind(id)
                    .bind(failure.to_string())
                    .execute(&mut *tx)
                    .await?;
                // Best effort: the row stays "failed" in the database either way.
                let parked = header(headers, "dlq_reason", &failure.to_string());
                if let Err(error) = send(producer, &format!("{topic}{dlq}"), aggregate_id.as_bytes(), payload.as_bytes(), parked).await {
                    tracing::error!(event_id, error = %error, "outbox: could not dead-letter");
                }
            } else {
                // 30 s, 60 s, 120 s ... at most 15 minutes.
                let delay = 30.0 * f64::from(1_i32 << attempts.min(5));
                sqlx::query("UPDATE outbox_messages SET attempts = attempts + 1, last_error = $2, available_at = now() + make_interval(secs => $3) WHERE id = $1")
                    .bind(id)
                    .bind(failure.to_string())
                    .bind(delay.min(900.0))
                    .execute(&mut *tx)
                    .await?;
            }
        }
    }
    tx.commit().await?;
    Ok(true)
}

pub async fn outbox(app: App) -> anyhow::Result<()> {
    let producer = producer()?;
    let max_attempts: i32 = env("KAFKA_OUTBOX_MAX_ATTEMPTS", "5").parse()?;
    let dlq = env("KAFKA_DLQ_SUFFIX", ".dlq");
    let stop = crate::shutdown();
    tokio::pin!(stop);
    loop {
        let sent = publish_one(&app.db, &producer, max_attempts, &dlq).await.unwrap_or_else(|error| {
            tracing::error!(error = %error, "outbox");
            false
        });
        let wait = if sent { Duration::ZERO } else { Duration::from_secs(1) };
        tokio::select! {
            () = &mut stop => return Ok(()),
            () = tokio::time::sleep(wait) => {}
        }
    }
}

async fn once(db: &PgPool, group: &str, event: &Envelope) -> Result<(), consumers::Failure> {
    let retry = |e: sqlx::Error| consumers::Failure::Retry(e.into());
    let mut tx = db.begin().await.map_err(retry)?;
    let marked = sqlx::query("INSERT INTO inbox_events (consumer, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING")
        .bind(group)
        .bind(&event.event_id)
        .execute(&mut *tx)
        .await
        .map_err(retry)?;
    if marked.rows_affected() == 0 {
        return Ok(()); // duplicate
    }
    consumers::handle(&mut tx, event).await?;
    tx.commit().await.map_err(retry)
}

/// Returns the reason when the message must be dead-lettered; `None` when it is safe to commit.
async fn process(db: &PgPool, group: &str, retries: u32, value: &[u8]) -> Option<String> {
    let event = match events::parse(value) {
        Ok(event) => event,
        Err(reason) => return Some(reason),
    };
    if !consumers::handles(&event.event_type) {
        return None;
    }
    let mut attempt = 0;
    loop {
        attempt += 1;
        match once(db, group, &event).await {
            Ok(()) => return None,
            Err(consumers::Failure::Never(error)) => return Some(format!("{error:#}")),
            Err(consumers::Failure::Retry(error)) if attempt > retries => return Some(format!("{error:#}")),
            Err(consumers::Failure::Retry(error)) => {
                tracing::warn!(event_id = event.event_id, attempt, error = %error, "consumer attempt failed");
                tokio::time::sleep(Duration::from_millis(200 * (1 << (attempt - 1).min(5)))).await;
            }
        }
    }
}

pub async fn consume(app: App) -> anyhow::Result<()> {
    let group = env("KAFKA_GROUP_ID", &app.config.name);
    let retries: u32 = env("KAFKA_CONSUMER_MAX_RETRIES", "3").parse()?;
    let dlq = env("KAFKA_DLQ_SUFFIX", ".dlq");
    // Offsets are committed after the work is done.
    let consumer: StreamConsumer = settings()
        .set("group.id", &group)
        .set("enable.auto.commit", "false")
        .set("auto.offset.reset", "earliest")
        .create()?;
    consumer.subscribe(consumers::TOPICS)?;
    let producer = producer()?;
    let stop = crate::shutdown();
    tokio::pin!(stop);
    loop {
        let message = tokio::select! {
            () = &mut stop => return Ok(()),
            message = consumer.recv() => message?,
        };
        let value = message.payload().unwrap_or_default();
        if let Some(reason) = process(&app.db, &group, retries, value).await {
            tracing::error!(topic = message.topic(), offset = message.offset(), reason, "dead-lettering message");
            let headers = header(header(OwnedHeaders::new(), "dlq_reason", &reason), "original_topic", message.topic());
            // If it cannot be parked either, stop without committing: it is delivered again.
            send(&producer, &format!("{}{dlq}", message.topic()), message.key().unwrap_or_default(), value, headers).await?;
        }
        consumer.commit_message(&message, CommitMode::Sync)?;
    }
}
