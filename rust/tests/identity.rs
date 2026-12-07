//! Server identity proofs of detached servers (sitefile::identity): the worker gets the key on
//! its stdin from the process that starts it (here from that process's `$SITEFILE_SERVER_KEY`),
//! never in its own environment or its record, and answers a challenge with a proof bound to the
//! connection's two ends. The same checks as test/identity.test.ts.

// Detached servers are Unix-only here (docs/RUST.md, "Windows").
#![cfg(unix)]

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::Command;

const BIN: &str = env!("CARGO_BIN_EXE_sitefile");

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        if let Ok(o) = Command::new(BIN)
            .args(["servers", "-a", "--json"])
            .env("SITEFILE_HOME", self.0.join("home"))
            .output()
        {
            let text = String::from_utf8_lossy(&o.stdout).to_string();
            for part in text.split("\"id\": \"").skip(1) {
                if let Some(id) = part.split('"').next() {
                    let _ = Command::new(BIN)
                        .args(["server", "rm", "-f", id])
                        .env("SITEFILE_HOME", self.0.join("home"))
                        .output();
                }
            }
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn a_detached_worker_proves_its_identity_with_the_key_it_was_given() {
    let dir = std::env::temp_dir().join(format!("sitefile-identity-rs-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("site")).unwrap();
    fs::write(dir.join("site/index.html"), "home").unwrap();
    let t = Tmp(sitefile::platform::canonicalize(&dir).unwrap());
    let home = t.0.join("home");
    let hex = "cd".repeat(32);
    let o = Command::new(BIN)
        .args(["serve", "-d", "--name", "k"])
        .arg(t.0.join("site"))
        .env("SITEFILE_HOME", &home)
        .env(sitefile::identity::KEY_ENV, &hex)
        .output()
        .unwrap();
    assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
    let listed = Command::new(BIN)
        .args(["servers", "-a", "--json"])
        .env("SITEFILE_HOME", &home)
        .output()
        .unwrap();
    let listed = String::from_utf8_lossy(&listed.stdout).to_string();
    assert!(!listed.contains(&hex), "the key is not listed");
    let v: serde_json::Value = serde_json::from_str(&listed).unwrap();
    let id = v[0]["id"].as_str().unwrap().to_string();
    let url = v[0]["url"].as_str().unwrap();
    let port: u16 = url
        .trim_end_matches('/')
        .rsplit(':')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    let record = fs::read_to_string(home.join("servers").join(format!("{id}.json"))).unwrap();
    assert!(!record.contains(&hex), "the key is not in the record");
    // Nor in the worker's environment, which other processes of the user can read.
    let pid = serde_json::from_str::<serde_json::Value>(&record).unwrap()["pid"]
        .as_u64()
        .expect("the worker's pid");
    let environ = fs::read(format!("/proc/{pid}/environ"))
        .map(|b| String::from_utf8_lossy(&b).to_string())
        .unwrap_or_else(|_| {
            let o = Command::new("ps")
                .args(["eww", "-o", "command=", "-p", &pid.to_string()])
                .output()
                .unwrap();
            String::from_utf8_lossy(&o.stdout).to_string()
        });
    assert!(environ.contains("SITEFILE_HOME="), "{environ}");
    assert!(
        !environ.contains(&hex),
        "the key is in the worker's environment"
    );
    let challenge = "1b".repeat(20);
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let (server_addr, client_addr) = (c.peer_addr().unwrap(), c.local_addr().unwrap());
    c.write_all(
        format!(
            "HEAD / HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nx-sitefile-challenge: {challenge}\r\n\r\nGET / HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\n\r\n"
        )
        .as_bytes(),
    )
    .unwrap();
    let mut buf = String::new();
    c.read_to_string(&mut buf).unwrap();
    let key = sitefile::identity::parse_key(&hex).unwrap();
    let want = sitefile::identity::proof(
        &sitefile::identity::server_key(&key, &id),
        &id,
        &challenge,
        &server_addr,
        &client_addr,
    );
    // The starting process's key itself proves nothing: each worker has its own.
    assert!(!buf.contains(&sitefile::identity::proof(
        &key,
        &id,
        &challenge,
        &server_addr,
        &client_addr
    )));
    assert!(buf.starts_with("HTTP/1.1 204 No Content\r\n"), "{buf}");
    assert!(
        buf.contains(&format!("x-sitefile-proof: {want}\r\n")),
        "{buf}"
    );
    assert!(
        buf.contains(&format!("x-sitefile-server: {id}\r\n")),
        "{buf}"
    );
    assert!(buf.ends_with("home"), "{buf}");
}
