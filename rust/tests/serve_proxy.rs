//! serve's proxy rules and `--proxy` routes (issue #172), through the
//! library's request handler against a small upstream (the same checks as
//! test/serve-proxy.test.ts).

use sitefile::resources::network::NetworkSettings;
use sitefile::resources::types::DEFAULT_FETCH_POLICY;
use sitefile::server::{
    check_options, handle_request, handle_site_request, ServeProxy, SiteServerOptions,
};
use sitefile::tree::{make_file, Tree};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};

/// An upstream that records each request line and its headers and answers 201 with the path
/// (302 for paths containing "moved").
fn upstream() -> (String, Arc<Mutex<Vec<(String, Vec<String>)>>>) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", l.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<(String, Vec<String>)>>> = Arc::default();
    let s = seen.clone();
    std::thread::spawn(move || {
        for stream in l.incoming() {
            let mut stream = stream.unwrap();
            let mut r = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            r.read_line(&mut line).unwrap();
            let mut headers = Vec::new();
            loop {
                let mut h = String::new();
                r.read_line(&mut h).unwrap();
                if h.trim().is_empty() {
                    break;
                }
                headers.push(h.trim().to_ascii_lowercase());
            }
            let path = line.split(' ').nth(1).unwrap_or("").to_string();
            s.lock().unwrap().push((line.trim().to_string(), headers));
            let reply = if path.contains("big") {
                format!("HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\nconnection: close\r\ncontent-length: 2000\r\n\r\n{}", "x".repeat(2000))
            } else if path.contains("nocontent") {
                "HTTP/1.1 204 No Content\r\ncontent-length: 3\r\nconnection: close\r\n\r\nabc"
                    .to_string()
            } else if path.contains("notmod") {
                "HTTP/1.1 304 Not Modified\r\ncontent-length: 3\r\nconnection: close\r\n\r\nabc"
                    .to_string()
            } else if path.contains("moved") {
                "HTTP/1.1 302 Found\r\nlocation: /elsewhere\r\ncontent-length: 0\r\nconnection: close\r\n\r\n".to_string()
            } else {
                let body = format!("{{\"url\":\"{path}\"}}");
                format!("HTTP/1.1 201 Created\r\ncontent-type: application/json\r\nset-cookie: a=1\r\nset-cookie: b=2\r\nx-up: yes\r\nx-sitefile-server: forged\r\nx-sitefile-proof: abab\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len())
            };
            let _ = stream.write_all(reply.as_bytes());
        }
    });
    (origin, seen)
}

fn proxy(routes: Vec<(String, String)>, allow: &[&str]) -> ServeProxy {
    let mut policy = DEFAULT_FETCH_POLICY;
    policy.allow_http = true;
    policy.allow_private_network = true;
    policy.network = NetworkSettings {
        strict: true,
        allow_hosts: allow.iter().map(|s| s.to_string()).collect(),
        ..NetworkSettings::NONE
    };
    ServeProxy { routes, policy }
}

fn tree(files: &[(&str, &str)]) -> Tree {
    Tree::from_files(
        files
            .iter()
            .map(|(p, c)| (p.to_string(), make_file(c.as_bytes().to_vec(), "t", 0o644))),
    )
    .unwrap()
}

fn req(headers: &[(&str, &str)]) -> HashMap<String, String> {
    headers
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

#[test]
fn routes_forward_the_path_and_query_without_credentials() {
    let (origin, seen) = upstream();
    let options = SiteServerOptions {
        proxy: Some(proxy(
            vec![("/api".into(), format!("{origin}/v1"))],
            &["127.0.0.1"],
        )),
        server_id: Some("abcdef012345".into()),
        ..Default::default()
    };
    let t = tree(&[("/index.html", "home")]);
    let h = req(&[
        ("cookie", "secret=1"),
        ("authorization", "Bearer x"),
        ("accept", "text/plain"),
    ]);
    let r = handle_request(&t, &options, "GET", "/api/a%20b/c?q=1", &h);
    assert_eq!(r.status, 201);
    assert_eq!(
        String::from_utf8_lossy(&r.body),
        r#"{"url":"/v1/a%20b/c?q=1"}"#
    );
    let cookies: Vec<&str> = r
        .headers
        .iter()
        .filter(|(k, _)| k == "set-cookie")
        .map(|(_, v)| v.as_str())
        .collect();
    assert_eq!(cookies, ["a=1", "b=2"]);
    assert!(!r.headers.iter().any(|(k, _)| k == "connection"));
    // The upstream can't speak for this server's identity.
    let ids: Vec<&str> = r
        .headers
        .iter()
        .filter(|(k, _)| k == "x-sitefile-server")
        .map(|(_, v)| v.as_str())
        .collect();
    assert_eq!(ids, ["abcdef012345"]);
    assert_eq!(r.header("x-sitefile-proof"), None);
    let (_, sent) = seen.lock().unwrap().last().cloned().unwrap();
    assert!(sent.iter().any(|l| l == "accept: text/plain"));
    assert!(!sent
        .iter()
        .any(|l| l.starts_with("cookie:") || l.starts_with("authorization:")));
    let moved = handle_request(&t, &options, "GET", "/api/moved", &h);
    assert_eq!(
        (moved.status, moved.header("location")),
        (302, Some("/elsewhere"))
    );
    let head = handle_request(&t, &options, "HEAD", "/api/x", &h);
    assert_eq!((head.status, head.body.len()), (201, 0));
    assert!(seen
        .lock()
        .unwrap()
        .last()
        .unwrap()
        .0
        .starts_with("HEAD /v1/x "));
}

#[test]
fn redirect_rules_need_an_allowed_host_and_yield_to_files() {
    let (origin, _) = upstream();
    let port = origin.rsplit(':').next().unwrap().to_string();
    let rules = format!("/api/* {origin}/r/:splat 200\n/f/* {origin}/f/:splat 200\n/other/* http://localhost:{port}/:splat 200\n");
    let t = tree(&[
        ("/index.html", "home"),
        ("/f/x", "file"),
        ("/_redirects", &rules),
    ]);
    let options = SiteServerOptions {
        proxy: Some(proxy(vec![], &["127.0.0.1"])),
        ..Default::default()
    };
    let h = req(&[]);
    let r = handle_request(&t, &options, "GET", "/api/z?k=v", &h);
    assert_eq!(String::from_utf8_lossy(&r.body), r#"{"url":"/r/z?k=v"}"#);
    assert_eq!(
        handle_request(&t, &options, "GET", "/f/x", &h).body,
        b"file"
    );
    let refused = handle_request(&t, &options, "GET", "/other/z", &h);
    assert_eq!(refused.status, 502);
    let text = String::from_utf8_lossy(&refused.body).to_string();
    assert!(
        text.starts_with(
            "502 Bad Gateway: error[E_HOST_BLOCKED]: refusing to connect to localhost:"
        ),
        "{text}"
    );
    assert!(text.ends_with("add --allow-hosts localhost\n"), "{text}");
    // No proxy settings (a detached server): refused.
    let bare = handle_request(&t, &SiteServerOptions::default(), "GET", "/api/z", &h);
    assert_eq!(bare.status, 502);
}

#[test]
fn auth_covers_proxied_paths_and_compress_leaves_them_alone() {
    use sitefile::serve_auth::{make_verifier, AuthEntry, BasicAuth};
    let (origin, seen) = upstream();
    let rules = format!("/rule/* {origin}/r/:splat 200\n");
    let t = tree(&[("/index.html", "home"), ("/_redirects", &rules)]);
    let options = SiteServerOptions {
        auth: Some(Arc::new(BasicAuth::new(vec![AuthEntry {
            user: "u".into(),
            verifier: make_verifier("pw", None, 1000),
        }]))),
        compress: true,
        proxy: Some(proxy(vec![("/api".into(), origin.clone())], &["127.0.0.1"])),
        ..Default::default()
    };
    for p in ["/api/x", "/rule/x"] {
        let denied = handle_request(&t, &options, "GET", p, &req(&[]));
        assert_eq!(denied.status, 401, "{p}");
        assert!(denied
            .header("www-authenticate")
            .is_some_and(|v| v.starts_with("Basic ")));
    }
    assert!(
        seen.lock().unwrap().is_empty(),
        "nothing reached the upstream"
    );
    let ok = req(&[
        ("authorization", "Basic dTpwdw=="),
        ("accept-encoding", "gzip"),
    ]);
    for (p, url) in [("/api/x", "/x"), ("/rule/x", "/r/x")] {
        let r = handle_request(&t, &options, "GET", p, &ok);
        assert_eq!(
            String::from_utf8_lossy(&r.body),
            format!("{{\"url\":\"{url}\"}}"),
            "{p}"
        );
        let (_, sent) = seen.lock().unwrap().last().cloned().unwrap();
        assert!(!sent.iter().any(|l| l.starts_with("authorization:")));
    }
    // A large compressible upstream body is passed on as it came, not gzipped here.
    let big = handle_request(&t, &options, "GET", "/api/big", &ok);
    assert_eq!(big.status, 200);
    assert_eq!(big.header("content-encoding"), None);
    assert_eq!(big.body, "x".repeat(2000).into_bytes());
}

const PROXY_FAILED: &str = "502 Bad Gateway: the request could not be proxied\n";

#[test]
fn the_library_handler_answers_a_failed_proxy_request_with_a_fixed_message_and_no_redirects_or_cookies(
) {
    let (origin, _) = upstream();
    let rules = format!("/api/* {origin}/r/:splat 200\n/other/* http://localhost:1/:splat 200\n");
    let t = tree(&[("/index.html", "home"), ("/_redirects", &rules)]);
    let options = SiteServerOptions {
        proxy: Some(proxy(vec![("/p".into(), origin.clone())], &["127.0.0.1"])),
        ..Default::default()
    };
    let h = req(&[]);
    // a refusal says nothing about why (the command-line server's adapter names the flag to add)
    let refused = handle_site_request(&t, &options, "GET", "/other/z", &h);
    assert_eq!(refused.status, 502);
    assert_eq!(String::from_utf8_lossy(&refused.body), PROXY_FAILED);
    let operator = handle_request(&t, &options, "GET", "/other/z", &h);
    assert!(String::from_utf8_lossy(&operator.body).contains("E_HOST_BLOCKED"));
    // an upstream redirect is an upstream error here, and passed on by the adapter
    let moved = handle_site_request(&t, &options, "GET", "/p/moved", &h);
    assert_eq!(moved.status, 502);
    assert_eq!(moved.header("location"), None);
    assert_eq!(String::from_utf8_lossy(&moved.body), PROXY_FAILED);
    assert_eq!(
        handle_request(&t, &options, "GET", "/p/moved", &h).status,
        302
    );
    // the upstream's cookies are not set on this origin by the library; the adapter passes them on
    let ok = handle_site_request(&t, &options, "GET", "/p/x", &h);
    assert_eq!(ok.status, 201);
    assert!(!ok.headers.iter().any(|(k, _)| k == "set-cookie"));
    assert_eq!(ok.header("x-up"), Some("yes"));
    assert!(handle_request(&t, &options, "GET", "/p/x", &h)
        .headers
        .iter()
        .any(|(k, _)| k == "set-cookie"));
    // no proxy at all: every rule is the same fixed 502
    let none = handle_site_request(&t, &SiteServerOptions::default(), "GET", "/api/z", &h);
    assert_eq!(
        (none.status, String::from_utf8_lossy(&none.body).to_string()),
        (502, PROXY_FAILED.to_string())
    );
}

#[test]
fn the_default_policy_never_connects_to_a_loopback_or_link_local_target() {
    // a rule to a listener on this machine, and to the cloud metadata address: neither is connected to
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    l.set_nonblocking(true).unwrap();
    let port = l.local_addr().unwrap().port();
    let rules = format!(
        "/a http://127.0.0.1:{port}/ 200\n/b https://127.0.0.1:{port}/ 200\n/c http://169.254.169.254/latest 200\n"
    );
    let t = tree(&[("/index.html", "home"), ("/_redirects", &rules)]);
    let with_policy = SiteServerOptions {
        proxy: Some(ServeProxy {
            routes: vec![],
            policy: DEFAULT_FETCH_POLICY,
        }),
        ..Default::default()
    };
    for options in [SiteServerOptions::default(), with_policy] {
        for p in ["/a", "/b", "/c"] {
            let r = handle_site_request(&t, &options, "GET", p, &req(&[]));
            assert_eq!(r.status, 502, "{p}");
            assert_eq!(String::from_utf8_lossy(&r.body), PROXY_FAILED, "{p}");
        }
    }
    assert!(l.accept().is_err(), "a connection reached the listener");
}

#[test]
fn an_upstream_204_or_304_that_names_a_body_is_answered_without_one_not_a_crash() {
    // The HTTP client drops a body the status cannot have (RFC 9110), so the handler never sees one: it answers the status
    // with no body (the TypeScript handler's injected fetch can hand over bytes with such a status, which it answers 502).
    let (origin, _) = upstream();
    let t = tree(&[("/index.html", "home")]);
    let options = SiteServerOptions {
        proxy: Some(proxy(vec![("/p".into(), origin)], &["127.0.0.1"])),
        ..Default::default()
    };
    for (p, status) in [("/p/nocontent", 204), ("/p/notmod", 304)] {
        for r in [
            handle_site_request(&t, &options, "GET", p, &req(&[])),
            handle_request(&t, &options, "GET", p, &req(&[])),
        ] {
            assert_eq!(r.status, status, "{p}");
            assert!(r.body.is_empty(), "{p}");
        }
    }
}

#[test]
fn a_base_or_rewrite_base_that_cannot_be_normalized_is_refused_at_construction() {
    let bad = SiteServerOptions {
        base: Some(Arc::new(|| Some("/a/../b".to_string()))),
        ..Default::default()
    };
    assert!(check_options(&bad).is_err());
    let ok = SiteServerOptions {
        base: Some(Arc::new(|| Some("secret".to_string()))),
        rewrite_base: Some(Arc::new(|| Some("https://example.com/blog/".to_string()))),
        ..Default::default()
    };
    assert!(check_options(&ok).is_ok());
    let rewrite = SiteServerOptions {
        rewrite_base: Some(Arc::new(|| Some("example.com".to_string()))),
        ..Default::default()
    };
    assert!(check_options(&rewrite).is_err());
}
