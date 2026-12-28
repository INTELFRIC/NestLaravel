//! The Rust side of the NestLaravel Kafka kit: same envelope, outbox, inbox and dead-letter rules.

// Parts are only used once a consumer is added or Kafka is compiled in.
#![allow(dead_code)]

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::PgConnection;

/// What a service publishes. `kind` is "domain.action", e.g. "orders.created".
pub struct Event<'a> {
    pub kind: &'a str,
    pub aggregate_type: &'a str,
    pub aggregate_id: &'a str,
    pub payload: Value,
    pub tenant_id: &'a str,
    pub correlation_id: &'a str,
    /// The id of the event being handled, when this one is its consequence.
    pub causation_id: Option<&'a str>,
}

/// The message format shared with the PHP and Go services.
#[derive(Serialize, Deserialize, Debug)]
pub struct Envelope {
    pub event_id: String,
    pub event_type: String,
    #[serde(default)]
    pub event_version: i64,
    #[serde(default)]
    pub version: i64,
    #[serde(default)]
    pub aggregate_id: String,
    pub aggregate_type: String,
    #[serde(default)]
    pub occurred_at: String,
    #[serde(default)]
    pub producer: String,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub correlation_id: Option<String>,
    #[serde(default)]
    pub causation_id: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tenant_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub traceparent: String,
    pub payload: Value,
}

/// The newest payload schema this service understands.
pub const MAX_VERSION: i64 = 1;

/// Store the event in the outbox using your transaction: it is sent only if the change commits.
pub async fn publish(tx: &mut PgConnection, producer: &str, topic: &str, event: Event<'_>) -> anyhow::Result<()> {
    let optional = |value: &str| (!value.is_empty()).then(|| value.to_string());
    let envelope = Envelope {
        event_id: uuid::Uuid::new_v4().to_string(),
        event_type: event.kind.to_string(),
        event_version: 1,
        version: 1,
        aggregate_id: event.aggregate_id.to_string(),
        aggregate_type: event.aggregate_type.to_string(),
        occurred_at: chrono::Utc::now().format("%Y-%m-%dT%H:%M:%S+00:00").to_string(),
        producer: producer.to_string(),
        source: producer.to_string(),
        correlation_id: optional(event.correlation_id),
        causation_id: event.causation_id.map(str::to_string),
        tenant_id: event.tenant_id.to_string(),
        traceparent: String::new(),
        payload: event.payload,
    };
    sqlx::query("INSERT INTO outbox_messages (event_id, event_type, aggregate_id, topic, payload) VALUES ($1::uuid, $2, $3, $4, $5)")
        .bind(&envelope.event_id)
        .bind(&envelope.event_type)
        .bind(&envelope.aggregate_id)
        .bind(topic)
        .bind(sqlx::types::Json(&envelope))
        .execute(tx)
        .await?;
    Ok(())
}

/// Validates an incoming message the way the PHP consumer does. An error means it can never be processed.
pub fn parse(value: &[u8]) -> Result<Envelope, String> {
    let mut envelope: Envelope = serde_json::from_slice(value).map_err(|e| format!("invalid event: {e}"))?;
    // PHP encodes an empty payload as [].
    if envelope.payload.as_array().is_some_and(Vec::is_empty) {
        envelope.payload = Value::Object(Map::new());
    }
    if envelope.event_version == 0 {
        envelope.event_version = envelope.version.max(1);
    }
    let short = |v: &str| !v.is_empty() && v.len() <= 191;
    if !short(&envelope.event_id) || !short(&envelope.event_type) {
        return Err("invalid event: event_id and event_type are required".to_string());
    }
    if envelope.aggregate_type.is_empty() || !envelope.payload.is_object() {
        return Err("invalid event: aggregate_type and payload are required".to_string());
    }
    if !(1..=MAX_VERSION).contains(&envelope.event_version) {
        return Err(format!("invalid event: unsupported event_version {}", envelope.event_version));
    }
    Ok(envelope)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_a_php_envelope_with_an_empty_payload() {
        let event = parse(br#"{"event_id":"1","event_type":"a.b","aggregate_type":"a","payload":[]}"#).unwrap();
        assert!(event.payload.is_object());
        assert_eq!(event.event_version, 1);
    }

    #[test]
    fn refuses_unknown_versions_and_missing_fields() {
        assert!(parse(br#"{"event_id":"1","event_type":"a.b","aggregate_type":"a","event_version":2,"payload":{}}"#).is_err());
        assert!(parse(br#"{"event_type":"a.b","aggregate_type":"a","payload":{}}"#).is_err());
        assert!(parse(b"nope").is_err());
    }
}
