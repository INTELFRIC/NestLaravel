//! Passwords (Argon2id), authenticator codes (RFC 6238) and encryption of values that must be read back.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use hmac::{Hmac, Mac};
use sha1::Sha1;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::kit::auth::random_bytes;

// The OWASP minimum: 19 MiB and 2 passes.
fn argon() -> Argon2<'static> {
    Argon2::new(Algorithm::Argon2id, Version::V0x13, Params::new(19 * 1024, 2, 1, Some(32)).expect("parameters"))
}

pub fn hash_password(password: &str) -> anyhow::Result<String> {
    let salt = SaltString::encode_b64(&random_bytes::<16>()).map_err(|e| anyhow::anyhow!("{e}"))?;
    let hash = argon().hash_password(password.as_bytes(), &salt).map_err(|e| anyhow::anyhow!("{e}"))?;
    Ok(hash.to_string())
}

pub fn check_password(password: &str, stored: &str) -> bool {
    PasswordHash::new(stored).is_ok_and(|hash| argon().verify_password(password.as_bytes(), &hash).is_ok())
}

pub fn totp_secret() -> String {
    base32::encode(base32::Alphabet::Rfc4648 { padding: false }, &random_bytes::<20>())
}

/// SHA-1, 6 digits, 30 s: what authenticator apps expect.
pub fn totp_code(secret: &str, step: i64) -> String {
    let Some(key) = base32::decode(base32::Alphabet::Rfc4648 { padding: false }, secret) else {
        return String::new();
    };
    let mut mac = <Hmac<Sha1> as Mac>::new_from_slice(&key).expect("any key length");
    mac.update(&step.to_be_bytes());
    let sum = mac.finalize().into_bytes();
    let offset = usize::from(sum[19] & 0x0f);
    let number = u32::from_be_bytes([sum[offset], sum[offset + 1], sum[offset + 2], sum[offset + 3]]) & 0x7fff_ffff;
    format!("{:06}", number % 1_000_000)
}

/// The time step the code belongs to (one step of clock drift allowed).
pub fn totp_match(secret: &str, code: &str) -> Option<i64> {
    let now = chrono::Utc::now().timestamp() / 30;
    [now, now - 1, now + 1].into_iter().find(|&step| bool::from(totp_code(secret, step).as_bytes().ct_eq(code.as_bytes())))
}

fn cipher(app_key: &[u8]) -> anyhow::Result<Aes256Gcm> {
    anyhow::ensure!(!app_key.is_empty(), "APP_KEY is not set");
    Ok(Aes256Gcm::new(&Sha256::digest(app_key)))
}

pub fn encrypt(app_key: &[u8], value: &str) -> anyhow::Result<String> {
    let nonce = random_bytes::<12>();
    let sealed = cipher(app_key)?
        .encrypt(Nonce::from_slice(&nonce), value.as_bytes())
        .map_err(|_| anyhow::anyhow!("could not encrypt"))?;
    Ok(STANDARD_NO_PAD.encode([nonce.as_slice(), &sealed].concat()))
}

pub fn decrypt(app_key: &[u8], value: &str) -> anyhow::Result<String> {
    let data = STANDARD_NO_PAD.decode(value)?;
    anyhow::ensure!(data.len() > 12, "unreadable secret");
    let plain = cipher(app_key)?
        .decrypt(Nonce::from_slice(&data[..12]), &data[12..])
        .map_err(|_| anyhow::anyhow!("unreadable secret"))?;
    Ok(String::from_utf8(plain)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Secret "12345678901234567890", time 59 s (RFC 6238).
    #[test]
    fn totp_matches_the_rfc_vector() {
        assert_eq!(totp_code("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 1), "287082");
    }

    #[test]
    fn passwords_and_secrets_round_trip() {
        let stored = hash_password("correct horse battery").unwrap();
        assert!(check_password("correct horse battery", &stored));
        assert!(!check_password("wrong", &stored));
        assert_eq!(decrypt(b"key", &encrypt(b"key", "secret").unwrap()).unwrap(), "secret");
    }
}
