//! Server identity proofs: a detached server proves to a client that holds its key that it is
//! the server with its ID, on the very connection the client will use next. TypeScript twin:
//! `src/identity.ts`.
//!
//! The key is 32 bytes, given to the worker as `$SITEFILE_SERVER_KEY` (64 hex digits) by the
//! process that starts it: [`set_identity_key`], else that process's own `$SITEFILE_SERVER_KEY`.
//! The worker takes it out of its environment before anything else runs. It is never written to
//! the server's record or printed.
//!
//! A request with `x-sitefile-challenge: <32 to 128 lowercase hex digits>` to a server that has a
//! key is answered by the listener itself, before IP rules, authentication or routing: `204`
//! with `x-sitefile-server: <id>` and `x-sitefile-proof: <hex HMAC-SHA256>` over
//! `sitefile-identity/1\n<id>\n<challenge>\n<server port>\n<client port>`, the two ports being the
//! connection's own ends. Binding the ports means a proof is good only for the connection it was
//! asked on: a program that relays the challenge to the real server gets a proof for its own
//! connection, which the client rejects. It is not access-logged. Without a key the header is
//! ignored and the request is served as usual.

use std::sync::RwLock;

/// The environment variable that carries the key to a worker.
pub const KEY_ENV: &str = "SITEFILE_SERVER_KEY";
/// The request header that asks for a proof.
pub const CHALLENGE_HEADER: &str = "x-sitefile-challenge";
/// The response header that carries it.
pub const PROOF_HEADER: &str = "x-sitefile-proof";

static PROCESS_KEY: RwLock<Option<[u8; 32]>> = RwLock::new(None);

/// Give every server worker this process starts from now on this key (`None`: stop giving one
/// unless `$SITEFILE_SERVER_KEY` is set).
pub fn set_identity_key(key: Option<[u8; 32]>) {
    if let Ok(mut g) = PROCESS_KEY.write() {
        *g = key;
    }
}

/// The key workers started by this process get: [`set_identity_key`], else `$SITEFILE_SERVER_KEY`.
pub fn identity_key() -> Option<[u8; 32]> {
    if let Some(k) = PROCESS_KEY.read().ok().and_then(|g| *g) {
        return Some(k);
    }
    std::env::var(KEY_ENV).ok().and_then(|v| parse_key(&v))
}

/// 64 hex digits (either case) as a key.
pub fn parse_key(hex: &str) -> Option<[u8; 32]> {
    let hex = hex.trim();
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, b) in out.iter_mut().enumerate() {
        *b = u8::from_str_radix(hex.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/// A key as the 64 lowercase hex digits `$SITEFILE_SERVER_KEY` carries.
pub fn key_hex(key: &[u8; 32]) -> String {
    key.iter().map(|b| format!("{b:02x}")).collect()
}

/// The worker's key: `$SITEFILE_SERVER_KEY`, removed from the environment so nothing the worker
/// runs later inherits it. Call it first thing, before any thread starts.
pub fn take_key_from_env() -> Option<[u8; 32]> {
    let raw = std::env::var(KEY_ENV).ok();
    std::env::remove_var(KEY_ENV);
    raw.and_then(|v| parse_key(&v))
}

/// Whether `v` is a challenge: 32 to 128 lowercase hex digits, an even number of them.
pub fn is_challenge(v: &str) -> bool {
    (32..=128).contains(&v.len())
        && v.len() % 2 == 0
        && v.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The proof for `challenge` on a connection from `client_port` to `server_port`, as lowercase hex.
pub fn proof(
    key: &[u8; 32],
    server_id: &str,
    challenge: &str,
    server_port: u16,
    client_port: u16,
) -> String {
    let k = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key);
    let msg =
        format!("sitefile-identity/1\n{server_id}\n{challenge}\n{server_port}\n{client_port}");
    ring::hmac::sign(&k, msg.as_bytes())
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The vector both implementations check (`test/fixtures/identity-proof.json`).
    #[test]
    fn the_proof_matches_the_shared_vector() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../test/fixtures/identity-proof.json");
        let v: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let s = |k: &str| v[k].as_str().unwrap().to_string();
        let key = parse_key(&s("key")).unwrap();
        assert_eq!(key_hex(&key), s("key"));
        assert_eq!(
            proof(
                &key,
                &s("serverId"),
                &s("challenge"),
                v["serverPort"].as_u64().unwrap() as u16,
                v["clientPort"].as_u64().unwrap() as u16,
            ),
            s("proof")
        );
    }

    #[test]
    fn challenges_and_keys_are_checked() {
        assert!(is_challenge(&"ab".repeat(16)));
        assert!(is_challenge(&"0f".repeat(64)));
        assert!(!is_challenge(&"ab".repeat(15)));
        assert!(!is_challenge(&"ab".repeat(65)));
        assert!(!is_challenge(&format!("{}a", "ab".repeat(16))));
        assert!(!is_challenge(&"AB".repeat(16)));
        assert!(!is_challenge(&"zz".repeat(16)));
        assert!(parse_key(&"Ab".repeat(32)).is_some());
        assert!(parse_key(&"ab".repeat(31)).is_none());
        assert!(parse_key(&"g0".repeat(32)).is_none());
    }
}
