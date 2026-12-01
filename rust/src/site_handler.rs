//! The site handler: a request's parts in, a response out, with no listener (#339; port of
//! `src/site-handler.ts` and `src/serve-stdio.ts`).
//!
//! The request handling itself is [`crate::server::respond`], which `serve`'s listener calls for
//! every GET and HEAD; this module is the way in for a host that has no socket (an embedder with
//! its own transport, `serve --stdio`, tests). It never opens, binds or accepts anything. The one
//! thing that does I/O is a proxied request (`_redirects` status 200 to a URL, `--proxy`), and
//! only under [`SiteServerOptions::proxy`].
//!
//! What stays with the listener ([`crate::server::listen_shared`]): client address rules
//! (`--allow-ip`, `--deny-ip`, the connection limit), the access log, `103 Early Hints`,
//! throttling, TLS, and the live-reload event stream, console and `--sync` endpoints.

pub use crate::server::{
    handle_request, respond, Response, SiteContent, SiteRules, SiteServerOptions,
};
use crate::tree::Tree;
use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex};

/// What a line that is not a request is answered with (`serve --stdio`).
pub const STDIO_BAD_REQUEST: &str = r#"{"error":"not a request"}"#;

/// A tree, its parsed `_redirects` and `_headers`, and the options: answers requests.
///
/// ```no_run
/// # use sitefile::site_handler::SiteHandler;
/// # use sitefile::tree::Tree;
/// # use std::{collections::HashMap, sync::Arc};
/// # let tree: Tree = unimplemented!();
/// let handler = SiteHandler::new(Arc::new(tree), Default::default());
/// let res = handler.handle("GET", "/about", &HashMap::new());
/// assert_eq!(res.status, 200);
/// ```
pub struct SiteHandler {
    site: Mutex<(Arc<Tree>, Arc<SiteRules>)>,
    options: SiteServerOptions,
}

impl SiteHandler {
    pub fn new(tree: Arc<Tree>, options: SiteServerOptions) -> SiteHandler {
        let rules = Arc::new(SiteRules::from_tree_with(&tree, options.content.as_deref()));
        SiteHandler {
            site: Mutex::new((tree, rules)),
            options,
        }
    }

    fn current(&self) -> (Arc<Tree>, Arc<SiteRules>) {
        match self.site.lock() {
            Ok(g) => g.clone(),
            Err(p) => p.into_inner().clone(),
        }
    }

    /// Serve another tree from the next request on (its rules are parsed here, once).
    pub fn set_tree(&self, tree: Arc<Tree>) {
        let rules = Arc::new(SiteRules::from_tree_with(
            &tree,
            self.options.content.as_deref(),
        ));
        let next = (tree, rules);
        match self.site.lock() {
            Ok(mut g) => *g = next,
            Err(p) => *p.into_inner() = next,
        }
    }

    pub fn options(&self) -> &SiteServerOptions {
        &self.options
    }

    /// Answer one request. `target` is the request target (origin or absolute form); `headers`
    /// are lowercase names, repeated ones joined with `, `. Request bodies are never read.
    pub fn handle(
        &self,
        method: &str,
        target: &str,
        headers: &HashMap<String, String>,
    ) -> Response {
        let (tree, rules) = self.current();
        respond(&tree, &rules, &self.options, method, target, headers)
    }

    /// `serve --stdio`: the response line for a request line ([`parse_stdio_request`],
    /// [`stdio_response_line`]); [`STDIO_BAD_REQUEST`] for a line that is not a request.
    pub fn answer_line(&self, line: &str) -> String {
        match parse_stdio_request(line) {
            Some((method, target, headers)) => {
                stdio_response_line(&self.handle(&method, &target, &headers))
            }
            None => STDIO_BAD_REQUEST.to_string(),
        }
    }
}

/// A request line: a JSON object `{"method"?, "target", "headers"?}`. `method` (default `GET`)
/// is printable ASCII without spaces; `target` is a non-empty string; `headers` maps names
/// (lowercased here) to string values. `None` for anything else.
pub fn parse_stdio_request(line: &str) -> Option<(String, String, HashMap<String, String>)> {
    let v: serde_json::Value = serde_json::from_str(line).ok()?;
    let o = v.as_object()?;
    let method = match o.get("method") {
        None | Some(serde_json::Value::Null) => "GET".to_string(),
        Some(serde_json::Value::String(m)) => m.clone(),
        Some(_) => return None,
    };
    if method.is_empty() || !method.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return None;
    }
    let target = o.get("target")?.as_str()?.to_string();
    if target.is_empty() {
        return None;
    }
    let mut headers = HashMap::new();
    match o.get("headers") {
        None | Some(serde_json::Value::Null) => {}
        Some(serde_json::Value::Object(h)) => {
            for (k, v) in h {
                headers.insert(k.to_ascii_lowercase(), v.as_str()?.to_string());
            }
        }
        Some(_) => return None,
    }
    Some((method, target, headers))
}

/// A header name a fetch `Headers` accepts: a non-empty token (RFC 9110 section 5.6.2).
fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(
                    b,
                    b'!' | b'#'
                        | b'$'
                        | b'%'
                        | b'&'
                        | b'\''
                        | b'*'
                        | b'+'
                        | b'-'
                        | b'.'
                        | b'^'
                        | b'_'
                        | b'`'
                        | b'|'
                        | b'~'
                )
        })
}

/// A response as a fetch `Response` carries it, as one line of JSON:
/// `{"status","headers":[[name,value],...],"body":"<base64>"}`.
///
/// - Headers are sorted by name; values of one name are joined with `, ` (`set-cookie` stays one
///   entry per value); values lose leading and trailing spaces, tabs and line breaks; a name that
///   is not a token, and a value with a NUL, a line break or a character above U+00FF, is left out.
/// - A status outside 200-599 (a proxied upstream's) becomes 502.
/// - 204, 205 and 304 have no body.
pub fn stdio_response_line(res: &Response) -> String {
    let status = if (200..=599).contains(&res.status) {
        res.status
    } else {
        502
    };
    let mut by_name: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for (k, v) in &res.headers {
        let v = v.trim_matches(|c| matches!(c, ' ' | '\t' | '\r' | '\n'));
        if !is_token(k)
            || v.chars()
                .any(|c| matches!(c, '\0' | '\r' | '\n') || c > '\u{ff}')
        {
            continue;
        }
        by_name.entry(k.as_str()).or_default().push(v);
    }
    let json = |s: &str| serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into());
    let mut pairs: Vec<String> = Vec::new();
    for (k, vs) in &by_name {
        if *k == "set-cookie" {
            for v in vs {
                pairs.push(format!("[{},{}]", json(k), json(v)));
            }
        } else {
            pairs.push(format!("[{},{}]", json(k), json(&vs.join(", "))));
        }
    }
    let body: &[u8] = if matches!(status, 204 | 205 | 304) {
        &[]
    } else {
        &res.body
    };
    use base64::Engine;
    format!(
        "{{\"status\":{status},\"headers\":[{}],\"body\":\"{}\"}}",
        pairs.join(","),
        base64::engine::general_purpose::STANDARD.encode(body)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::make_file;

    fn tree() -> Arc<Tree> {
        Arc::new(
            Tree::from_files(vec![
                (
                    "/index.html".to_string(),
                    make_file(b"home\n".to_vec(), "t", 0o644),
                ),
                (
                    "/about.html".to_string(),
                    make_file(b"about\n".to_vec(), "t", 0o644),
                ),
                (
                    "/_redirects".to_string(),
                    make_file(b"/old /about 301\n".to_vec(), "t", 0o644),
                ),
            ])
            .unwrap(),
        )
    }

    #[test]
    fn handles_requests_without_a_listener() {
        let h = SiteHandler::new(tree(), Default::default());
        let none = HashMap::new();
        assert_eq!(h.handle("GET", "/about", &none).body, b"about\n");
        assert_eq!(
            h.handle("GET", "/old", &none).header("location"),
            Some("/about")
        );
        assert_eq!(h.handle("GET", "/_redirects", &none).status, 404);
        assert_eq!(h.handle("POST", "/", &none).status, 405);
        // Another tree: the rules follow it.
        h.set_tree(Arc::new(
            Tree::from_files(vec![(
                "/index.html".to_string(),
                make_file(b"new\n".to_vec(), "t", 0o644),
            )])
            .unwrap(),
        ));
        assert_eq!(h.handle("GET", "/", &none).body, b"new\n");
        assert_eq!(h.handle("GET", "/old", &none).status, 404);
    }

    #[test]
    fn request_lines() {
        assert!(parse_stdio_request("x").is_none());
        assert!(parse_stdio_request("[]").is_none());
        assert!(parse_stdio_request(r#"{"method":"GET"}"#).is_none());
        assert!(parse_stdio_request(r#"{"target":""}"#).is_none());
        assert!(parse_stdio_request(r#"{"target":"/","method":"G T"}"#).is_none());
        assert!(parse_stdio_request(r#"{"target":"/","headers":{"a":1}}"#).is_none());
        let (m, t, h) =
            parse_stdio_request(r#"{"target":"/a?b","headers":{"Accept":"x","accept":"y"}}"#)
                .unwrap();
        assert_eq!((m.as_str(), t.as_str()), ("GET", "/a?b"));
        assert_eq!(h.get("accept").map(String::as_str), Some("y"));
    }

    #[test]
    fn response_lines_are_what_a_fetch_response_carries() {
        let res = Response {
            status: 200,
            headers: vec![
                ("x-b".into(), " two ".into()),
                ("set-cookie".into(), "a=1".into()),
                ("x-b".into(), "three".into()),
                ("bad name".into(), "x".into()),
                ("x-wide".into(), "\u{2192}".into()),
                ("set-cookie".into(), "b=2".into()),
                ("a".into(), "1".into()),
            ],
            body: b"hi".to_vec(),
            note: None,
        };
        assert_eq!(
            stdio_response_line(&res),
            r#"{"status":200,"headers":[["a","1"],["set-cookie","a=1"],["set-cookie","b=2"],["x-b","two, three"]],"body":"aGk="}"#
        );
        let upstream = Response {
            status: 999,
            headers: vec![],
            body: vec![],
            note: None,
        };
        assert!(stdio_response_line(&upstream).starts_with(r#"{"status":502,"#));
        let not_modified = Response {
            status: 304,
            headers: vec![],
            body: b"x".to_vec(),
            note: None,
        };
        assert!(stdio_response_line(&not_modified).ends_with(r#""body":""}"#));
        let h = SiteHandler::new(tree(), Default::default());
        assert_eq!(h.answer_line("nope"), STDIO_BAD_REQUEST);
        assert!(h
            .answer_line(r#"{"method":"HEAD","target":"/"}"#)
            .ends_with(r#""body":""}"#));
    }
}
