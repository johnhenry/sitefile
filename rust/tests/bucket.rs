//! Buckets (issue #340): the same checks as test/bucket.test.ts, against the Rust binary.

// The tests that start detached servers are Unix-only (docs/RUST.md, "Windows"); their helpers go unused on Windows.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use sitefile::bucket::{
    check_bucket_name, check_bucket_path, follow_bucket, parse_bucket_source, read_regular,
    BucketReadCache, Buckets, BEFORE_READ, FILE_READS,
};
use sitefile::error::ErrorCode;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_sitefile");

struct Tmp(PathBuf);
impl Tmp {
    fn new() -> Tmp {
        static N: AtomicU32 = AtomicU32::new(0);
        let p = std::env::temp_dir().join(format!(
            "sitefile-bucket-rs-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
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
        let out = Command::new(BIN)
            .args(["servers", "-a", "--json"])
            .env("SITEFILE_HOME", self.home())
            .output();
        if let Ok(o) = out {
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

fn run_in(t: &Tmp, args: &[&str], stdin: Option<&[u8]>, cwd: &Path) -> Out {
    let mut child = Command::new(BIN)
        .args(args)
        .current_dir(cwd)
        .env("SITEFILE_HOME", t.home())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut si = child.stdin.take().unwrap();
    let data = stdin.unwrap_or(b"").to_vec();
    let writer = std::thread::spawn(move || {
        let _ = si.write_all(&data);
    });
    let o = child.wait_with_output().unwrap();
    let _ = writer.join();
    Out {
        code: o.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&o.stdout).into(),
        stderr: String::from_utf8_lossy(&o.stderr).into(),
    }
}

fn run(t: &Tmp, args: &[&str]) -> Out {
    run_in(t, args, None, t.path())
}

fn run_stdin(t: &Tmp, args: &[&str], stdin: &str) -> Out {
    run_in(t, args, Some(stdin.as_bytes()), t.path())
}

fn put(t: &Tmp, reference: &str, text: &str) {
    let r = run_stdin(t, &["bucket", "put", reference], text);
    assert_eq!(r.code, 0, "{}", r.stderr);
}

/// The bucket's files on disk, sorted `(path, content)`, read without the bucket code.
fn on_disk(t: &Tmp, name: &str) -> Vec<(String, String)> {
    fn walk(dir: &Path, rel: &str, out: &mut Vec<(String, String)>) {
        let mut names: Vec<_> = fs::read_dir(dir).unwrap().flatten().collect();
        names.sort_by_key(|e| e.file_name());
        for e in names {
            let n = e.file_name().to_string_lossy().into_owned();
            if e.file_type().unwrap().is_dir() {
                walk(&e.path(), &format!("{rel}/{n}"), out);
            } else {
                out.push((format!("{rel}/{n}"), fs::read_to_string(e.path()).unwrap()));
            }
        }
    }
    let mut out = Vec::new();
    walk(&t.home().join("buckets").join(name), "", &mut out);
    out
}

fn files(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect()
}

fn exists(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok()
}

fn visible_buckets(t: &Tmp) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(t.home().join("buckets"))
        .map(|rd| {
            rd.flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .filter(|n| !n.starts_with('.'))
                .collect()
        })
        .unwrap_or_default();
    v.sort();
    v
}

/// GET `path` as a page navigation; returns (status, headers lowercased, body).
fn get(port: u16, path: &str) -> (u16, String, String) {
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    write!(
        c,
        "GET {path} HTTP/1.1\r\nhost: 127.0.0.1\r\nsec-fetch-mode: navigate\r\nsec-fetch-dest: document\r\nconnection: close\r\n\r\n"
    )
    .unwrap();
    let mut buf = String::new();
    c.read_to_string(&mut buf).unwrap();
    let (head, body) = buf.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, head.to_ascii_lowercase(), body.to_string())
}

fn port_of(stdout: &str) -> u16 {
    let url = stdout.split("at http://").nth(1).expect(stdout);
    url.split('/')
        .next()
        .unwrap()
        .rsplit(':')
        .next()
        .unwrap()
        .parse()
        .unwrap()
}

fn until(port: u16, path: &str, want: impl Fn(u16, &str) -> bool) {
    let start = Instant::now();
    loop {
        let (s, _, b) = get(port, path);
        if want(s, &b) {
            return;
        }
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "{path} never changed"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

// ---------------------------------------------------------------- names and paths

#[test]
fn bucket_names_are_a_small_lowercase_grammar() {
    for ok in [
        "a",
        "site",
        "my-site",
        "docs.v2",
        "a_b",
        "0",
        &"x".repeat(63),
    ] {
        assert_eq!(check_bucket_name(ok).unwrap(), ok);
    }
    let long = "x".repeat(64);
    for bad in [
        "", "Site", "a b", ".hidden", "a..b", "-a", "a-", "a/b", "../x", "..", ".", "a\\b", "a\0b",
        &long, "con", "nul", "com1", "lpt9.txt", "aux.x", "é",
    ] {
        let e = check_bucket_name(bad).unwrap_err();
        assert_eq!(e.code, ErrorCode::E_USAGE, "{bad:?}");
    }
    assert_eq!(
        parse_bucket_source("bucket:docs/en/v1/").unwrap(),
        Some(("docs".to_string(), Some("en/v1".to_string())))
    );
    assert_eq!(
        parse_bucket_source("bucket:docs").unwrap(),
        Some(("docs".to_string(), None))
    );
    assert_eq!(parse_bucket_source("docs").unwrap(), None);
    assert!(parse_bucket_source("bucket:../x").is_err());
}

#[test]
fn bucket_paths_refuse_traversal_absolute_nul_backslash_and_non_portable_names() {
    assert_eq!(check_bucket_path("a/b/c.txt").unwrap(), ["a", "b", "c.txt"]);
    assert_eq!(check_bucket_path("dir/").unwrap(), ["dir"]);
    assert!(check_bucket_path("").unwrap().is_empty());
    assert_eq!(
        check_bucket_path(".well-known/security.txt").unwrap(),
        [".well-known", "security.txt"]
    );
    let deep = vec!["abc"; 300].join("/");
    let long = "x".repeat(256);
    let bad: Vec<(&str, ErrorCode)> = vec![
        ("..", ErrorCode::E_PATH_ESCAPE),
        ("a/../b", ErrorCode::E_PATH_ESCAPE),
        ("a/..", ErrorCode::E_PATH_ESCAPE),
        ("/etc/passwd", ErrorCode::E_PATH_ESCAPE),
        ("a\\b", ErrorCode::E_PATH),
        ("..\\x", ErrorCode::E_PATH),
        ("a\0b", ErrorCode::E_PATH),
        ("a//b", ErrorCode::E_PATH),
        ("a/./b", ErrorCode::E_PATH),
        ("./a", ErrorCode::E_PATH),
        ("CON", ErrorCode::E_PATH_PORTABLE),
        ("a/nul.txt", ErrorCode::E_PATH_PORTABLE),
        ("a.", ErrorCode::E_PATH_PORTABLE),
        ("a/b ", ErrorCode::E_PATH_PORTABLE),
        ("C:/x", ErrorCode::E_PATH_PORTABLE),
        ("a/b?c", ErrorCode::E_PATH_PORTABLE),
        (&long, ErrorCode::E_PATH),
        (&deep, ErrorCode::E_PATH),
    ];
    for (p, code) in bad {
        let e = check_bucket_path(p).unwrap_err();
        assert_eq!(e.code, code, "{p:?}");
    }
}

#[test]
fn a_bucket_name_can_never_escape_the_buckets_directory() {
    let t = Tmp::new();
    for name in [
        "../evil",
        "..",
        "a/../../evil",
        "/tmp/evil",
        "..\\evil",
        "bucket:x",
    ] {
        let r = run(&t, &["bucket", "create", name]);
        assert_eq!(r.code, 2, "{name}: {}", r.stderr);
        assert!(
            r.stderr.starts_with("error: invalid bucket name"),
            "{name}: {}",
            r.stderr
        );
    }
    assert_eq!(run(&t, &["bucket", "create", "ok"]).code, 0);
    for reference in [
        "ok/../../evil",
        "ok/../../../evil",
        "../evil/x",
        "ok//evil",
        "ok/..",
    ] {
        let r = run_stdin(&t, &["bucket", "put", reference], "x");
        assert_eq!(
            r.code,
            if reference.starts_with("../") { 2 } else { 1 },
            "{reference}: {}",
            r.stderr
        );
    }
    assert!(!exists(&t.path().join("evil")));
    assert_eq!(visible_buckets(&t), ["ok"]);
    assert!(on_disk(&t, "ok").is_empty());
    assert_eq!(
        run(&t, &["bucket", "get", "ok/../../../etc/passwd"]).code,
        1
    );
    assert_eq!(run(&t, &["bucket", "rm", "-r", "ok/../.."]).code, 1);
    assert_eq!(visible_buckets(&t), ["ok"]);
}

// ---------------------------------------------------------------- the commands

#[test]
fn create_put_get_ls_and_rm() {
    let t = Tmp::new();
    let r = run(&t, &["bucket", "create", "site"]);
    assert_eq!((r.code, r.stdout.as_str()), (0, "Created bucket site\n"));
    let r = run(&t, &["bucket", "create", "site"]);
    assert_eq!(
        (r.code, r.stderr.as_str()),
        (1, "error[E_CONFLICT]: bucket 'site' already exists\n")
    );
    assert_eq!(
        run_stdin(&t, &["bucket", "put", "site/index.html"], "<h1>hi</h1>").stdout,
        "Put site/index.html (11 bytes)\n"
    );
    assert_eq!(
        run_stdin(&t, &["bucket", "put", "site/index.html"], "<h1>hi</h1>").stdout,
        "Unchanged site/index.html (11 bytes)\n"
    );
    assert_eq!(
        run_stdin(&t, &["bucket", "put", "site/index.html"], "<h1>two</h1>").stdout,
        "Replaced site/index.html (12 bytes)\n"
    );
    put(&t, "site/docs/en/a.txt", "a");
    put(&t, "site/docs/b.txt", "bb");
    assert_eq!(
        on_disk(&t, "site"),
        files(&[
            ("/docs/b.txt", "bb"),
            ("/docs/en/a.txt", "a"),
            ("/index.html", "<h1>two</h1>")
        ])
    );

    let r = run(&t, &["bucket", "get", "site/docs/en/a.txt"]);
    assert_eq!((r.code, r.stdout.as_str()), (0, "a"));
    let out = t.path().join("got.txt");
    assert_eq!(
        run(
            &t,
            &[
                "bucket",
                "get",
                "site/docs/b.txt",
                "-o",
                out.to_str().unwrap()
            ]
        )
        .code,
        0
    );
    assert_eq!(fs::read_to_string(&out).unwrap(), "bb");
    assert_eq!(
        run(
            &t,
            &[
                "bucket",
                "get",
                "site/docs/b.txt",
                "-o",
                out.to_str().unwrap()
            ]
        )
        .code,
        1,
        "an existing -o file needs --force"
    );
    assert_eq!(
        run(
            &t,
            &[
                "bucket",
                "get",
                "site/docs/b.txt",
                "-o",
                out.to_str().unwrap(),
                "--force"
            ]
        )
        .code,
        0
    );
    let r = run(&t, &["bucket", "get", "site/docs"]);
    assert!(
        r.stderr.starts_with(
            "error[E_UNSUPPORTED_FILE]: 'bucket:site/docs' is a directory, not a file\n"
        ),
        "{}",
        r.stderr
    );
    let r = run(&t, &["bucket", "get", "site/nope.txt"]);
    assert_eq!(
        r.stderr,
        "error[E_NOT_FOUND]: no such file in bucket 'site': /nope.txt\n"
    );

    let r = run(&t, &["bucket", "ls", "site"]);
    assert_eq!(
        r.stdout,
        "644         2  /docs/b.txt\n644         1  /docs/en/a.txt\n644        12  /index.html\n"
    );
    let r = run(&t, &["bucket", "ls", "site/docs", "-q"]);
    assert_eq!(r.stdout, "/docs/b.txt\n/docs/en/a.txt\n");
    let r = run(&t, &["bucket", "ls", "site/docs/b.txt", "--json"]);
    assert_eq!(
        r.stdout,
        "[\n  {\n    \"path\": \"/docs/b.txt\",\n    \"mode\": \"644\",\n    \"size\": 2\n  }\n]\n"
    );
    assert_eq!(run(&t, &["bucket", "ls", "site/missing"]).code, 1);
    let r = run(&t, &["bucket", "ls"]);
    assert!(
        r.stdout
            .starts_with("NAME  FILES  SIZE  CREATED\nsite  3      15B   "),
        "{}",
        r.stdout
    );

    let r = run(&t, &["bucket", "rm", "site/docs"]);
    assert_eq!(r.code, 2);
    assert!(r.stderr.contains("is a directory; use -r"), "{}", r.stderr);
    assert_eq!(
        run(&t, &["bucket", "rm", "site/docs/b.txt"]).stdout,
        "Removed site/docs/b.txt\n"
    );
    assert_eq!(run(&t, &["bucket", "rm", "-r", "site/docs"]).code, 0);
    assert_eq!(
        on_disk(&t, "site"),
        files(&[("/index.html", "<h1>two</h1>")])
    );
    assert_eq!(run(&t, &["bucket", "rm", "site/index.html"]).code, 0);
    assert_eq!(
        run(&t, &["bucket", "rm", "site"]).stdout,
        "Removed bucket site (0 files)\n"
    );
    assert_eq!(
        run(&t, &["bucket", "get", "site/index.html"]).stderr,
        "error[E_NOT_FOUND]: no such bucket: site\n"
    );
}

#[cfg(unix)]
#[test]
fn an_executable_file_keeps_its_executable_bit() {
    use std::os::unix::fs::PermissionsExt;
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    let src = t.path().join("run.sh");
    fs::write(&src, "#!/bin/sh\n").unwrap();
    fs::set_permissions(&src, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(
        run(
            &t,
            &["bucket", "put", "b/bin/run.sh", src.to_str().unwrap()]
        )
        .code,
        0
    );
    let m = fs::metadata(t.home().join("buckets/b/bin/run.sh")).unwrap();
    assert_eq!(m.permissions().mode() & 0o777, 0o755);
    assert!(run(&t, &["bucket", "ls", "b"]).stdout.starts_with("755 "));
}

#[test]
fn case_collisions_and_file_directory_conflicts_change_nothing() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/Readme.md", "one");
    put(&t, "b/Docs/a.txt", "a");
    let r = run_stdin(&t, &["bucket", "put", "b/README.md"], "two");
    assert_eq!(r.stderr, "error[E_PATH_COLLISION]: '/README.md' differs only in case from '/Readme.md'; case-insensitive file systems cannot hold both\n");
    let r = run_stdin(&t, &["bucket", "put", "b/docs/b.txt"], "b");
    assert_eq!(r.stderr, "error[E_PATH_COLLISION]: '/docs' differs only in case from '/Docs'; case-insensitive file systems cannot hold both\n");
    let r = run_stdin(&t, &["bucket", "put", "b/Readme.md/x"], "x");
    assert_eq!(
        r.stderr,
        "error[E_CONFLICT]: cannot write '/Readme.md/x': '/Readme.md' is a file\n"
    );
    let r = run_stdin(&t, &["bucket", "put", "b/Docs"], "x");
    assert_eq!(
        r.stderr,
        "error[E_CONFLICT]: cannot write '/Docs': it is a directory\n"
    );
    assert_eq!(
        on_disk(&t, "b"),
        files(&[("/Docs/a.txt", "a"), ("/Readme.md", "one")])
    );
}

#[test]
fn put_is_limited_and_leaves_no_file_and_no_temp_file() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/keep.txt", "keep");
    let r = run_stdin(
        &t,
        &["bucket", "put", "b/big.bin", "--max-bytes", "10"],
        &"x".repeat(11),
    );
    assert_eq!(r.stderr, "error[E_TOO_LARGE]: the input is larger than the limit of 10 bytes (--max-bytes raises it)\n");
    assert_eq!(
        run_stdin(
            &t,
            &["bucket", "put", "b/keep.txt", "--max-bytes", "3"],
            "abcd"
        )
        .code,
        1
    );
    assert_eq!(
        run_stdin(
            &t,
            &["bucket", "put", "b/ok.bin", "--max-bytes", "10"],
            &"x".repeat(10)
        )
        .code,
        0
    );
    let file = t.path().join("f.bin");
    fs::write(&file, "y".repeat(20)).unwrap();
    let r = run(
        &t,
        &[
            "bucket",
            "put",
            "b/f.bin",
            file.to_str().unwrap(),
            "--max-bytes",
            "19",
        ],
    );
    assert!(
        r.stderr.starts_with("error[E_TOO_LARGE]: '")
            && r.stderr
                .contains("f.bin' is larger than the limit of 19 bytes"),
        "{}",
        r.stderr
    );
    assert_eq!(
        on_disk(&t, "b"),
        files(&[("/keep.txt", "keep"), ("/ok.bin", &"x".repeat(10))])
    );
    assert_eq!(
        fs::read_dir(t.home().join("buckets/.tmp")).unwrap().count(),
        0
    );
    for bad in ["0", "-1", "abc", "1.5"] {
        let r = run_stdin(&t, &["bucket", "put", "b/z", "--max-bytes", bad], "x");
        assert_eq!(r.code, 2, "{bad}: {}", r.stderr);
    }
    let dir = t.path().join("d");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("a"), "aaaaaa").unwrap();
    fs::write(dir.join("b"), "bbbbbb").unwrap();
    let r = run(
        &t,
        &[
            "bucket",
            "put",
            "b/d",
            dir.to_str().unwrap(),
            "--max-bytes",
            "11",
        ],
    );
    assert_eq!(r.code, 1);
    assert_eq!(run(&t, &["bucket", "ls", "b/d"]).code, 1);
}

#[test]
fn putting_a_directory_counts_unchanged_files_needs_overwrite_and_batches() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    let dir = t.path().join("src");
    fs::create_dir_all(dir.join("sub")).unwrap();
    fs::write(dir.join("index.html"), "v1").unwrap();
    fs::write(dir.join("sub/a.css"), "a{}").unwrap();
    let d = dir.to_str().unwrap();
    assert_eq!(
        run(&t, &["bucket", "put", "b/pub", d]).stdout,
        "Put 2 files into b/pub (0 unchanged)\n"
    );
    assert_eq!(
        run(&t, &["bucket", "put", "b/pub", d]).stdout,
        "Put 0 files into b/pub (2 unchanged)\n"
    );
    fs::write(dir.join("index.html"), "v2").unwrap();
    let r = run(&t, &["bucket", "put", "b/pub", d]);
    assert_eq!(r.stderr, "error[E_CONFLICT]: '/pub/index.html' in bucket 'b' already holds different content; use --overwrite to replace it\n");
    assert_eq!(
        on_disk(&t, "b"),
        files(&[("/pub/index.html", "v1"), ("/pub/sub/a.css", "a{}")])
    );
    let r = run(&t, &["bucket", "put", "b/pub", d, "--overwrite", "--batch"]);
    assert_eq!(r.stdout, "Put 1 file into b/pub (1 unchanged)\n");
    assert_eq!(
        on_disk(&t, "b"),
        files(&[("/pub/index.html", "v2"), ("/pub/sub/a.css", "a{}")])
    );
    assert_eq!(
        fs::read_dir(t.home().join("buckets/.staging"))
            .unwrap()
            .count(),
        0
    );
    assert_eq!(run(&t, &["bucket", "put", "b", d]).code, 0);
    assert_eq!(
        run_stdin(&t, &["bucket", "put", "b/x", "--batch"], "x").code,
        2
    );
}

// ---------------------------------------------------------------- links planted in a bucket

#[cfg(unix)]
fn expect_escape(r: &Out, what: &str) {
    assert_eq!(r.code, 1, "{what}: {}", r.stderr);
    assert!(
        r.stderr.starts_with("error[E_PATH_ESCAPE]: ")
            && (r
                .stderr
                .contains("is a symbolic link; a bucket never follows symbolic links\n")
                || (r.stderr.contains("has a link at /")
                    && r.stderr.contains("remove it with \"sitefile bucket rm b/"))),
        "{what}: {}",
        r.stderr
    );
    assert!(
        !r.stdout.contains("SECRET") && !r.stderr.contains("SECRET"),
        "{what}"
    );
}

#[cfg(unix)]
#[test]
fn a_planted_symbolic_link_is_never_followed() {
    use std::os::unix::fs::symlink;
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/index.html", "fine");
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "SECRET").unwrap();
    let bdir = t.home().join("buckets/b");
    symlink(&outside, bdir.join("linkdir")).unwrap();
    symlink(outside.join("secret.txt"), bdir.join("linkfile")).unwrap();
    expect_escape(
        &run(&t, &["bucket", "get", "b/linkfile"]),
        "get a linked file",
    );
    expect_escape(
        &run(&t, &["bucket", "get", "b/linkdir/secret.txt"]),
        "get through a linked directory",
    );
    expect_escape(&run(&t, &["bucket", "ls", "b"]), "ls");
    expect_escape(
        &run(&t, &["bucket", "ls", "b/linkdir"]),
        "ls a linked directory",
    );
    expect_escape(
        &run(&t, &["bucket", "snapshot", "b", "-t", "b:1"]),
        "snapshot",
    );
    expect_escape(&run(&t, &["serve", "-d", "bucket:b"]), "serve");
    expect_escape(
        &run(&t, &["serve", "-d", "bucket:b/linkdir"]),
        "serve a linked prefix",
    );
    expect_escape(
        &run_stdin(&t, &["bucket", "put", "b/linkdir/new.txt"], "PWNED"),
        "put through a linked directory",
    );
    expect_escape(
        &run_stdin(&t, &["bucket", "put", "b/linkfile"], "PWNED"),
        "put over a link",
    );
    expect_escape(
        &run(&t, &["bucket", "rm", "b/linkdir/secret.txt"]),
        "rm through a linked directory",
    );
    let dir = t.path().join("src");
    fs::create_dir_all(dir.join("linkdir")).unwrap();
    fs::write(dir.join("linkdir/x.txt"), "x").unwrap();
    expect_escape(
        &run(
            &t,
            &["bucket", "put", "b", dir.to_str().unwrap(), "--overwrite"],
        ),
        "put a directory over a linked directory",
    );
    let names: Vec<_> = fs::read_dir(&outside)
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert_eq!(names, ["secret.txt"]);
    assert_eq!(
        fs::read_to_string(outside.join("secret.txt")).unwrap(),
        "SECRET"
    );
    // The link itself can be removed (never what it points at), after which the bucket works again.
    assert_eq!(run(&t, &["bucket", "rm", "b/linkdir"]).code, 0);
    assert_eq!(run(&t, &["bucket", "rm", "b/linkfile"]).code, 0);
    assert_eq!(
        fs::read_to_string(outside.join("secret.txt")).unwrap(),
        "SECRET"
    );
    assert_eq!(run(&t, &["bucket", "snapshot", "b", "-t", "x:1"]).code, 0);
    // A bucket directory that is itself a link is refused.
    run(&t, &["bucket", "create", "c"]);
    fs::remove_dir_all(t.home().join("buckets/c")).unwrap();
    symlink(&outside, t.home().join("buckets/c")).unwrap();
    expect_escape(
        &run(&t, &["bucket", "get", "c/secret.txt"]),
        "get from a linked bucket",
    );
    expect_escape(
        &run_stdin(&t, &["bucket", "put", "c/new.txt"], "PWNED"),
        "put into a linked bucket",
    );
    let names: Vec<_> = fs::read_dir(&outside)
        .unwrap()
        .flatten()
        .map(|e| e.file_name())
        .collect();
    assert_eq!(names, ["secret.txt"]);
}

#[cfg(unix)]
#[test]
fn restore_into_a_bucket_with_a_planted_link_writes_nothing_outside() {
    use std::os::unix::fs::symlink;
    let t = Tmp::new();
    run(&t, &["bucket", "create", "src"]);
    put(&t, "src/sub/a.txt", "a");
    assert_eq!(
        run(&t, &["bucket", "snapshot", "src", "-t", "img:1"]).code,
        0
    );
    run(&t, &["bucket", "create", "dst"]);
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    symlink(&outside, t.home().join("buckets/dst/sub")).unwrap();
    for extra in [
        vec![],
        vec!["--batch"],
        vec!["--overwrite"],
        vec!["--delete", "--batch"],
    ] {
        let mut args = vec!["bucket", "restore", "img:1", "dst"];
        args.extend(extra.iter());
        let r = run(&t, &args);
        assert_eq!(r.code, 1, "{extra:?}: {}", r.stderr);
        assert!(r.stderr.contains("E_PATH_ESCAPE"), "{}", r.stderr);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
    }
}

#[cfg(unix)]
#[test]
fn a_planted_hard_link_is_not_read_and_replacing_it_leaves_the_other_name_alone() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/index.html", "fine");
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    let secret = outside.join("secret.txt");
    fs::write(&secret, "SECRET").unwrap();
    fs::hard_link(&secret, t.home().join("buckets/b/hard.txt")).unwrap();
    let expect = |r: Out, what: &str| {
        assert_eq!(r.code, 1, "{what}: {}", r.stderr);
        assert!(
            r.stderr.starts_with("error[E_HARDLINK]: ")
                && (r
                    .stderr
                    .contains("has 2 hard links and may alias a file outside the bucket")
                    || r.stderr.contains(
                        "has a link at /hard.txt: remove it with \"sitefile bucket rm b/hard.txt\""
                    )),
            "{what}: {}",
            r.stderr
        );
        assert!(!r.stdout.contains("SECRET"), "{what}");
    };
    expect(run(&t, &["bucket", "get", "b/hard.txt"]), "get");
    expect(run(&t, &["bucket", "ls", "b"]), "ls");
    expect(
        run(&t, &["bucket", "snapshot", "b", "-t", "b:1"]),
        "snapshot",
    );
    expect(run(&t, &["serve", "-d", "bucket:b"]), "serve");
    assert_eq!(
        run_stdin(&t, &["bucket", "put", "b/hard.txt"], "mine").code,
        0
    );
    assert_eq!(fs::read_to_string(&secret).unwrap(), "SECRET");
    assert_eq!(
        fs::read_to_string(t.home().join("buckets/b/hard.txt")).unwrap(),
        "mine"
    );
    assert_eq!(run(&t, &["bucket", "get", "b/hard.txt"]).stdout, "mine");
}

// ---------------------------------------------------------------- snapshot and restore

#[test]
fn snapshot_is_the_image_build_makes_from_a_recipe_that_copies_the_same_files() {
    let t = Tmp::new();
    let ctx = t.path().join("ctx/site"); // the image title is the context directory's name
    fs::create_dir_all(ctx.join("files/blog")).unwrap();
    fs::write(ctx.join("files/index.html"), "<h1>home</h1>").unwrap();
    fs::write(ctx.join("files/blog/post.html"), "<h1>post</h1>").unwrap();
    fs::write(ctx.join("files/app.js"), "run()").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(ctx.join("files/app.js"), fs::Permissions::from_mode(0o755)).unwrap();
    }
    fs::write(
        ctx.join("Sitefile"),
        "FROM scratch\nCOPY ./files/ /\nEXPORT /\n",
    )
    .unwrap();
    assert_eq!(
        run(&t, &["build", ctx.to_str().unwrap(), "-t", "site:built"]).code,
        0
    );
    assert_eq!(run(&t, &["bucket", "create", "site"]).code, 0);
    assert_eq!(
        run(
            &t,
            &["bucket", "put", "site", ctx.join("files").to_str().unwrap()]
        )
        .code,
        0
    );
    let r = run(
        &t,
        &[
            "bucket",
            "snapshot",
            "site",
            "-t",
            "site:snap",
            "-t",
            "site:latest",
        ],
    );
    assert_eq!(r.code, 0, "{}", r.stderr);
    let lines: Vec<&str> = r.stdout.lines().collect();
    assert!(
        lines[0].starts_with("Tagged site:snap ") && lines[0].ends_with(" (3 files)"),
        "{}",
        r.stdout
    );
    assert!(
        lines[1].starts_with("Tagged site:latest ") && lines[1].ends_with(" (3 files)"),
        "{}",
        r.stdout
    );
    let list = run(&t, &["images", "--digests"]).stdout;
    let id_of = |tag: &str| -> String {
        list.lines()
            .find(|l| l.split_whitespace().take(2).collect::<Vec<_>>() == ["site", tag])
            .and_then(|l| l.split_whitespace().nth(3))
            .unwrap_or_else(|| panic!("no {tag} in {list}"))
            .to_string()
    };
    assert_eq!(id_of("snap"), id_of("built"), "the same image ID");
    assert_eq!(id_of("latest"), id_of("built"));
    // Serve the bucket and the image: the same bytes for every path (detached servers: Unix only).
    #[cfg(unix)]
    {
        let a = port_of(&run(&t, &["serve", "-d", "bucket:site"]).stdout);
        let b = port_of(&run(&t, &["serve", "-d", "site:snap"]).stdout);
        for p in ["/", "/blog/post.html", "/app.js", "/missing"] {
            let (xs, _, xb) = get(a, p);
            let (ys, _, yb) = get(b, p);
            assert_eq!((xs, xb), (ys, yb), "{p}");
        }
    }
    // Changing the bucket afterwards does not change the image.
    put(&t, "site/index.html", "<h1>new</h1>");
    assert_eq!(
        run(&t, &["bucket", "snapshot", "site", "-t", "site:2"]).code,
        0
    );
    let list = run(&t, &["images", "--digests"]).stdout;
    assert!(list.contains("site        snap"), "{list}");
}

#[test]
fn snapshot_needs_a_tag_applies_labels_warns_about_hidden_files_and_leaks_nothing() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/index.html", "x");
    put(&t, "b/.env", "TOKEN=1");
    put(&t, "b/.well-known/security.txt", "c");
    let r = run(&t, &["bucket", "snapshot", "b"]);
    assert_eq!(r.code, 2);
    assert_eq!(
        r.stderr,
        "error: snapshot requires -t <name[:tag]>\nRun 'sitefile --help' for usage.\n"
    );
    assert_eq!(
        run(&t, &["bucket", "snapshot", "nope", "-t", "x:1"]).stderr,
        "error[E_NOT_FOUND]: no such bucket: nope\n"
    );
    let r = run(
        &t,
        &[
            "bucket",
            "snapshot",
            "b",
            "-t",
            "b:1",
            "--label",
            "org.example.k=v",
            "--oci-root",
            "/www",
        ],
    );
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert_eq!(r.stderr, "warning: left out 1 hidden file (/.env); --include-hidden puts it in the image, which serves every file it holds\n");
    let info = run(&t, &["image", "inspect", "b:1", "--json"]).stdout;
    assert!(
        info.contains("\"root\": \"/www\"") || info.contains("\"/www\""),
        "{info}"
    );
    assert!(info.contains("\"org.example.k\": \"v\""), "{info}");
    assert!(
        info.contains("\"org.opencontainers.image.title\": \"b\""),
        "{info}"
    );
    let home = t.home().display().to_string();
    for e in fs::read_dir(t.home().join("blobs/sha256"))
        .unwrap()
        .flatten()
    {
        let bytes = fs::read(e.path()).unwrap();
        let text: String = bytes.iter().map(|&b| b as char).collect();
        assert!(
            !text.contains(&home) && !text.contains("buckets/"),
            "{:?}",
            e.file_name()
        );
    }
    assert!(!exists(&t.home().join("cache")));
    let mut top: Vec<String> = fs::read_dir(t.home())
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    top.sort();
    assert_eq!(top, ["blobs", "buckets", "index.json", "oci-layout"]);
}

#[test]
fn restore_refuses_different_content_first_and_delete_makes_the_bucket_equal_the_image() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "src"]);
    put(&t, "src/index.html", "v1");
    put(&t, "src/css/a.css", "a");
    run(&t, &["bucket", "snapshot", "src", "-t", "img:1"]);
    let r = run(&t, &["bucket", "restore", "img:1", "dst"]);
    assert!(
        r.stdout.starts_with("Created bucket dst\nRestored ")
            && r.stdout
                .ends_with(" into dst: 2 written, 0 unchanged, 0 removed\n"),
        "{}",
        r.stdout
    );
    assert_eq!(
        on_disk(&t, "dst"),
        files(&[("/css/a.css", "a"), ("/index.html", "v1")])
    );
    assert!(run(&t, &["bucket", "restore", "img:1", "dst"])
        .stdout
        .ends_with(": 0 written, 2 unchanged, 0 removed\n"));
    put(&t, "dst/index.html", "edited");
    fs::remove_dir_all(t.home().join("buckets/dst/css")).unwrap();
    let r = run(&t, &["bucket", "restore", "img:1", "dst"]);
    assert_eq!(r.stderr, "error[E_CONFLICT]: '/index.html' in bucket 'dst' already holds different content; use --overwrite to replace it\n");
    assert_eq!(on_disk(&t, "dst"), files(&[("/index.html", "edited")]));
    put(&t, "dst/extra.txt", "extra");
    let r = run(&t, &["bucket", "restore", "img:1", "dst", "--overwrite"]);
    assert!(
        r.stdout.ends_with(": 2 written, 0 unchanged, 0 removed\n"),
        "{}",
        r.stdout
    );
    assert_eq!(
        on_disk(&t, "dst"),
        files(&[
            ("/css/a.css", "a"),
            ("/extra.txt", "extra"),
            ("/index.html", "v1")
        ])
    );
    let r = run(
        &t,
        &["bucket", "restore", "img:1", "dst", "--delete", "--batch"],
    );
    assert!(
        r.stdout.ends_with(": 0 written, 2 unchanged, 1 removed\n"),
        "{}",
        r.stdout
    );
    assert_eq!(
        on_disk(&t, "dst"),
        files(&[("/css/a.css", "a"), ("/index.html", "v1")])
    );
    assert_eq!(
        run(&t, &["bucket", "restore", "nope:1", "dst"]).stderr,
        "error[E_NOT_FOUND]: no such image: nope:1\n"
    );
    fs::remove_dir_all(t.home().join("buckets/dst/css")).unwrap();
    put(&t, "dst/css", "a file");
    let r = run(&t, &["bucket", "restore", "img:1", "dst", "--overwrite"]);
    assert_eq!(r.code, 1);
    assert!(
        r.stderr
            .starts_with("error[E_CONFLICT]: cannot write '/css/a.css': '/css' is a file"),
        "{}",
        r.stderr
    );
}

// ---------------------------------------------------------------- serving

#[cfg(unix)]
#[test]
fn serve_bucket_honours_site_files_hides_hidden_files_follows_changes_and_keeps_the_last_good_copy()
{
    let t = Tmp::new();
    run(&t, &["bucket", "create", "site"]);
    put(&t, "site/index.html", "v1");
    put(&t, "site/_redirects", "/old /new.html 301\n");
    put(&t, "site/_headers", "/*\n  X-From: bucket\n");
    put(&t, "site/new.html", "new");
    put(&t, "site/.env", "SECRET");
    put(&t, "site/.well-known/security.txt", "contact");
    put(&t, "site/docs/index.html", "docs home");
    let r = run(&t, &["serve", "-d", "--name", "bs", "bucket:site"]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert!(r.stdout.starts_with("Started bs ("), "{}", r.stdout);
    assert!(
        r.stdout.contains(") serving bucket:site at http:"),
        "{}",
        r.stdout
    );
    let port = port_of(&r.stdout);
    let (s, h, b) = get(port, "/");
    assert_eq!((s, b.as_str()), (200, "v1"));
    assert!(h.contains("x-from: bucket"), "{h}");
    assert!(h.contains("last-modified: "), "{h}");
    let (s, h, _) = get(port, "/old");
    assert_eq!(s, 301);
    assert!(h.contains("location: /new.html"), "{h}");
    assert_eq!(get(port, "/.env").0, 404);
    assert_eq!(get(port, "/.well-known/security.txt").2, "contact");
    let listed = run(&t, &["servers", "--json"]).stdout;
    assert!(listed.contains("\"site\": \"bucket:site\""), "{listed}");
    let id = listed
        .split("\"id\": \"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
        .to_string();
    let rec = fs::read_to_string(t.home().join(format!("servers/{id}.json"))).unwrap();
    assert!(
        rec.contains("\"source\": {\n    \"kind\": \"bucket\",\n    \"name\": \"site\"\n  }"),
        "{rec}"
    );

    put(&t, "site/index.html", "v2");
    until(port, "/", |_, b| b == "v2");
    put(&t, "site/fresh.html", "fresh");
    until(port, "/fresh.html", |s, b| s == 200 && b == "fresh");
    assert_eq!(run(&t, &["bucket", "rm", "site/fresh.html"]).code, 0);
    until(port, "/fresh.html", |s, _| s == 404);

    let p = run(&t, &["serve", "-d", "bucket:site/docs/"]);
    assert!(
        p.stdout.contains("serving bucket:site/docs at "),
        "{}",
        p.stdout
    );
    let pp = port_of(&p.stdout);
    assert_eq!(get(pp, "/").2, "docs home");
    assert_eq!(get(pp, "/new.html").0, 404);
    assert!(run(&t, &["serve", "-d", "bucket:site/nope"])
        .stderr
        .contains("E_NOT_FOUND"));
    assert_eq!(
        run(&t, &["serve", "-d", "bucket:nope"]).stderr,
        "error[E_NOT_FOUND]: no such bucket: nope\n"
    );
    assert_eq!(run(&t, &["serve", "-d", "bucket:Bad"]).code, 2);

    #[cfg(unix)]
    {
        let outside = t.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "SECRET").unwrap();
        std::os::unix::fs::symlink(&outside, t.home().join("buckets/site/planted")).unwrap();
        std::thread::sleep(Duration::from_millis(1000));
        assert_eq!(get(port, "/").2, "v2");
        assert_eq!(get(port, "/planted/secret.txt").0, 404);
        let logs = run(&t, &["server", "logs", "bs"]).stdout;
        assert!(logs.contains("warning: error[E_PATH_ESCAPE]: bucket 'site' has a link at /planted: remove it with \"sitefile bucket rm site/planted\"; serving the last good copy"), "{logs}");
        fs::remove_file(t.home().join("buckets/site/planted")).unwrap();
        put(&t, "site/index.html", "v3");
        until(port, "/", |_, b| b == "v3");
    }
}

#[cfg(unix)]
#[test]
fn watch_on_a_bucket_is_live_reload_and_no_other_watch_flag_applies() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "app"]);
    put(
        &t,
        "app/index.html",
        "<html><head><title>app</title></head><body>app</body></html>",
    );
    let r = run(&t, &["serve", "--watch", "--poll", "bucket:app"]);
    assert_eq!(r.code, 2);
    assert!(
        r.stderr
            .starts_with("error: --poll does not apply to a bucket"),
        "{}",
        r.stderr
    );
    let r = run(
        &t,
        &[
            "serve",
            "-d",
            "--watch",
            "--spa",
            "--base",
            "/x/",
            "bucket:app",
        ],
    );
    assert_eq!(r.code, 0, "{}", r.stderr);
    let port = port_of(&r.stdout);
    assert!(get(port, "/x/").2.contains("__sitefile/reload.js"));
    assert_eq!(
        get(port, "/x/deep/link").0,
        200,
        "--spa falls back to index.html"
    );
    let listed = run(&t, &["servers", "--json"]).stdout;
    let id = listed
        .split("\"id\": \"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
        .to_string();
    let rec = fs::read_to_string(t.home().join(format!("servers/{id}.json"))).unwrap();
    assert!(rec.contains("\"reload\": \"morph\""), "{rec}");
    assert!(!rec.contains("\"watch\""), "{rec}");
}

#[cfg(unix)]
#[test]
fn a_servers_file_serves_a_bucket_by_name() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "docs"]);
    put(&t, "docs/index.html", "from the file");
    let dir = t.path().join("proj");
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("sitefile.servers.yaml"),
        "servers:\n  docs:\n    source: bucket:docs\n  missing:\n    source: bucket:nope\n",
    )
    .unwrap();
    let r = run_in(&t, &["up"], None, &dir);
    assert_eq!(r.code, 1);
    assert!(
        r.stderr.starts_with("error[E_NOT_FOUND]: ")
            && r.stderr.contains("server 'missing': no such bucket: nope"),
        "{}",
        r.stderr
    );
    fs::write(
        dir.join("sitefile.servers.yaml"),
        "servers:\n  docs:\n    source: bucket:docs\n",
    )
    .unwrap();
    let r = run_in(&t, &["up"], None, &dir);
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert!(r.stdout.starts_with("Started docs ("), "{}", r.stdout);
    assert!(
        r.stdout.contains(") serving bucket:docs at http:"),
        "{}",
        r.stdout
    );
    assert_eq!(get(port_of(&r.stdout), "/").2, "from the file");
    let r = run_in(&t, &["up"], None, &dir);
    assert!(r.stdout.starts_with("docs ("), "{}", r.stdout);
    assert!(
        r.stdout.contains(") is up to date at http:"),
        "{}",
        r.stdout
    );
    let r = run_in(&t, &["ps", "--json"], None, &dir);
    assert!(
        r.stdout.contains("\"site\": \"bucket:docs\""),
        "{}",
        r.stdout
    );
    assert_eq!(run_in(&t, &["down"], None, &dir).code, 0);
}

#[cfg(unix)]
#[test]
fn removing_a_bucket_needs_f_for_files_or_a_running_server() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/index.html", "last copy");
    let r = run(&t, &["bucket", "rm", "b"]);
    assert_eq!(
        r.stderr,
        "error[E_CONFLICT]: bucket 'b' holds 1 file; use -f to remove it and them\n"
    );
    let r = run(&t, &["serve", "-d", "--name", "web", "bucket:b"]);
    let port = port_of(&r.stdout);
    let id = r
        .stdout
        .split("Started web (")
        .nth(1)
        .unwrap()
        .split(')')
        .next()
        .unwrap()
        .to_string();
    let r = run(&t, &["bucket", "rm", "b"]);
    assert_eq!(r.stderr, format!("error[E_SERVER]: bucket 'b' is served by web ({id}); stop it first (\"sitefile server rm web\"), or use -f to remove the bucket anyway\n"));
    assert_eq!(get(port, "/").2, "last copy");
    assert_eq!(run(&t, &["bucket", "rm", "-r", "b"]).code, 2);
    let r = run(&t, &["bucket", "rm", "-f", "b"]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert_eq!(r.stdout, "Removed bucket b (1 file)\n");
    assert_eq!(r.stderr, format!("warning: web ({id}) serves bucket 'b': it keeps its last copy, and cannot be restarted until the bucket exists again\n"));
    assert!(!exists(&t.home().join("buckets/b")));
    assert!(!exists(&t.home().join("buckets/.meta/b.json")));
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(get(port, "/").2, "last copy");
    let r = run(&t, &["server", "restart", "web"]);
    assert_eq!(r.code, 1);
    assert!(r.stderr.contains("no such bucket: b"), "{}", r.stderr);
}

#[cfg(unix)]
#[test]
fn an_exited_server_does_not_stop_a_bucket_from_being_removed() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    assert_eq!(
        run(&t, &["serve", "-d", "--name", "web", "bucket:b"]).code,
        0
    );
    assert_eq!(run(&t, &["server", "stop", "web"]).code, 0);
    assert_eq!(
        run(&t, &["bucket", "rm", "b"]).stdout,
        "Removed bucket b (0 files)\n"
    );
}

// ---------------------------------------------------------------- the store's rules

#[test]
fn a_put_waits_for_the_store_lock_and_readers_never_see_half_a_file() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    let store = sitefile::store::Store::open(t.home()).unwrap();
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    let (held_tx, held_rx) = std::sync::mpsc::channel::<()>();
    let s2 = store.clone();
    let holder = std::thread::spawn(move || {
        s2.with_lock(|| {
            held_tx.send(()).unwrap();
            let _ = rx.recv();
            Ok(())
        })
        .unwrap();
    });
    held_rx.recv().unwrap();
    let home = t.home();
    let putter = std::thread::spawn(move || {
        Command::new(BIN)
            .args(["bucket", "put", "b/x.txt"])
            .env("SITEFILE_HOME", &home)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map(|mut c| {
                drop(c.stdin.take());
                c.wait_with_output().unwrap()
            })
            .unwrap()
    });
    std::thread::sleep(Duration::from_millis(400));
    assert!(
        !exists(&t.home().join("buckets/b/x.txt")),
        "put waits for the lock"
    );
    tx.send(()).unwrap();
    holder.join().unwrap();
    assert!(putter.join().unwrap().status.success());

    // Large content replaced repeatedly while this process reads it: every read is wholly old or new.
    let a = "a".repeat(300_000);
    let b = "b".repeat(300_000);
    put(&t, "b/big.txt", &a);
    let home = t.home();
    let (a2, b2) = (a.clone(), b.clone());
    let writer = std::thread::spawn(move || {
        for i in 0..12 {
            let mut c = Command::new(BIN)
                .args(["bucket", "put", "b/big.txt"])
                .env("SITEFILE_HOME", &home)
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let mut si = c.stdin.take().unwrap();
            let _ = si.write_all(if i % 2 == 1 {
                a2.as_bytes()
            } else {
                b2.as_bytes()
            });
            drop(si);
            let _ = c.wait();
        }
    });
    let file = t.home().join("buckets/b/big.txt");
    for _ in 0..300 {
        let text = fs::read_to_string(&file).unwrap();
        assert!(text == a || text == b, "a reader saw a mix");
    }
    writer.join().unwrap();
    assert_eq!(
        fs::read_dir(t.home().join("buckets/.tmp")).unwrap().count(),
        0
    );
}

#[test]
fn buckets_are_left_alone_by_the_image_commands() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/index.html", "keep me");
    assert_eq!(run(&t, &["bucket", "snapshot", "b", "-t", "b:1"]).code, 0);
    assert_eq!(run(&t, &["rmi", "b:1"]).code, 0);
    assert_eq!(run(&t, &["image", "prune"]).code, 0);
    assert_eq!(run(&t, &["cache", "prune", "--max-size", "1B"]).code, 0);
    assert_eq!(on_disk(&t, "b"), files(&[("/index.html", "keep me")]));
    assert_eq!(run(&t, &["images", "-q"]).stdout, "");
    // cache du reports the buckets (the file and its metadata) and never offers them for eviction.
    let du: serde_json::Value =
        serde_json::from_str(&run(&t, &["cache", "du", "--json"]).stdout).unwrap();
    let row = du["caches"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "buckets")
        .unwrap();
    assert_eq!(
        (row["items"].as_u64(), row["evictable"].as_u64()),
        (Some(2), Some(0))
    );
    assert!(row["bytes"].as_u64().unwrap() >= 7);
}

/// The tests that read buckets in this process share the read counter and the read hook: one at a time.
static LIB: std::sync::Mutex<()> = std::sync::Mutex::new(());

// ---------------------------------------------------------------- review fixes: swap, hidden files, conflicts, links, size

/// Everything under a bucket on disk, directories (empty ones too) and file contents: two equal states mean no byte changed.
fn disk_state(t: &Tmp, name: &str) -> Vec<String> {
    fn walk(dir: &Path, rel: &str, out: &mut Vec<String>) {
        let mut names: Vec<_> = fs::read_dir(dir).unwrap().flatten().collect();
        names.sort_by_key(|e| e.file_name());
        for e in names {
            let n = e.file_name().to_string_lossy().into_owned();
            if e.file_type().unwrap().is_dir() {
                out.push(format!("d {rel}/{n}"));
                walk(&e.path(), &format!("{rel}/{n}"), out);
            } else {
                out.push(format!(
                    "f {rel}/{n} {}",
                    fs::read_to_string(e.path()).unwrap()
                ));
            }
        }
    }
    let mut out = Vec::new();
    walk(&t.home().join("buckets").join(name), "", &mut out);
    out
}

fn set_mtime_old(p: &Path) {
    // Two hours ago, as a long-dead crash would have left it.
    let f = fs::File::open(p).unwrap();
    f.set_modified(std::time::SystemTime::now() - Duration::from_secs(2 * 3600))
        .unwrap();
}

static CRASH_AT: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
fn crash_here(p: &str) -> bool {
    CRASH_AT.lock().map(|g| *g == p).unwrap_or(false)
}

/// `--batch` the files of `src` into bucket `b` in this process, and crash at `point` (the seam stops the swap
/// where it is, nothing is cleaned up, as after a power cut).
fn crash_at(home: &Path, point: &str, src: &Path) {
    use sitefile::tree::make_file;
    let store = sitefile::store::Store::open(home).unwrap();
    let b = Buckets::open(&store);
    let mut writes = Vec::new();
    for e in fs::read_dir(src).unwrap().flatten() {
        writes.push((
            format!("/{}", e.file_name().to_string_lossy()),
            make_file(fs::read(e.path()).unwrap(), "test", 0o644),
        ));
    }
    *CRASH_AT.lock().unwrap() = point.to_string();
    *sitefile::bucket::CRASH.lock().unwrap() = Some(crash_here);
    let r = b.apply(
        "b",
        &sitefile::bucket::BucketChange {
            writes,
            delete_others: false,
        },
        true,
        true,
    );
    *sitefile::bucket::CRASH.lock().unwrap() = None;
    assert_eq!(r.unwrap_err().detail, sitefile::bucket::SWAP_CRASH);
}

#[test]
fn a_crash_at_any_point_of_a_batch_swap_loses_nothing() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    for (point, want_new) in [
        ("swap-journal", false),
        ("swap-displaced", false),
        ("swap-placed", true),
    ] {
        let t = Tmp::new();
        run(&t, &["bucket", "create", "b"]);
        put(&t, "b/a.txt", "old");
        put(&t, "b/keep/k.txt", "keep");
        let src = t.path().join("src");
        fs::create_dir_all(&src).unwrap();
        fs::write(src.join("a.txt"), "new").unwrap();
        fs::write(src.join("fresh.txt"), "fresh").unwrap();
        crash_at(&t.home(), point, &src);
        // (Windows cannot open a directory to set its time.)
        for d in [".tmp", ".staging", ".swap"] {
            if let Ok(rd) = fs::read_dir(t.home().join("buckets").join(d)) {
                for e in rd.flatten().filter(|_| cfg!(unix)) {
                    set_mtime_old(&e.path());
                }
            }
        }
        assert_eq!(run(&t, &["bucket", "create", "other"]).code, 0, "{point}");
        let ls = run(&t, &["bucket", "ls", "b", "-q"]);
        assert_eq!(ls.code, 0, "{point}: {}", ls.stderr);
        if want_new {
            assert_eq!(ls.stdout, "/a.txt\n/fresh.txt\n/keep/k.txt\n", "{point}");
            assert_eq!(
                run(&t, &["bucket", "get", "b/a.txt"]).stdout,
                "new",
                "{point}"
            );
        } else {
            assert_eq!(ls.stdout, "/a.txt\n/keep/k.txt\n", "{point}");
            assert_eq!(
                run(&t, &["bucket", "get", "b/a.txt"]).stdout,
                "old",
                "{point}"
            );
        }
        assert_eq!(
            run(&t, &["bucket", "get", "b/keep/k.txt"]).stdout,
            "keep",
            "{point}"
        );
        fs::write(src.join("a.txt"), "newer").unwrap();
        let again = run(
            &t,
            &[
                "bucket",
                "put",
                "b",
                src.to_str().unwrap(),
                "--overwrite",
                "--batch",
            ],
        );
        assert_eq!(again.code, 0, "{point}: {}", again.stderr);
        assert_eq!(
            run(&t, &["bucket", "get", "b/a.txt"]).stdout,
            "newer",
            "{point}"
        );
        assert_eq!(
            run(&t, &["bucket", "get", "b/keep/k.txt"]).stdout,
            "keep",
            "{point}"
        );
        assert_eq!(
            fs::read_dir(t.home().join("buckets/.swap"))
                .unwrap()
                .count(),
            0,
            "{point}"
        );
    }
}

#[test]
fn a_crash_after_the_first_rename_is_recovered_by_a_reader() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/a.txt", "old");
    let src = t.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("a.txt"), "new").unwrap();
    crash_at(&t.home(), "swap-displaced", &src);
    assert!(
        !exists(&t.home().join("buckets/b")),
        "the crash left no bucket directory"
    );
    assert_eq!(run(&t, &["bucket", "get", "b/a.txt"]).stdout, "old");
    assert_eq!(
        fs::read_to_string(t.home().join("buckets/b/a.txt")).unwrap(),
        "old"
    );
}

#[test]
fn recovery_takes_no_path_from_the_journal() {
    let t = Tmp::new();
    let journals: Vec<String> = vec![
        String::new(), // the old format, filled in below
        r#"{"token":".."}"#.into(),
        r#"{"token":"../.."}"#.into(),
        r#"{"token":"/etc"}"#.into(),
        r#"{"token":"../b"}"#.into(),
        r#"{"token":"a/b"}"#.into(),
        r#"{"token":"0123456789abcdef/.."}"#.into(),
        r#"{"token":"0123456789abcde"}"#.into(),
        r#"{"token":"ABCDEF0123456789"}"#.into(),
        r#"{"token":7}"#.into(),
        r#"{"token":["0123456789abcdef"]}"#.into(),
    ];
    for (i, j) in journals.iter().enumerate() {
        let name = format!("b{i}");
        run(&t, &["bucket", "create", &name]);
        run(&t, &["bucket", "create", "other"]);
        put(&t, &format!("{name}/a.txt"), "mine");
        let root = t.home().join("buckets");
        fs::create_dir_all(root.join(".staging")).unwrap();
        fs::write(root.join("sentinel.txt"), "S").unwrap();
        fs::create_dir_all(root.join(".swap")).unwrap();
        let body = if i == 0 {
            format!(
                r#"{{"stage":"{}"}}"#,
                root.join(".staging")
                    .join("..")
                    .display()
                    .to_string()
                    .replace('\\', "\\\\")
            )
        } else {
            j.clone()
        };
        fs::write(root.join(".swap").join(format!("{name}.json")), &body).unwrap();
        fs::write(root.join(".swap/other.old"), "another bucket's entry").unwrap();
        fs::create_dir_all(root.join(".staging/other.0123456789abcdef")).unwrap(); // another bucket's staged tree, same token
        let r = run(&t, &["bucket", "get", &format!("{name}/a.txt")]);
        assert_eq!(r.stdout, "mine", "{body}: {}", r.stderr);
        assert_eq!(
            run_stdin(&t, &["bucket", "put", &format!("{name}/x.txt")], "x").code,
            0,
            "{body}"
        );
        assert_eq!(
            fs::read_to_string(root.join("sentinel.txt")).unwrap(),
            "S",
            "{body}: the buckets root is intact"
        );
        assert_eq!(
            fs::read_to_string(root.join(&name).join("a.txt")).unwrap(),
            "mine",
            "{body}"
        );
        assert!(
            root.join(".staging/other.0123456789abcdef").exists(),
            "{body}: another bucket's staged tree is untouched"
        );
        let _ = fs::remove_dir_all(root.join(".staging/other.0123456789abcdef"));
        assert!(
            root.join(".swap/other.old").exists(),
            "{body}: another bucket's swap entry is untouched"
        );
        assert!(
            !root.join(".swap").join(format!("{name}.json")).exists(),
            "{body}: the journal is consumed"
        );
        let _ = fs::remove_dir_all(root.join(".swap"));
    }
}

#[test]
fn every_state_of_a_swap_on_disk_is_recovered_as_the_table_says() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let token = "0123456789abcdef";
    // (label, journal, bucket dir, old, staged) -> what is left: dir content, old, journal, staged.
    let table: Vec<(
        &str,
        bool,
        bool,
        bool,
        bool,
        (Option<&str>, bool, bool, bool),
    )> = vec![
        (
            "no bucket at all",
            false,
            false,
            false,
            false,
            (None, false, false, false),
        ),
        (
            "bucket only",
            false,
            true,
            false,
            false,
            (Some("D"), false, false, false),
        ),
        (
            "bucket and a leftover old, no journal: the old is kept",
            false,
            true,
            true,
            false,
            (Some("D"), true, false, false),
        ),
        (
            "old only, no journal: put back",
            false,
            false,
            true,
            false,
            (Some("O"), false, false, false),
        ),
        (
            "journal, bucket, no old: never began",
            true,
            true,
            false,
            true,
            (Some("D"), false, false, false),
        ),
        (
            "journal, bucket, old: finished",
            true,
            true,
            true,
            true,
            (Some("D"), false, false, false),
        ),
        (
            "journal, old, no bucket: rolled back",
            true,
            false,
            true,
            true,
            (Some("O"), false, false, false),
        ),
        (
            "journal, staged tree only: placed",
            true,
            false,
            false,
            true,
            (Some("S"), false, false, false),
        ),
        (
            "journal alone",
            true,
            false,
            false,
            false,
            (None, false, false, false),
        ),
        (
            "old and staged, no journal: old put back, stage left to the sweep",
            false,
            false,
            true,
            true,
            (Some("O"), false, false, true),
        ),
    ];
    for (label, journal, dir, old, staged, want) in table {
        let t = Tmp::new();
        let store = sitefile::store::Store::open(t.home()).unwrap();
        let b = Buckets::open(&store);
        let root = t.home().join("buckets");
        let make = |p: &Path, text: &str| {
            fs::create_dir_all(p).unwrap();
            fs::write(p.join("f.txt"), text).unwrap();
        };
        fs::create_dir_all(root.join(".swap")).unwrap();
        fs::create_dir_all(root.join(".staging")).unwrap();
        if dir {
            make(&root.join("b"), "D");
        }
        if old {
            make(&root.join(".swap/b.old"), "O");
        }
        if staged {
            make(&root.join(".staging").join(format!("b.{token}")), "S");
        }
        if journal {
            fs::write(
                root.join(".swap/b.json"),
                format!(r#"{{"token":"{token}"}}"#),
            )
            .unwrap();
        }
        let state = || {
            (
                fs::read_to_string(root.join("b/f.txt")).ok(),
                root.join(".swap/b.old").exists(),
                root.join(".swap/b.json").exists(),
                root.join(".staging").join(format!("b.{token}")).exists(),
            )
        };
        b.recover("b").unwrap();
        store.with_lock(|| b.recover_locked("b")).unwrap();
        let once = state();
        assert_eq!(
            once,
            (want.0.map(str::to_string), want.1, want.2, want.3),
            "{label}"
        );
        store.with_lock(|| b.recover_locked("b")).unwrap();
        b.recover("b").unwrap();
        assert_eq!(state(), once, "{label}: recovering twice changes nothing");
    }
}

#[test]
fn a_journal_that_is_empty_garbage_or_not_utf8_still_recovers_from_the_directory_state() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let junk: Vec<Vec<u8>> = vec![
        vec![],
        b"not json".to_vec(),
        vec![0xff, 0xfe, 0x00, 0xc3, 0x28],
        (0..64u32)
            .map(|i| (i.wrapping_mul(2654435761) >> 7) as u8 | 0x80)
            .collect(),
        vec![0x9f],
        b"{\"token\":".to_vec(),
    ];
    for (i, j) in junk.iter().enumerate() {
        let t = Tmp::new();
        let store = sitefile::store::Store::open(t.home()).unwrap();
        let b = Buckets::open(&store);
        let root = t.home().join("buckets");
        fs::create_dir_all(root.join(".swap/b.old")).unwrap();
        fs::write(root.join(".swap/b.old/f.txt"), "O").unwrap();
        fs::write(root.join(".swap/b.json"), j).unwrap();
        b.recover("b").unwrap();
        assert_eq!(
            fs::read_to_string(root.join("b/f.txt")).unwrap(),
            "O",
            "journal {i}"
        );
        assert!(!root.join(".swap/b.json").exists(), "journal {i}: consumed");
    }
}

#[cfg(unix)]
#[test]
fn the_staged_copy_of_unchanged_files_goes_through_the_guarded_open() {
    use sitefile::tree::make_file;
    static KIND: Mutex<String> = Mutex::new(String::new());
    static SECRET: Mutex<Option<PathBuf>> = Mutex::new(None);
    fn swap_in_victim(p: &Path) {
        if p.file_name().is_some_and(|n| n == "victim") {
            let kind = KIND.lock().unwrap().clone();
            let _ = fs::remove_file(p);
            if kind == "symlink" {
                let target = SECRET.lock().unwrap().clone().unwrap();
                std::os::unix::fs::symlink(target, p).unwrap();
            } else {
                assert!(Command::new("mkfifo").arg(p).status().unwrap().success());
            }
        }
    }
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    for kind in ["symlink", "fifo"] {
        let t = Tmp::new();
        let store = sitefile::store::Store::open(t.home()).unwrap();
        let b = Buckets::open(&store);
        b.create("b").unwrap();
        for n in ["a", "victim", "z"] {
            b.put_file("b", &[n.into()], &mut n.as_bytes(), 0o644, 10)
                .unwrap();
        }
        let outside = t.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret"), "SECRET").unwrap();
        *KIND.lock().unwrap() = kind.to_string();
        *SECRET.lock().unwrap() = Some(outside.join("secret"));
        *BEFORE_READ.lock().unwrap() = Some(swap_in_victim);
        let (tx, rx) = std::sync::mpsc::channel();
        let (s2, root) = (store.clone(), ());
        let _ = root;
        std::thread::spawn(move || {
            let b = Buckets::open(&s2);
            let r = b.apply(
                "b",
                &sitefile::bucket::BucketChange {
                    writes: vec![("/a".into(), make_file(b"changed".to_vec(), "test", 0o644))],
                    delete_others: false,
                },
                true,
                true,
            );
            let _ = tx.send(r.map(|_| ()).map_err(|e| e.code));
        });
        let got = rx
            .recv_timeout(Duration::from_secs(5))
            .expect("the batch hung on a FIFO");
        *BEFORE_READ.lock().unwrap() = None;
        assert!(
            matches!(
                got,
                Err(ErrorCode::E_PATH_ESCAPE) | Err(ErrorCode::E_NOT_FOUND)
            ),
            "{kind}: {got:?}"
        );
        assert_eq!(
            fs::read_to_string(t.home().join("buckets/b/a")).unwrap(),
            "a",
            "{kind}"
        );
        for n in ["a", "z"] {
            assert_ne!(
                fs::read_to_string(t.home().join("buckets/b").join(n)).unwrap(),
                "SECRET",
                "{kind}"
            );
        }
    }
}

#[test]
fn the_crash_switch_is_not_in_the_shipped_binary() {
    let bytes = fs::read(BIN).unwrap();
    let needle = b"SITEFILE_TEST_CRASH";
    assert!(
        !bytes.windows(needle.len()).any(|w| w == needle),
        "the binary names an environment switch for crashing"
    );
}

#[test]
fn a_file_that_grew_or_shrank_after_it_was_listed_is_not_read_past_its_listed_size() {
    let t = Tmp::new();
    let file = t.path().join("f");
    fs::write(&file, "ab").unwrap();
    let st = sitefile::platform::lstat(&file).unwrap();
    fs::write(&file, "abcdef").unwrap();
    let e = read_regular(&file, &st, "'f'").unwrap_err();
    assert!(
        e.detail.ends_with("changed while it was being read"),
        "{}",
        e.detail
    );
    fs::write(&file, "a").unwrap();
    assert!(read_regular(&file, &st, "'f'").is_err());
    fs::write(&file, "ab").unwrap();
    let st2 = sitefile::platform::lstat(&file).unwrap();
    assert_eq!(read_regular(&file, &st2, "'f'").unwrap().0, b"ab");
}

#[test]
fn reads_that_are_not_load_tree_are_not_cut_by_a_swap_either() {
    use sitefile::tree::make_file;
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let t = Tmp::new();
    let store = sitefile::store::Store::open(t.home()).unwrap();
    let b = Buckets::open(&store);
    b.create("b").unwrap();
    b.put_file("b", &["f.txt".into()], &mut "v0".as_bytes(), 0o644, 100)
        .unwrap();
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (d2, s2) = (done.clone(), store.clone());
    let reader = std::thread::spawn(move || {
        let b = Buckets::open(&s2);
        let mut rounds = 0;
        while !d2.load(Ordering::SeqCst) {
            assert_eq!(b.list_files("b", &[]).expect("ls").len(), 1);
            assert_eq!(b.stats("b").expect("stats").0, 1);
            assert!(b.list().expect("list").iter().all(|x| x.problem.is_none()));
            let (bytes, _) = b.get("b", &["f.txt".into()]).expect("get");
            assert!(bytes.starts_with(b"v"));
            rounds += 1;
        }
        rounds
    });
    for i in 1..=40 {
        std::thread::sleep(Duration::from_millis(6));
        let change = sitefile::bucket::BucketChange {
            writes: vec![(
                "/f.txt".to_string(),
                make_file(format!("v{i}").into_bytes(), "test", 0o644),
            )],
            delete_others: false,
        };
        b.apply("b", &change, true, true).unwrap();
    }
    done.store(true, Ordering::SeqCst);
    assert!(reader.join().unwrap() > 5);
}

#[cfg(unix)]
#[test]
fn a_read_serves_an_intact_bucket_from_a_store_it_cannot_write_to() {
    use std::os::unix::fs::PermissionsExt;
    if unsafe { libc_geteuid() } == 0 {
        return; // root can write anywhere
    }
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/a.txt", "mine");
    let root = t.home().join("buckets");
    fs::create_dir_all(root.join(".swap")).unwrap();
    fs::write(root.join(".swap/b.json"), r#"{"token":"0123456789abcdef"}"#).unwrap(); // a leftover journal
    fs::set_permissions(t.home(), fs::Permissions::from_mode(0o500)).unwrap();
    let r = run(&t, &["bucket", "get", "b/a.txt"]);
    let ls = run(&t, &["bucket", "ls", "b", "-q"]);
    fs::set_permissions(t.home(), fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(r.stdout, "mine", "{}", r.stderr);
    assert_eq!(ls.stdout, "/a.txt\n");
    // The bucket is really missing, with its tree in .swap: recovery is needed and impossible.
    fs::rename(root.join("b"), root.join(".swap/b.old")).unwrap();
    fs::set_permissions(t.home(), fs::Permissions::from_mode(0o500)).unwrap();
    let bad = run(&t, &["bucket", "get", "b/a.txt"]);
    fs::set_permissions(t.home(), fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(bad.code, 1);
    assert!(
        bad.stderr.starts_with("error[E_STORE]: bucket 'b' needs the recovery of an interrupted swap, which needs the store lock: "),
        "{}",
        bad.stderr
    );
    assert_eq!(
        run(&t, &["bucket", "get", "b/a.txt"]).stdout,
        "mine",
        "with the lock available the same read recovers it"
    );
}

#[cfg(unix)]
extern "C" {
    #[link_name = "geteuid"]
    fn libc_geteuid() -> u32;
}

#[test]
fn a_reader_during_batch_sees_the_old_tree_or_the_new_one_never_neither() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    use sitefile::tree::make_file;
    let t = Tmp::new();
    let store = sitefile::store::Store::open(t.home()).unwrap();
    let b = Buckets::open(&store);
    b.create("b").unwrap();
    b.put_file("b", &["f.txt".into()], &mut "v0".as_bytes(), 0o644, 100)
        .unwrap();
    let done = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (d2, s2) = (done.clone(), store.clone());
    let reader = std::thread::spawn(move || {
        let b = Buckets::open(&s2);
        let (mut reads, mut seen) = (0, std::collections::BTreeSet::new());
        while !d2.load(Ordering::SeqCst) {
            let (bytes, _) = b
                .get("b", &["f.txt".into()])
                .expect("get never fails during a swap");
            let text = String::from_utf8(bytes).unwrap();
            assert!(text.starts_with('v'), "{text}");
            let tree = b
                .load_tree("b", &[], None, None, false)
                .expect("load never fails during a swap");
            assert!(String::from_utf8_lossy(&tree.get("/f.txt").unwrap().bytes).starts_with('v'));
            seen.insert(text);
            reads += 1;
        }
        (reads, seen.len())
    });
    for i in 1..=40 {
        std::thread::sleep(Duration::from_millis(8));
        let change = sitefile::bucket::BucketChange {
            writes: vec![(
                "/f.txt".to_string(),
                make_file(format!("v{i}").into_bytes(), "test", 0o644),
            )],
            delete_others: false,
        };
        b.apply("b", &change, true, true).unwrap();
    }
    done.store(true, Ordering::SeqCst);
    let (reads, versions) = reader.join().unwrap();
    assert!(
        reads > 10 && versions > 1,
        "{reads} reads, {versions} versions"
    );
}

#[test]
fn restore_refuses_before_writing_when_an_empty_directory_is_in_the_way() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "src"]);
    put(&t, "src/a.txt", "first");
    put(&t, "src/index.html", "page");
    put(&t, "src/docs/guide.txt", "guide");
    assert_eq!(
        run(&t, &["bucket", "snapshot", "src", "-t", "img:1"]).code,
        0
    );
    run(&t, &["bucket", "create", "dst"]);
    fs::create_dir(t.home().join("buckets/dst/index.html")).unwrap();
    let before = disk_state(&t, "dst");
    for extra in [
        vec![],
        vec!["--overwrite"],
        vec!["--batch"],
        vec!["--overwrite", "--batch", "--delete"],
    ] {
        let mut args = vec!["bucket", "restore", "img:1", "dst"];
        args.extend(extra.iter());
        let r = run(&t, &args);
        assert_eq!(
            r.stderr, "error[E_CONFLICT]: cannot write '/index.html': it is a directory\n",
            "{extra:?}"
        );
        assert_eq!(
            disk_state(&t, "dst"),
            before,
            "{extra:?}: byte-identical after the refusal"
        );
    }
    fs::remove_dir(t.home().join("buckets/dst/index.html")).unwrap();
    fs::create_dir(t.home().join("buckets/dst/Docs")).unwrap();
    let before = disk_state(&t, "dst");
    for extra in [vec![], vec!["--overwrite"], vec!["--batch"]] {
        let mut args = vec!["bucket", "restore", "img:1", "dst"];
        args.extend(extra.iter());
        let r = run(&t, &args);
        assert_eq!(r.stderr, "error[E_PATH_COLLISION]: '/docs' differs only in case from '/Docs'; case-insensitive file systems cannot hold both\n", "{extra:?}");
        assert_eq!(disk_state(&t, "dst"), before, "{extra:?}");
    }
    let dir = t.path().join("d");
    fs::create_dir_all(dir.join("docs")).unwrap();
    fs::write(dir.join("a.txt"), "x").unwrap();
    fs::write(dir.join("docs/g.txt"), "x").unwrap();
    let r = run(
        &t,
        &["bucket", "put", "dst", dir.to_str().unwrap(), "--overwrite"],
    );
    assert_eq!(r.code, 1);
    assert_eq!(disk_state(&t, "dst"), before);
}

#[cfg(unix)]
#[test]
fn one_planted_link_makes_that_bucket_say_so_and_the_others_are_still_listed() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "good"]);
    put(&t, "good/index.html", "fine");
    run(&t, &["bucket", "create", "bad"]);
    put(&t, "bad/index.html", "fine");
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    std::os::unix::fs::symlink(&outside, t.home().join("buckets/bad/planted")).unwrap();
    let sentence =
        "bucket 'bad' has a link at /planted: remove it with \"sitefile bucket rm bad/planted\"";
    let r = run(&t, &["bucket", "ls"]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert!(
        r.stdout
            .starts_with("NAME  FILES  SIZE  CREATED\nbad   -      -     "),
        "{}",
        r.stdout
    );
    assert!(r.stdout.contains("\ngood  1      4B    "), "{}", r.stdout);
    assert_eq!(r.stderr, format!("warning: {sentence}\n"));
    let json: serde_json::Value =
        serde_json::from_str(&run(&t, &["bucket", "ls", "--json"]).stdout).unwrap();
    assert_eq!(json[0]["problem"], sentence);
    assert!(json[1].get("problem").is_none());
    let src = t.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("n.txt"), "n").unwrap();
    assert_eq!(
        run(&t, &["bucket", "snapshot", "good", "-t", "g:1"]).code,
        0
    );
    for args in [
        vec!["bucket", "restore", "g:1", "bad"],
        vec!["bucket", "put", "bad", src.to_str().unwrap()],
        vec!["bucket", "snapshot", "bad", "-t", "b:1"],
        vec!["bucket", "ls", "bad"],
        vec!["serve", "-d", "bucket:bad"],
    ] {
        let r = run(&t, &args);
        assert_eq!(
            r.stderr,
            format!("error[E_PATH_ESCAPE]: {sentence}\n"),
            "{args:?}"
        );
    }
    assert_eq!(run(&t, &["bucket", "rm", "bad/planted"]).code, 0);
    assert_eq!(run(&t, &["bucket", "ls"]).stderr, "");
    assert_eq!(
        run(&t, &["bucket", "put", "bad", src.to_str().unwrap()]).code,
        0
    );
    assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn a_hard_link_makes_the_bucket_say_so_in_ls() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "bad"]);
    put(&t, "bad/a.txt", "a");
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("s.txt"), "s").unwrap();
    fs::hard_link(outside.join("s.txt"), t.home().join("buckets/bad/hard.txt")).unwrap();
    let r = run(&t, &["bucket", "ls"]);
    assert_eq!(r.code, 0);
    assert_eq!(r.stderr, "warning: bucket 'bad' has a link at /hard.txt: remove it with \"sitefile bucket rm bad/hard.txt\"\n");
}

#[test]
fn snapshot_leaves_hidden_files_out_so_an_image_never_serves_a_dotfile() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/index.html", "page");
    put(&t, "b/.env", "TOKEN=1");
    put(&t, "b/.git/config", "[core]");
    put(&t, "b/sub/.secret", "s");
    put(&t, "b/.well-known/security.txt", "contact");
    let r = run(&t, &["bucket", "snapshot", "b", "-t", "b:1"]);
    assert!(
        r.stdout.starts_with("Tagged b:1 ") && r.stdout.ends_with(" (2 files)\n"),
        "{}",
        r.stdout
    );
    assert_eq!(r.stderr, "warning: left out 3 hidden files (/.env, /.git/config, /sub/.secret); --include-hidden puts them in the image, which serves every file it holds\n");
    let status = |image: &str, target: &str| -> i64 {
        let req = format!("[{{\"method\":\"GET\",\"target\":\"{target}\"}}]");
        let a = run_stdin(&t, &["serve", image, "--respond-stdin"], &req);
        let v: serde_json::Value = serde_json::from_str(&a.stdout).unwrap();
        v[0]["status"].as_i64().unwrap()
    };
    for p in ["/.env", "/.git/config", "/sub/.secret"] {
        assert_eq!(status("b:1", p), 404, "{p}");
    }
    assert_eq!(status("b:1", "/.well-known/security.txt"), 200);
    assert_eq!(status("b:1", "/"), 200);
    assert_eq!(
        run(
            &t,
            &["bucket", "snapshot", "b", "-t", "b:2", "--include-hidden"]
        )
        .code,
        0
    );
    assert_eq!(status("b:2", "/.env"), 200);
}

#[test]
fn snapshot_equals_build_of_the_recipe_that_copies_the_files_without_the_hidden_ones() {
    let t = Tmp::new();
    let ctx = t.path().join("ctx/site");
    fs::create_dir_all(ctx.join("files/.well-known")).unwrap();
    fs::create_dir_all(ctx.join("files/sub/.cache")).unwrap();
    for (p, c) in [
        ("index.html", "i"),
        (".env", "e"),
        (".well-known/s.txt", "s"),
        ("sub/a.css", "a"),
        ("sub/.dot", "d"),
        ("sub/.cache/x", "x"),
    ] {
        fs::write(ctx.join("files").join(p), c).unwrap();
    }
    fs::write(
        ctx.join("Sitefile"),
        "FROM scratch\nCOPY --exclude=.* --exclude=!.well-known ./files/ /\nEXPORT /\n",
    )
    .unwrap();
    assert_eq!(
        run(&t, &["build", ctx.to_str().unwrap(), "-t", "site:built"]).code,
        0
    );
    run(&t, &["bucket", "create", "site"]);
    assert_eq!(
        run(
            &t,
            &["bucket", "put", "site", ctx.join("files").to_str().unwrap()]
        )
        .code,
        0
    );
    assert_eq!(
        run(&t, &["bucket", "snapshot", "site", "-t", "site:snap"]).code,
        0
    );
    let list = run(&t, &["images", "--digests"]).stdout;
    let id_of = |tag: &str| -> String {
        list.lines()
            .find(|l| l.split_whitespace().take(2).collect::<Vec<_>>() == ["site", tag])
            .and_then(|l| l.split_whitespace().nth(3))
            .unwrap_or_else(|| panic!("no {tag} in {list}"))
            .to_string()
    };
    assert_eq!(id_of("snap"), id_of("built"));
}

#[test]
fn a_reload_reads_only_the_files_that_changed_and_a_size_cap_is_an_error_before_any_read() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let t = Tmp::new();
    let store = sitefile::store::Store::open(t.home()).unwrap();
    let b = Buckets::open(&store);
    b.create("big").unwrap();
    for i in 0..20 {
        b.put_file(
            "big",
            &["d".into(), format!("f{i}.txt")],
            &mut format!("file {i}").as_bytes(),
            0o644,
            100,
        )
        .unwrap();
    }
    let mut cache = BucketReadCache::new();
    let reads = || FILE_READS.load(Ordering::SeqCst);
    let r0 = reads();
    let t1 = b
        .load_tree("big", &[], Some(&mut cache), None, false)
        .unwrap();
    assert_eq!(reads() - r0, 20, "the first load reads every file");
    let r0 = reads();
    let t2 = b
        .load_tree("big", &[], Some(&mut cache), None, false)
        .unwrap();
    assert_eq!(reads() - r0, 0, "an unchanged bucket reads no file");
    for (p, n) in t1.entries() {
        assert!(
            std::sync::Arc::ptr_eq(&t2.get(p).unwrap().bytes, &n.bytes),
            "{p} is the same bytes, not a copy"
        );
    }
    b.put_file(
        "big",
        &["d".into(), "f3.txt".into()],
        &mut "changed!".as_bytes(),
        0o644,
        100,
    )
    .unwrap();
    let r0 = reads();
    let t3 = b
        .load_tree("big", &[], Some(&mut cache), None, false)
        .unwrap();
    assert_eq!(reads() - r0, 1, "one changed file, one read");
    assert_eq!(&t3.get("/d/f3.txt").unwrap().bytes[..], b"changed!");
    assert!(std::sync::Arc::ptr_eq(
        &t3.get("/d/f4.txt").unwrap().bytes,
        &t2.get("/d/f4.txt").unwrap().bytes
    ));
    let r0 = reads();
    let e = b.load_tree("big", &[], None, Some(10), false).unwrap_err();
    assert_eq!(e.code, ErrorCode::E_TOO_LARGE);
    assert!(
        e.message().starts_with("bucket:big holds ")
            && e.message()
                .ends_with(" bytes, more than the limit of 10 (--max-bytes raises it)"),
        "{}",
        e.message()
    );
    assert_eq!(
        reads() - r0,
        0,
        "nothing is read once the listing shows it is too big"
    );
}

#[test]
fn max_bytes_caps_serve_snapshot_and_restore() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/index.html", "0123456789");
    assert_eq!(run(&t, &["bucket", "snapshot", "b", "-t", "b:1"]).code, 0);
    let big = "error[E_TOO_LARGE]: bucket:b holds 10 bytes, more than the limit of 5 (--max-bytes raises it)\n";
    assert_eq!(
        run(
            &t,
            &["bucket", "snapshot", "b", "-t", "b:2", "--max-bytes", "5"]
        )
        .stderr,
        big
    );
    // (Detached servers are Unix-only; the load, and so the cap, is the same in the foreground.)
    assert_eq!(
        run_stdin(
            &t,
            &["serve", "--max-bytes", "5", "bucket:b", "--respond-stdin"],
            "[]"
        )
        .stderr,
        big
    );
    assert_eq!(
        run(&t, &["bucket", "restore", "b:1", "c", "--max-bytes", "5"]).stderr,
        "error[E_TOO_LARGE]: the image holds 10 bytes, more than the limit of 5 (--max-bytes raises it)\n"
    );
    assert_eq!(run(&t, &["serve", "--max-bytes", "5", "b:1"]).code, 2);
}

#[cfg(unix)]
#[test]
fn a_fifo_swapped_in_after_the_listing_cannot_hang_a_read() {
    let t = Tmp::new();
    let file = t.path().join("f");
    fs::write(&file, "x").unwrap();
    let st = sitefile::platform::lstat(&file).unwrap();
    fs::remove_file(&file).unwrap();
    assert!(Command::new("mkfifo")
        .arg(&file)
        .status()
        .unwrap()
        .success());
    let (tx, rx) = std::sync::mpsc::channel();
    let f2 = file.clone();
    std::thread::spawn(move || {
        let _ = tx.send(
            read_regular(&f2, &st, "'f'")
                .map(|_| ())
                .map_err(|e| e.message()),
        );
    });
    let got = rx
        .recv_timeout(Duration::from_secs(3))
        .expect("the read hung on a FIFO");
    assert!(got.is_err(), "{got:?}");
    run(&t, &["bucket", "create", "b"]);
    assert!(Command::new("mkfifo")
        .arg(t.home().join("buckets/b/pipe"))
        .status()
        .unwrap()
        .success());
    let r = run(&t, &["bucket", "ls", "b"]);
    assert!(
        r.stderr.starts_with(
            "error[E_UNSUPPORTED_FILE]: 'bucket:b/pipe' is not a regular file or directory"
        ),
        "{}",
        r.stderr
    );
}

fn vanish_b(p: &Path) {
    static ONCE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if p.file_name().is_some_and(|n| n == "vanishing-b") && !ONCE.swap(true, Ordering::SeqCst) {
        let _ = fs::remove_file(p);
    }
}

#[test]
fn a_file_that_vanishes_mid_read_is_looked_at_again_and_a_follower_retries_a_failed_reload() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let t = Tmp::new();
    let store = sitefile::store::Store::open(t.home()).unwrap();
    let b = Buckets::open(&store);
    b.create("v").unwrap();
    for n in ["vanishing-a", "vanishing-b", "vanishing-c"] {
        b.put_file("v", &[n.into()], &mut n.as_bytes(), 0o644, 100)
            .unwrap();
    }
    *BEFORE_READ.lock().unwrap() = Some(vanish_b);
    let tree = b.load_tree("v", &[], None, None, false).unwrap();
    *BEFORE_READ.lock().unwrap() = None;
    assert_eq!(
        tree.entries().map(|(p, _)| p.clone()).collect::<Vec<_>>(),
        ["/vanishing-a", "/vanishing-c"]
    );
    // The follower: a reload that fails is tried again without any change, and the error is reported once.
    let calls = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let errors = std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0));
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (c2, e2, s2, st2) = (calls.clone(), errors.clone(), stop.clone(), store.clone());
    let h = std::thread::spawn(move || {
        follow_bucket(
            &st2,
            "v",
            &s2,
            Duration::from_millis(20),
            Duration::from_millis(60),
            &mut || {
                if c2.fetch_add(1, Ordering::SeqCst) + 1 == 2 {
                    return Err(sitefile::error::SitefileError::plain(
                        ErrorCode::E_NOT_FOUND,
                        "a file vanished",
                    ));
                }
                Ok(())
            },
            &mut |_| {
                e2.fetch_add(1, Ordering::SeqCst);
            },
        )
    });
    std::thread::sleep(Duration::from_millis(100));
    fs::write(t.home().join("buckets/v/vanishing-a"), "changed").unwrap(); // a change: the second call, which fails
    let start = Instant::now();
    while calls.load(Ordering::SeqCst) < 3 && start.elapsed() < Duration::from_secs(5) {
        std::thread::sleep(Duration::from_millis(30));
    }
    stop.store(true, Ordering::SeqCst);
    h.join().unwrap();
    assert!(
        calls.load(Ordering::SeqCst) >= 3,
        "the failed reload was retried"
    );
    assert_eq!(errors.load(Ordering::SeqCst), 1);
}

// ---------------------------------------------------------------- round three: rm, sweep, flush, names, modes

static RM_CRASH_AT: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
fn rm_crash_here(p: &str) -> bool {
    RM_CRASH_AT.lock().map(|g| *g == p).unwrap_or(false)
}

#[test]
fn bucket_rm_cannot_resurrect_a_bucket_whatever_step_a_crash_stops_at() {
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    for point in ["rm-cleaned", "rm-displaced", "none"] {
        let t = Tmp::new();
        let store = sitefile::store::Store::open(t.home()).unwrap();
        let b = Buckets::open(&store);
        b.create("b").unwrap();
        put(&t, "b/f.txt", "NEW");
        let root = t.home().join("buckets");
        // The "no journal, bucket, leftover old" row, plus a journal and a staged tree of the bucket.
        fs::create_dir_all(root.join(".swap/b.old")).unwrap();
        fs::write(root.join(".swap/b.old/f.txt"), "OLD").unwrap();
        fs::write(root.join(".swap/b.json"), r#"{"token":"0123456789abcdef"}"#).unwrap();
        fs::create_dir_all(root.join(".staging/b.0123456789abcdef")).unwrap();
        *RM_CRASH_AT.lock().unwrap() = point.to_string();
        *sitefile::bucket::CRASH.lock().unwrap() = Some(rm_crash_here);
        let r = b.remove("b");
        *sitefile::bucket::CRASH.lock().unwrap() = None;
        if point == "none" {
            r.unwrap();
        } else {
            assert_eq!(
                r.unwrap_err().detail,
                sitefile::bucket::SWAP_CRASH,
                "{point}"
            );
        }
        run(&t, &["bucket", "ls"]);
        let created = run(&t, &["bucket", "create", "b"]);
        if created.code == 0 {
            assert_eq!(
                fs::read_dir(root.join("b")).unwrap().count(),
                0,
                "{point}: a new bucket is empty"
            );
        } else {
            assert!(
                created.stderr.contains("already exists"),
                "{point}: {}",
                created.stderr
            );
            assert_eq!(
                run(&t, &["bucket", "get", "b/f.txt"]).stdout,
                "NEW",
                "{point}: the intact bucket, not the displaced one"
            );
        }
        if let Ok(rd) = fs::read_dir(root.join("b")) {
            for e in rd.flatten() {
                assert_ne!(
                    fs::read_to_string(e.path()).unwrap_or_default(),
                    "OLD",
                    "{point}"
                );
            }
        }
    }
}

// (Unix only: Windows cannot open a directory to age it.)
#[cfg(unix)]
#[test]
fn the_sweep_never_takes_another_buckets_staged_tree() {
    let t = Tmp::new();
    run(&t, &["bucket", "create", "seed"]);
    let root = t.home().join("buckets");
    let token = "0123456789abcdef";
    fs::create_dir_all(root.join(".swap")).unwrap();
    fs::write(
        root.join(".swap/a.json"),
        format!(r#"{{"token":"{token}"}}"#),
    )
    .unwrap();
    fs::create_dir_all(root.join(format!(".staging/a.{token}"))).unwrap();
    fs::write(root.join(format!(".staging/a.{token}/f.txt")), "STAGED").unwrap();
    fs::create_dir_all(root.join(format!(".staging/c.{token}"))).unwrap();
    fs::create_dir_all(root.join(".staging/zombie.ffffffffffffffff")).unwrap();
    let old = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
    for e in fs::read_dir(root.join(".staging")).unwrap().flatten() {
        fs::File::open(e.path()).unwrap().set_modified(old).unwrap();
    }
    assert_eq!(run(&t, &["bucket", "create", "bb"]).code, 0);
    assert_eq!(
        run(&t, &["bucket", "get", "a/f.txt"]).stdout,
        "STAGED",
        "a rolled forward to its staged tree"
    );
    assert!(
        !root.join(format!(".staging/c.{token}")).exists(),
        "no journal names c, so its aged staged tree is swept"
    );
    assert!(
        !root.join(".staging/zombie.ffffffffffffffff").exists(),
        "an unowned aged staged tree is swept"
    );
    fs::create_dir_all(root.join(format!(".staging/d.{token}"))).unwrap();
    fs::write(root.join(format!(".staging/d.{token}/f.txt")), "D").unwrap();
    fs::write(
        root.join(".swap/d.json"),
        format!(r#"{{"token":"{token}"}}"#),
    )
    .unwrap();
    fs::File::open(root.join(format!(".staging/d.{token}")))
        .unwrap()
        .set_modified(old)
        .unwrap();
    assert_eq!(run(&t, &["bucket", "create", "ee"]).code, 0);
    assert_eq!(run(&t, &["bucket", "get", "d/f.txt"]).stdout, "D");
}

static FLUSH_FAIL: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());
fn flush_fails_here(p: &Path) -> bool {
    let fail = FLUSH_FAIL.lock().map(|g| g.clone()).unwrap_or_default();
    let base = p
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    match fail.as_str() {
        "staging" => base == ".staging",
        "swap" => base == ".swap",
        _ => base == "a.txt" && p.to_string_lossy().contains(".staging"),
    }
}

#[test]
fn a_failed_flush_stops_the_swap_before_its_first_rename_and_leaves_the_bucket_as_it_was() {
    use sitefile::tree::make_file;
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    for failing in ["staging", "swap", "file"] {
        let t = Tmp::new();
        let store = sitefile::store::Store::open(t.home()).unwrap();
        let b = Buckets::open(&store);
        b.create("b").unwrap();
        put(&t, "b/a.txt", "old");
        put(&t, "b/k.txt", "keep");
        let before = disk_state(&t, "b");
        let change = || sitefile::bucket::BucketChange {
            writes: vec![(
                "/a.txt".to_string(),
                make_file(b"new".to_vec(), "test", 0o644),
            )],
            delete_others: false,
        };
        *FLUSH_FAIL.lock().unwrap() = failing.to_string();
        *sitefile::bucket::FLUSH.lock().unwrap() = Some(flush_fails_here);
        let r = b.apply("b", &change(), true, true);
        *sitefile::bucket::FLUSH.lock().unwrap() = None;
        assert!(r.unwrap_err().message().contains("EIO"), "{failing}");
        assert_eq!(
            disk_state(&t, "b"),
            before,
            "{failing}: the bucket is as it was"
        );
        assert_eq!(
            fs::read_dir(t.home().join("buckets/.swap"))
                .map(|d| d.count())
                .unwrap_or(0),
            0,
            "{failing}: no journal, no displaced tree"
        );
        let staged = fs::read_dir(t.home().join("buckets/.staging"))
            .map(|d| {
                d.flatten()
                    .filter(|e| e.file_name().to_string_lossy().starts_with("b."))
                    .count()
            })
            .unwrap_or(0);
        assert_eq!(staged, 0, "{failing}: no staged tree");
        b.apply("b", &change(), true, true).unwrap();
        assert_eq!(run(&t, &["bucket", "get", "b/a.txt"]).stdout, "new");
    }
}

#[cfg(unix)]
#[test]
fn the_journal_is_private_and_the_staged_tree_is_named_for_its_bucket() {
    use std::os::unix::fs::PermissionsExt;
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let t = Tmp::new();
    run(&t, &["bucket", "create", "b"]);
    put(&t, "b/a.txt", "old");
    let src = t.path().join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("a.txt"), "new").unwrap();
    crash_at(&t.home(), "swap-journal", &src);
    let j = t.home().join("buckets/.swap/b.json");
    assert_eq!(
        fs::metadata(&j).unwrap().permissions().mode() & 0o777,
        0o600
    );
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(&j).unwrap()).unwrap();
    let token = v["token"].as_str().unwrap().to_string();
    assert!(
        token.len() == 32 && token.bytes().all(|b| b.is_ascii_hexdigit()),
        "{token}"
    );
    let names: Vec<String> = fs::read_dir(t.home().join("buckets/.staging"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, [format!("b.{token}")]);
}

// ---------------------------------------------------------------- round four: one bad entry must not block the store

#[cfg(unix)]
fn not_root() -> bool {
    // SAFETY: getuid has no preconditions.
    unsafe { libc::getuid() != 0 }
}

#[cfg(unix)]
#[test]
fn an_undeletable_scratch_entry_is_warned_about_once_and_does_not_stop_create_or_put() {
    use std::os::unix::fs::PermissionsExt;
    if !not_root() {
        return;
    }
    let t = Tmp::new();
    assert_eq!(run(&t, &["bucket", "create", "one"]).code, 0);
    let root = t.home().join("buckets");
    let stuck = [
        root.join(".tmp/abcdef0123456789"),
        root.join(".staging/zombie.ffffffffffffffff"),
    ];
    let old = std::time::SystemTime::now() - Duration::from_secs(2 * 3600);
    for d in &stuck {
        fs::create_dir_all(d).unwrap();
        fs::write(d.join("x"), "x").unwrap();
        fs::File::open(d).unwrap().set_modified(old).unwrap();
        fs::set_permissions(d, fs::Permissions::from_mode(0o500)).unwrap();
    }
    let r = run(&t, &["bucket", "create", "two"]);
    let restore = || {
        for d in &stuck {
            let _ = fs::set_permissions(d, fs::Permissions::from_mode(0o700));
        }
    };
    let ok = r.code == 0
        && stuck.iter().all(|d| {
            r.stderr.contains(&format!(
                "warning: cannot remove the old scratch entry '{}': ",
                d.display()
            ))
        })
        && r.stderr
            .lines()
            .filter(|l| l.starts_with("warning:"))
            .count()
            == 2;
    let p = run_stdin(&t, &["bucket", "put", "one/f.txt"], "x");
    restore();
    assert!(ok, "{} {}", r.code, r.stderr);
    assert_eq!(p.code, 0, "{}", p.stderr);
}

#[test]
fn ls_reports_a_swap_entry_it_cannot_use_as_a_problem_of_that_entry_and_lists_the_rest() {
    let t = Tmp::new();
    assert_eq!(run(&t, &["bucket", "create", "good"]).code, 0);
    let swap = t.home().join("buckets/.swap");
    fs::create_dir_all(&swap).unwrap();
    let long = "x".repeat(70);
    fs::write(swap.join(format!("{long}.json")), "{}").unwrap();
    fs::write(swap.join(format!("{long}.old")), "").unwrap();
    let r = run(&t, &["bucket", "ls", "--json"]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    let list: serde_json::Value = serde_json::from_str(&r.stdout).unwrap();
    let list = list.as_array().unwrap();
    assert!(list
        .iter()
        .any(|b| b["name"] == "good" && b.get("problem").is_none_or(|p| p.is_null())));
    let bad: Vec<_> = list
        .iter()
        .filter(|b| b.get("problem").is_some_and(|p| !p.is_null()))
        .collect();
    assert_eq!(bad.len(), 2, "{}", r.stdout);
    assert!(bad[0]["problem"]
        .as_str()
        .unwrap()
        .contains("does not name a bucket: remove it by hand from "));
    assert_eq!(run(&t, &["bucket", "ls"]).code, 0);
}

#[cfg(unix)]
#[test]
fn ls_lists_the_others_when_the_recovery_of_one_bucket_fails() {
    use std::os::unix::fs::PermissionsExt;
    if !not_root() {
        return;
    }
    let t = Tmp::new();
    assert_eq!(run(&t, &["bucket", "create", "good"]).code, 0);
    let root = t.home().join("buckets");
    fs::create_dir_all(root.join(".swap/a.old")).unwrap();
    fs::write(root.join(".swap/a.old/f.txt"), "A").unwrap();
    fs::set_permissions(&root, fs::Permissions::from_mode(0o500)).unwrap();
    let r = run(&t, &["bucket", "ls", "--json"]);
    fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
    assert_eq!(r.code, 0, "{}", r.stderr);
    let list: serde_json::Value = serde_json::from_str(&r.stdout).unwrap();
    let list = list.as_array().unwrap();
    assert!(list.iter().any(|b| b["name"] == "good"));
    let a = list.iter().find(|b| b["name"] == "a").expect("a is listed");
    assert!(a["problem"]
        .as_str()
        .unwrap()
        .starts_with("bucket 'a' cannot be recovered from an interrupted swap: "));
    assert_eq!(run(&t, &["bucket", "get", "a/f.txt"]).stdout, "A");
}

#[cfg(unix)]
#[test]
fn rm_removes_a_planted_link_never_its_target_so_the_name_is_usable_again() {
    let t = Tmp::new();
    assert_eq!(run(&t, &["bucket", "create", "b"]).code, 0);
    let outside = t.path().join("outside");
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("keep.txt"), "KEEP").unwrap();
    fs::remove_dir_all(t.home().join("buckets/b")).unwrap();
    std::os::unix::fs::symlink(&outside, t.home().join("buckets/b")).unwrap();
    assert_eq!(run(&t, &["bucket", "get", "b/keep.txt"]).code, 1);
    let r = run(&t, &["bucket", "rm", "b"]);
    assert_eq!(r.code, 0, "{}", r.stderr);
    assert_eq!(
        r.stdout,
        "Removed bucket b (a link; what it pointed at was not touched)\n"
    );
    assert_eq!(
        fs::read_to_string(outside.join("keep.txt")).unwrap(),
        "KEEP"
    );
    assert_eq!(run(&t, &["bucket", "create", "b"]).code, 0);
    assert_eq!(fs::read_dir(t.home().join("buckets/b")).unwrap().count(), 0);
}

#[cfg(unix)]
#[test]
fn rm_f_warns_before_it_removes_and_a_late_failure_says_the_bucket_is_removed_and_what_is_left_where(
) {
    use std::os::unix::fs::PermissionsExt;
    if !not_root() {
        return;
    }
    let t = Tmp::new();
    assert_eq!(run(&t, &["bucket", "create", "b"]).code, 0);
    put(&t, "b/d/x.txt", "x");
    let s = run(&t, &["serve", "-d", "--name", "web", "bucket:b"]);
    assert_eq!(s.code, 0, "{}", s.stderr);
    let inner = t.home().join("buckets/b/d");
    fs::set_permissions(&inner, fs::Permissions::from_mode(0o500)).unwrap();
    let r = run(&t, &["bucket", "rm", "-f", "b"]);
    let tmp = t.home().join("buckets/.tmp");
    let left_dirs: Vec<PathBuf> = fs::read_dir(&tmp)
        .map(|d| d.flatten().map(|e| e.path()).collect())
        .unwrap_or_default();
    for l in &left_dirs {
        let _ = fs::set_permissions(l.join("d"), fs::Permissions::from_mode(0o700));
    }
    assert_eq!(r.code, 1, "{}", r.stderr);
    let lines: Vec<&str> = r.stderr.lines().collect();
    assert!(
        lines[0].starts_with("warning: web (")
            && lines[0].contains("serves bucket 'b': it keeps its last copy"),
        "the warning comes first: {}",
        r.stderr
    );
    assert!(
        lines[1].contains("bucket 'b' IS removed, but its files are left in '")
            && lines[1].contains("(delete that directory by hand"),
        "{}",
        r.stderr
    );
    assert!(!t.home().join("buckets/b").exists());
    assert_eq!(left_dirs.len(), 1);
    assert_eq!(run(&t, &["bucket", "create", "again"]).code, 0);
}

static STAGED_MODES: std::sync::Mutex<Vec<(PathBuf, u32)>> = std::sync::Mutex::new(Vec::new());
fn record_staged_mode(p: &Path) -> bool {
    let staged = p.to_string_lossy().contains("/.staging/") && p.is_file();
    if staged {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Ok(m) = fs::metadata(p) {
                STAGED_MODES
                    .lock()
                    .unwrap()
                    .push((p.to_path_buf(), m.permissions().mode() & 0o777));
            }
        }
    }
    false
}

#[cfg(unix)]
#[test]
fn a_staged_file_is_flushed_before_it_gets_its_final_mode() {
    use sitefile::tree::make_file;
    use std::os::unix::fs::PermissionsExt;
    let _lib = LIB.lock().unwrap_or_else(|e| e.into_inner());
    let t = Tmp::new();
    let store = sitefile::store::Store::open(t.home()).unwrap();
    let b = Buckets::open(&store);
    b.create("b").unwrap();
    put(&t, "b/keep.txt", "k");
    fs::set_permissions(
        t.home().join("buckets/b/keep.txt"),
        fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    STAGED_MODES.lock().unwrap().clear();
    *sitefile::bucket::FLUSH.lock().unwrap() = Some(record_staged_mode);
    let r = b.apply(
        "b",
        &sitefile::bucket::BucketChange {
            writes: vec![(
                "/new.txt".to_string(),
                make_file(b"n".to_vec(), "test", 0o755),
            )],
            delete_others: false,
        },
        true,
        true,
    );
    *sitefile::bucket::FLUSH.lock().unwrap() = None;
    r.unwrap();
    let modes = STAGED_MODES.lock().unwrap().clone();
    assert_eq!(modes.len(), 2, "one flush per staged file: {modes:?}");
    for (p, m) in modes {
        assert_eq!(
            m,
            0o600,
            "{} was flushed before its final mode",
            p.display()
        );
    }
    let mode = |n: &str| {
        fs::metadata(t.home().join("buckets/b").join(n))
            .unwrap()
            .permissions()
            .mode()
            & 0o777
    };
    assert_eq!(mode("new.txt"), 0o755);
    assert_eq!(mode("keep.txt"), 0o755);
}
