//! Events from other services this one reacts to: add the topics, then handle each event type.

#![allow(dead_code, unused_variables)]

use sqlx::PgConnection;

use crate::events::Envelope;

/// e.g. `&["orders.events"]`.
pub const TOPICS: &[&str] = &[];

pub enum Failure {
    /// Retrying may help.
    Retry(anyhow::Error),
    /// Retrying cannot help: the message goes straight to the dead-letter topic.
    Never(anyhow::Error),
}

/// Whether this service reacts to the event type. Other types on the same topic are skipped.
pub fn handles(event_type: &str) -> bool {
    false
}

/// Do the business work. Write through `tx`: the change and the "already handled" mark commit together.
pub async fn handle(tx: &mut PgConnection, event: &Envelope) -> Result<(), Failure> {
    Ok(())
}
