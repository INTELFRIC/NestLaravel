use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use ring::rand::{SecureRandom, SystemRandom};
use ring::signature::{RSA_PKCS1_2048_8192_SHA256, RSA_PKCS1_SHA256, RsaKeyPair, UnparsedPublicKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use super::{Config, Ctx, Error, Result};

/// Audience of every access token the auth service issues.
pub const AUDIENCE: &str = "nestlaravel";

#[derive(Serialize, Deserialize)]
pub struct Claims {
    pub iss: String,
    pub aud: String,
    pub sub: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub sid: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub email: String,
    #[serde(default)]
    pub roles: Vec<String>,
    #[serde(default)]
    pub iat: i64,
    pub exp: i64,
}

/// The DER inside a PEM document.
fn der(pem: &[u8]) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(pem).ok()?;
    let body: String = text.lines().filter(|l| !l.starts_with("-----")).map(str::trim).collect();
    STANDARD.decode(body).ok().filter(|b| !b.is_empty())
}

/// Splits one DER element into (tag, content, rest).
fn element(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, mut rest) = rest.split_first()?;
    let mut length = usize::from(first);
    if first & 0x80 != 0 {
        let count = usize::from(first & 0x7f);
        if count == 0 || count > 4 || rest.len() < count {
            return None;
        }
        length = rest[..count].iter().fold(0, |n, &b| (n << 8) | usize::from(b));
        rest = &rest[count..];
    }
    (rest.len() >= length).then(|| (tag, &rest[..length], &rest[length..]))
}

/// The RSAPublicKey inside a "PUBLIC KEY" PEM, which is what ring verifies with.
fn public_key(pem: &[u8]) -> Option<Vec<u8>> {
    let der = der(pem)?;
    let (_, info, _) = element(&der)?;
    let (_, _algorithm, rest) = element(info)?;
    let (tag, bits, _) = element(rest)?;
    (tag == 0x03 && bits.first() == Some(&0)).then(|| bits[1..].to_vec())
}

/// Modulus and exponent, for the published key set.
pub fn components(pem: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    let key = public_key(pem)?;
    let (_, sequence, _) = element(&key)?;
    let (_, n, rest) = element(sequence)?;
    let (_, e, _) = element(rest)?;
    let trim = |v: &[u8]| v.iter().skip_while(|&&b| b == 0).copied().collect();
    Some((trim(n), trim(e)))
}

/// An RS256 token.
pub fn sign(claims: &Claims, private_pem: &[u8]) -> anyhow::Result<String> {
    let key = der(private_pem).ok_or_else(|| anyhow::anyhow!("AUTH_PRIVATE_KEY is not set"))?;
    let key = RsaKeyPair::from_pkcs8(&key).map_err(|e| anyhow::anyhow!("AUTH_PRIVATE_KEY: {e}"))?;
    let data = format!("{}.{}", URL_SAFE_NO_PAD.encode(r#"{"alg":"RS256","typ":"JWT"}"#), URL_SAFE_NO_PAD.encode(serde_json::to_vec(claims)?));
    let mut signature = vec![0; key.public().modulus_len()];
    key.sign(&RSA_PKCS1_SHA256, &SystemRandom::new(), data.as_bytes(), &mut signature)
        .map_err(|_| anyhow::anyhow!("could not sign the token"))?;
    Ok(format!("{data}.{}", URL_SAFE_NO_PAD.encode(signature)))
}

/// RS256 only: the algorithm is never taken from the token.
pub fn verify(token: &str, public_pem: &[u8], issuer: &str) -> Option<Claims> {
    let (data, signature) = token.rsplit_once('.')?;
    let (_, payload) = data.split_once('.')?;
    let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
    UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, public_key(public_pem)?)
        .verify(data.as_bytes(), &signature)
        .ok()?;
    let claims: Claims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let valid = claims.iss == issuer && claims.aud == AUDIENCE && !claims.sub.is_empty() && claims.exp > chrono::Utc::now().timestamp();
    valid.then_some(claims)
}

/// Who is calling: a signed-in user (from the access token) or your backend (service key).
pub struct Actor {
    pub user_id: String,
    pub session_id: String,
    pub roles: Vec<String>,
    pub is_service: bool,
}

impl Actor {
    pub fn owns(&self, owner: &str) -> bool {
        self.is_service || self.roles.iter().any(|r| r == "admin") || (!self.user_id.is_empty() && self.user_id == owner)
    }
}

fn user(config: &Config, parts: &Parts) -> Option<Actor> {
    let token = parts.headers.get("authorization")?.to_str().ok()?.strip_prefix("Bearer ")?;
    let claims = verify(token, &config.public_key, &config.issuer)?;
    Some(Actor { user_id: claims.sub, session_id: claims.sid, roles: claims.roles, is_service: false })
}

fn service(config: &Config, parts: &Parts) -> Option<Actor> {
    let given = parts.headers.get("x-api-key")?.as_bytes();
    let matches = config.service_key.len() >= 32 && bool::from(config.service_key.as_bytes().ct_eq(given));
    matches.then(|| Actor { user_id: String::new(), session_id: String::new(), roles: vec![], is_service: true })
}

macro_rules! guard {
    ($(#[$doc:meta])* $name:ident, $admit:expr) => {
        $(#[$doc])*
        pub struct $name(pub Actor);

        impl FromRequestParts<Ctx> for $name {
            type Rejection = Error;

            async fn from_request_parts(parts: &mut Parts, ctx: &Ctx) -> Result<Self> {
                let admit: fn(&Config, &Parts) -> Option<Actor> = $admit;
                admit(&ctx.config, parts).map(Self).ok_or_else(Error::unauthenticated)
            }
        }
    };
}

guard!(
    /// Admits a signed-in user.
    SignedIn, user
);
guard!(
    /// Admits your backend.
    Backend, service
);
guard!(
    /// Admits either.
    SignedInOrBackend, |c, p| service(c, p).or_else(|| user(c, p))
);

/// `n` unguessable letters and digits.
pub fn random(n: usize) -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let rng = SystemRandom::new();
    let mut out = String::with_capacity(n);
    let mut buffer = [0u8; 64];
    while out.len() < n {
        rng.fill(&mut buffer).expect("system randomness");
        // 248 = 4*62: larger bytes would favour some characters.
        for &byte in buffer.iter().filter(|&&b| b < 248) {
            if out.len() < n {
                out.push(char::from(ALPHABET[usize::from(byte % 62)]));
            }
        }
    }
    out
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    SystemRandom::new().fill(&mut bytes).expect("system randomness");
    bytes
}

/// How tokens are stored.
pub fn hash(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub fn is_id(value: &str) -> bool {
    value.len() == 36 && uuid::Uuid::try_parse(value).is_ok()
}
