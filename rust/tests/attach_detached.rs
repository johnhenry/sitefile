//! Attachments of detached servers (johnhenry/sitefile#374, part 3): the same checks as
//! test/attach-detached.test.ts, against the Rust binary.

// Detached servers are Unix-only here (docs/RUST.md, "Windows"); the helpers go unused on Windows.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_sitefile");

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

struct Tmp(PathBuf);
impl Tmp {
    fn new() -> Tmp {
        static N: AtomicU32 = AtomicU32::new(0);
        let p = std::env::temp_dir().join(format!(
            "sitefile-attach-d-rs-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(p.join("site")).unwrap();
        fs::write(p.join("site/index.html"), "<h1>home</h1>").unwrap();
        Tmp(sitefile::platform::canonicalize(&p).unwrap())
    }
    fn home(&self) -> PathBuf {
        self.0.join("home")
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        // Stop the servers this test started before its files go.
        if let Ok(o) = Command::new(BIN)
            .args(["servers", "-a", "--json"])
            .env("SITEFILE_HOME", self.home())
            .output()
        {
            let text = String::from_utf8_lossy(&o.stdout).to_string();
            for part in text.split("\"id\": \"").skip(1) {
                if let Some(id) = part.split('"').next() {
                    let _ = Command::new(BIN)
                        .args(["server", "rm", "-f", id])
                        .env("SITEFILE_HOME", self.home())
                        .output();
                }
            }
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct Out {
    code: i32,
    stdout: String,
    stderr: String,
}

fn run_in(t: &Tmp, args: &[&str], cwd: &Path) -> Out {
    let o = Command::new(BIN)
        .args(args)
        .current_dir(cwd)
        .env("SITEFILE_HOME", t.home())
        .output()
        .unwrap();
    Out {
        code: o.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&o.stdout).into(),
        stderr: String::from_utf8_lossy(&o.stderr).into(),
    }
}

/// Every server of the store, as `servers -a --json` lists it.
fn listed(t: &Tmp) -> Vec<serde_json::Value> {
    let r = run_in(t, &["servers", "-a", "--json"], t.path());
    serde_json::from_str(&r.stdout).unwrap()
}

fn port(s: &serde_json::Value) -> u16 {
    s["port"].as_u64().unwrap() as u16
}

/// GET / with an optional `x-key`; the status.
fn status(port: u16, key: Option<&str>) -> u16 {
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let key = key.map(|k| format!("x-key: {k}\r\n")).unwrap_or_default();
    write!(
        c,
        "GET / HTTP/1.1\r\nhost: 127.0.0.1\r\n{key}connection: close\r\n\r\n"
    )
    .unwrap();
    let mut buf = String::new();
    c.read_to_string(&mut buf).unwrap();
    buf.split(' ').nth(1).unwrap().parse().unwrap()
}

#[cfg(unix)]
#[test]
fn serve_d_attach_keeps_the_config_in_the_record_only_and_restart_keeps_it() {
    use std::os::unix::fs::PermissionsExt;
    let t = Tmp::new();
    let gate = repo_root().join("examples/attachments/gate.wasm");
    let spec = format!("{},timeout=20000:header=X-Key;keys=k1,k2", gate.display());
    let site = t.path().join("site");
    let r = run_in(
        &t,
        &[
            "serve",
            "-d",
            "--name",
            "g",
            "--attach",
            &spec,
            site.to_str().unwrap(),
        ],
        t.path(),
    );
    assert_eq!(r.code, 0, "{}", r.stderr);
    let s = listed(&t).remove(0);
    assert_eq!(
        s["attach"],
        serde_json::json!([{"module": gate.display().to_string(), "timeout": 20000}])
    );
    assert_eq!(status(port(&s), None), 403);
    assert_eq!(status(port(&s), Some("k2")), 200);
    let record = t
        .home()
        .join("servers")
        .join(format!("{}.json", s["id"].as_str().unwrap()));
    let rec: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&record).unwrap()).unwrap();
    assert_eq!(
        rec["attach"],
        serde_json::json!([{"module": gate.display().to_string(), "config": "header=X-Key;keys=k1,k2", "timeout": 20000}])
    );
    assert_eq!(
        fs::metadata(&record).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let logs = run_in(&t, &["server", "logs", "g"], t.path());
    assert!(
        logs.stdout
            .contains("warning: attachment 'gate' has no digest"),
        "{}",
        logs.stdout
    );
    assert_eq!(run_in(&t, &["server", "restart", "g"], t.path()).code, 0);
    let s = listed(&t).remove(0);
    assert_eq!(status(port(&s), None), 403);
    assert_eq!(status(port(&s), Some("k1")), 200);
}

#[cfg(unix)]
#[test]
fn serve_d_attach_a_refused_module_is_the_error_and_no_server_is_left() {
    let t = Tmp::new();
    let missing = t.path().join("missing.wasm");
    let site = t.path().join("site");
    let r = run_in(
        &t,
        &[
            "serve",
            "-d",
            "--attach",
            missing.to_str().unwrap(),
            site.to_str().unwrap(),
        ],
        t.path(),
    );
    assert_eq!(r.code, 1);
    assert_eq!(
        r.stderr,
        format!(
            "error[E_SERVER]: error[E_NOT_FOUND]: attachment 'missing': '{}' does not exist\n",
            missing.display()
        )
    );
    assert!(listed(&t).is_empty());
    let m = run_in(
        &t,
        &[
            "serve",
            "-d",
            "--attach-memory",
            "8",
            site.to_str().unwrap(),
        ],
        t.path(),
    );
    assert_eq!(
        (m.code, m.stderr.lines().next()),
        (2, Some("error: --attach-memory needs --attach"))
    );
}

#[cfg(unix)]
#[test]
fn up_attach_paths_are_relative_to_the_file_and_a_change_replaces_the_server() {
    let t = Tmp::new();
    fs::copy(
        repo_root().join("examples/attachments/gate.wasm"),
        t.path().join("gate.wasm"),
    )
    .unwrap();
    let yaml = |keys: &str| {
        format!("servers:\n  web:\n    source: ./site\n    attach:\n      - file: ./gate.wasm\n        config: \"header=x-key;keys={keys}\"\n")
    };
    fs::write(t.path().join("sitefile.servers.yaml"), yaml("a1")).unwrap();
    let r = run_in(&t, &["up"], t.path());
    assert_eq!(r.code, 0, "{}", r.stderr);
    let s = listed(&t).remove(0);
    assert_eq!(
        s["attach"],
        serde_json::json!([{"module": t.path().join("gate.wasm").display().to_string()}])
    );
    assert_eq!(status(port(&s), None), 403);
    assert_eq!(status(port(&s), Some("a1")), 200);
    let r = run_in(&t, &["up"], t.path());
    assert!(r.stdout.starts_with("web ("), "{}", r.stdout);
    assert!(r.stdout.contains(") is up to date at "), "{}", r.stdout);
    fs::write(t.path().join("sitefile.servers.yaml"), yaml("b2")).unwrap();
    let r = run_in(&t, &["up"], t.path());
    assert!(r.stdout.starts_with("Recreated web "), "{}", r.stdout);
    let s = listed(&t).remove(0);
    assert_eq!(status(port(&s), Some("a1")), 403);
    assert_eq!(status(port(&s), Some("b2")), 200);
    let r = run_in(&t, &["up", "--export", "compose"], t.path());
    assert_eq!(
        (r.code, r.stderr.lines().next()),
        (
            2,
            Some("error: --export compose: server 'web' has attachments, which a Compose file cannot carry")
        )
    );
    assert_eq!(run_in(&t, &["down"], t.path()).code, 0);
}
