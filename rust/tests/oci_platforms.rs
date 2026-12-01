//! Multi-platform images (johnhenry/sitefile#342) as seen from the binary: what a build with no list, or
//! one platform, produces is what it always was (digests written by the code before the feature), and
//! `--platform` is only checked where an image needs it.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU32, Ordering};

const BIN: &str = env!("CARGO_BIN_EXE_sitefile");

struct Tmp(PathBuf);
impl Tmp {
    fn new() -> Tmp {
        static N: AtomicU32 = AtomicU32::new(0);
        let p = std::env::temp_dir().join(format!(
            "sitefile-platforms-rs-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        Tmp(p)
    }
    fn path(&self) -> &Path {
        &self.0
    }
}
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .to_path_buf()
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for e in fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let t = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &t);
        } else {
            fs::copy(e.path(), &t).unwrap();
        }
    }
}

struct Out {
    code: i32,
    stdout: String,
    stderr: String,
}

fn sitefile(home: &Path, args: &[&str]) -> Out {
    let o = Command::new(BIN)
        .args(args)
        .current_dir(repo_root())
        .env("SITEFILE_HOME", home)
        .output()
        .expect("run sitefile");
    Out {
        code: o.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&o.stdout).into(),
        stderr: String::from_utf8_lossy(&o.stderr).into(),
    }
}

/// A copy of examples/hello (so its `dist` is not written into the repository).
fn hello(work: &Tmp) -> PathBuf {
    let ctx = work.path().join("hello");
    copy_dir(&repo_root().join("examples").join("hello"), &ctx);
    ctx
}

/// The image ID (the store's only index.json entry), its config digest and its first layer digest.
fn stored_digests(home: &Path) -> (String, String, String) {
    let idx: serde_json::Value =
        serde_json::from_slice(&fs::read(home.join("index.json")).unwrap()).unwrap();
    let id = idx["manifests"][0]["digest"].as_str().unwrap().to_string();
    let m: serde_json::Value =
        serde_json::from_slice(&fs::read(home.join("blobs/sha256").join(&id[7..])).unwrap())
            .unwrap();
    (
        id,
        m["config"]["digest"].as_str().unwrap().to_string(),
        m["layers"][0]["digest"].as_str().unwrap().to_string(),
    )
}

// Digests written by the code BEFORE multi-platform images: `sitefile build examples/hello -t g:1 [--platform ...]`
// from a build of main at 9241a041090ca2d4d33a63303b40104a988b1fb0 (without this feature), read from the store.
// The same literals are pinned in test/oci-platforms.test.ts. The image ID is the manifest digest.
const AMD64: (&str, &str, &str) = (
    "sha256:a1adeab471530af48aa80ce6db9fee39f8444df05aa6f94cdca331ad6b702bfc",
    "sha256:cd62faae48a577663cfbf66084d764f675146d126c0b8b9e2a81308889011d8f",
    "sha256:6eb7b522923cd11c5db5423a963d02a9550f561863ba31df5c5e027fd5658148",
);
const ARM64: (&str, &str, &str) = (
    "sha256:192c2bbfdc944c9c3c5e29354c492624b8c286f352eadda5b1872889ffea863e",
    "sha256:07cbc5e24ad5fb37f86ab61601a02ff8c0f9174661319e0b1d87d0509f5ba69e",
    "sha256:6eb7b522923cd11c5db5423a963d02a9550f561863ba31df5c5e027fd5658148",
);

#[test]
fn golden_hello_keeps_the_digests_it_had_before_multi_platform_images() {
    let cases: [(&[&str], (&str, &str, &str)); 3] = [
        (&[], AMD64),
        (&["--platform", "linux/amd64"], AMD64),
        (&["--platform", "linux/arm64"], ARM64),
    ];
    for (extra, want) in cases {
        let work = Tmp::new();
        let ctx = hello(&work);
        let home = work.path().join(".home");
        let mut args = vec!["build", ctx.to_str().unwrap(), "-t", "g:1"];
        args.extend_from_slice(extra);
        let r = sitefile(&home, &args);
        assert_eq!(r.code, 0, "{}", r.stderr);
        let (id, config, layer) = stored_digests(&home);
        assert_eq!(
            (id.as_str(), config.as_str(), layer.as_str()),
            want,
            "build {extra:?}"
        );
    }
}

#[test]
fn platform_is_checked_only_where_an_image_needs_it() {
    let work = Tmp::new();
    let ctx = hello(&work);
    let home = work.path().join(".home");
    // a directory export has no image: the flag is ignored, as it always was
    let ok = sitefile(
        &home,
        &["build", ctx.to_str().unwrap(), "--platform", "bogus"],
    );
    assert_eq!(ok.code, 0, "{}", ok.stderr);
    assert!(ctx.join("dist/index.html").is_file());
    // wherever an image is made it is still a usage error
    let bad = sitefile(
        &home,
        &[
            "build",
            ctx.to_str().unwrap(),
            "-t",
            "x:1",
            "--platform",
            "bogus",
        ],
    );
    assert_eq!(bad.code, 2, "{}", bad.stderr);
    assert!(
        bad.stderr.contains("platform must be os/arch"),
        "{}",
        bad.stderr
    );
}

#[test]
fn image_diff_works_on_an_index_image() {
    let work = Tmp::new();
    let ctx = hello(&work);
    let home = work.path().join(".home");
    let both = "linux/amd64,linux/arm64";
    let ctx_s = ctx.to_str().unwrap();
    assert_eq!(
        sitefile(&home, &["build", ctx_s, "-t", "a:1", "--platform", both]).code,
        0
    );
    fs::write(ctx.join("public/extra.txt"), "extra").unwrap();
    fs::write(ctx.join("public/style.css"), "body{margin:2px}").unwrap();
    assert_eq!(
        sitefile(&home, &["build", ctx_s, "-t", "b:1", "--platform", both]).code,
        0
    );
    let d = sitefile(&home, &["image", "diff", "a:1", "b:1"]);
    assert_eq!(d.code, 0, "{}", d.stderr);
    assert_eq!(
        d.stdout.trim().lines().collect::<Vec<_>>(),
        ["A /extra.txt", "C /style.css"]
    );
    // an index image and the single-platform image of the same files do not differ
    assert_eq!(sitefile(&home, &["build", ctx_s, "-t", "c:1"]).code, 0);
    let same = sitefile(&home, &["image", "diff", "b:1", "c:1"]);
    assert_eq!(same.code, 0, "{}", same.stderr);
    assert_eq!(same.stdout.trim(), "");
}
