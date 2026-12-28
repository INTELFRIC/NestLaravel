use std::time::Duration;

use lettre::message::Mailbox;
use lettre::message::header::ContentType;
use lettre::transport::smtp::authentication::Credentials;
use lettre::transport::smtp::client::{Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor};

use super::env;

/// A plain text message through MAIL_HOST. STARTTLS is used when the server offers it;
/// port 465 uses TLS from the start.
pub async fn send(to: &str, subject: &str, body: &str) -> anyhow::Result<()> {
    let name = env("MAIL_FROM_NAME", "");
    let from = Mailbox::new((!name.is_empty()).then_some(name), env("MAIL_FROM_ADDRESS", "noreply@example.com").parse()?);
    let message = Message::builder()
        .from(from)
        .to(to.parse()?)
        .subject(subject.split_whitespace().collect::<Vec<_>>().join(" "))
        .header(ContentType::TEXT_PLAIN)
        .body(body.to_string())?;
    let host = env("MAIL_HOST", "127.0.0.1");
    let port: u16 = env("MAIL_PORT", "1025").parse()?;
    let parameters = TlsParameters::new(host.clone())?;
    let mut transport = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&host)
        .port(port)
        .timeout(Some(Duration::from_secs(30)));
    let user = env("MAIL_USERNAME", "");
    transport = transport.tls(match (port, user.is_empty()) {
        (465, _) => Tls::Wrapper(parameters),
        (_, true) => Tls::Opportunistic(parameters),
        // A password is never sent over an unencrypted connection.
        (_, false) => Tls::Required(parameters),
    });
    if !user.is_empty() {
        transport = transport.credentials(Credentials::new(user, env("MAIL_PASSWORD", "")));
    }
    transport.build().send(message).await?;
    Ok(())
}
