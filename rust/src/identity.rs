//! Server identity proofs: a detached server proves to a client that holds its key that it is
//! the server with its ID, on the very connection the client will use next. TypeScript twin:
//! `src/identity.ts`.
//!
//! The key is 32 bytes. Each worker gets its own, derived from the starting process's key and its
//! server's ID ([`server_key`]), so a key that leaks out of one worker (through code that server
//! runs) proves only that server. The process that starts a detached worker has its key from
//! [`ServerRegistry::with_identity_key`](crate::servers::ServerRegistry::with_identity_key), else
//! [`set_identity_key`], else its own `$SITEFILE_SERVER_KEY` (64 hex digits). It writes the key to
//! the worker's stdin (a line of 64 hex digits, then end of file) and sets only
//! `$SITEFILE_SERVER_KEY_FROM=stdin` in the worker's environment, so the key is never in the
//! worker's environment, which other processes of the user can read (`ps eww`,
//! `/proc/<pid>/environ`) even after it is unset. The worker reads it before anything else runs
//! ([`take_key`]); stdin is then at its end, so nothing the worker starts can read it. It is never
//! written to the server's record or printed.
//!
//! A request with `x-sitefile-challenge: <32 to 128 lowercase hex digits>` to a server that has a
//! key is answered by the listener itself, before IP rules, authentication or routing: `204`
//! with `x-sitefile-server: <id>` and `x-sitefile-proof: <hex HMAC-SHA256>` over
//! `sitefile-identity/2\n<id>\n<challenge>\n<server ip>:<port>\n<client ip>:<port>`, the two
//! being the connection's own ends as the server sees them ([`canonical_addr`]). Binding both
//! ends means a proof is good only for the connection it was asked on: a program that relays the
//! challenge to the real server gets a proof for its own connection (another client port, or the
//! same port on another address), which the client rejects. It is not access-logged. Without a
//! key the header is ignored and the request is served as usual.

use std::net::SocketAddr;
use std::sync::RwLock;

/// The environment variable a starting process may hold its key in (never a worker's).
pub const KEY_ENV: &str = "SITEFILE_SERVER_KEY";
/// The environment variable that tells a worker where its key is: `stdin`.
pub const KEY_FROM_ENV: &str = "SITEFILE_SERVER_KEY_FROM";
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

/// The worker's key: read from stdin when `$SITEFILE_SERVER_KEY_FROM` is `stdin`, which is
/// read to its end. Both variables are removed from the environment, and a key in
/// `$SITEFILE_SERVER_KEY` itself is never taken (it would be readable from outside). Call it
/// first thing, before any thread starts.
pub fn take_key() -> Option<[u8; 32]> {
    let from = std::env::var(KEY_FROM_ENV).ok();
    std::env::remove_var(KEY_FROM_ENV);
    std::env::remove_var(KEY_ENV);
    if from.as_deref() != Some("stdin") {
        return None;
    }
    let mut raw = String::new();
    std::io::Read::read_to_string(&mut std::io::Read::take(std::io::stdin(), 256), &mut raw)
        .ok()?;
    parse_key(&raw)
}

/// The key the worker of server `id` gets from a starting process's key `master`:
/// HMAC-SHA256(`master`, `sitefile-server-key/1\n<id>`). A client checks a proof with it.
pub fn server_key(master: &[u8; 32], id: &str) -> [u8; 32] {
    let k = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, master);
    let tag = ring::hmac::sign(&k, format!("sitefile-server-key/1\n{id}").as_bytes());
    let mut out = [0u8; 32];
    out.copy_from_slice(tag.as_ref());
    out
}

/// An address as a proof names it: the IP in its canonical text (an IPv4-mapped IPv6 address
/// as IPv4, IPv6 compressed and lowercase, no zone), a colon, the port.
pub fn canonical_addr(a: &SocketAddr) -> String {
    format!("{}:{}", a.ip().to_canonical(), a.port())
}

/// Whether `v` is a challenge: 32 to 128 lowercase hex digits, an even number of them.
pub fn is_challenge(v: &str) -> bool {
    (32..=128).contains(&v.len())
        && v.len() % 2 == 0
        && v.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The proof for `challenge` on a connection from `client` to `server`, as lowercase hex.
pub fn proof(
    key: &[u8; 32],
    server_id: &str,
    challenge: &str,
    server: &SocketAddr,
    client: &SocketAddr,
) -> String {
    let k = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key);
    let msg = format!(
        "sitefile-identity/2\n{server_id}\n{challenge}\n{}\n{}",
        canonical_addr(server),
        canonical_addr(client)
    );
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
        assert_eq!(key_hex(&server_key(&key, &s("serverId"))), s("serverKey"));
        for c in v["cases"].as_array().unwrap() {
            let a = |k: &str| -> SocketAddr { c[k].as_str().unwrap().parse().unwrap() };
            let (server, client) = (a("server"), a("client"));
            assert_eq!(canonical_addr(&server), c["serverText"].as_str().unwrap());
            assert_eq!(canonical_addr(&client), c["clientText"].as_str().unwrap());
            assert_eq!(
                proof(&key, &s("serverId"), &s("challenge"), &server, &client),
                c["proof"].as_str().unwrap(),
                "{c}"
            );
        }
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
