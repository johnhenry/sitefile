//! Variable interpolation for Compose files (port of `src/compose-env.ts`, issue #359), as Compose
//! does it:
//!
//! | Written | Value |
//! | --- | --- |
//! | `$VAR`, `${VAR}` | the variable; when it is not set, an empty string and a warning naming it |
//! | `${VAR:-default}` | `default` when the variable is not set or empty |
//! | `${VAR-default}` | `default` when the variable is not set |
//! | `${VAR:?message}` | an error with `message` when the variable is not set or empty |
//! | `${VAR?message}` | an error with `message` when the variable is not set |
//! | `${VAR:+other}` | `other` when the variable is set and not empty, else an empty string |
//! | `${VAR+other}` | `other` when the variable is set, else an empty string |
//! | `$$` | a literal `$` |
//!
//! A name is `[A-Za-z_][A-Za-z0-9_]*`. `default` and `other` may hold variables themselves
//! (`${A:-${B:-c}}`) and are only read when they are used; `message` is taken as written. Any other
//! `$` is an error. Only string values are interpolated, never keys.
//!
//! Variables come from the process environment first, then from the env files: `.env` beside the
//! Compose file, or the files named with `--env-file` ([`compose_environment`]).

use crate::error::{ErrorCode::*, Result, SitefileError};
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::path::Path;

/// What interpolation notes as it goes.
#[derive(Debug, Default)]
pub struct InterpolationState {
    /// Variables that were not set and had no default, each once, in the order they were met.
    pub unset: Vec<String>,
}

impl InterpolationState {
    fn note_unset(&mut self, name: &str) {
        if !self.unset.iter().any(|n| n == name) {
            self.unset.push(name.to_string());
        }
    }
}

/// The variables of a Compose file: the process environment first, then the env files.
#[derive(Debug, Default, Clone)]
pub struct Environment {
    /// None: the real process environment.
    process: Option<HashMap<String, String>>,
    /// The variables of the files that include this one, the outermost first: they come before `vars`.
    outer: Vec<HashMap<String, String>>,
    vars: HashMap<String, String>,
}

impl Environment {
    /// An environment with `process` in place of the process environment (for tests).
    pub fn of(process: &[(&str, &str)]) -> Self {
        Environment {
            process: Some(
                process
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect(),
            ),
            outer: Vec::new(),
            vars: HashMap::new(),
        }
    }

    /// The environment of a file this one includes: these variables, then the ones it adds.
    pub fn layer(&self) -> Self {
        let mut outer = self.outer.clone();
        outer.push(self.vars.clone());
        Environment {
            process: self.process.clone(),
            outer,
            vars: HashMap::new(),
        }
    }

    /// A variable's value, or None when it is not set.
    pub fn get(&self, name: &str) -> Option<String> {
        let from_process = match &self.process {
            Some(p) => p.get(name).cloned(),
            None => std::env::var_os(name).map(|v| v.to_string_lossy().into_owned()),
        };
        from_process
            .or_else(|| self.outer.iter().find_map(|o| o.get(name).cloned()))
            .or_else(|| self.vars.get(name).cloned())
    }
}

fn is_name_start(c: Option<&u8>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphabetic() || *c == b'_')
}

fn is_name_char(c: Option<&u8>) -> bool {
    c.is_some_and(|c| c.is_ascii_alphanumeric() || *c == b'_')
}

/// The index of the `}` that closes a `${` whose content starts at `from`, or None.
fn closing_brace(b: &[u8], from: usize) -> Option<usize> {
    let mut depth = 0usize;
    let mut i = from;
    while i < b.len() {
        let c = b[i];
        if c == b'$' && b.get(i + 1) == Some(&b'$') {
            i += 1;
        } else if c == b'$' && b.get(i + 1) == Some(&b'{') {
            depth += 1;
            i += 1;
        } else if c == b'}' {
            if depth == 0 {
                return Some(i);
            }
            depth -= 1;
        }
        i += 1;
    }
    None
}

/// Interpolate one string. The error is the detail alone (an invalid `$`, or a required variable
/// that is missing); the caller says where.
pub fn interpolate_text(
    text: &str,
    env: &Environment,
    state: &mut InterpolationState,
) -> std::result::Result<String, String> {
    if !text.contains('$') {
        return Ok(text.to_string());
    }
    let invalid = || format!("invalid interpolation in '{text}' (write $$ for a literal $)");
    // Every index below is at an ASCII byte, so slicing the text there is safe.
    let b = text.as_bytes();
    let mut out = String::new();
    let mut i = 0;
    let mut copied = 0;
    while i < b.len() {
        if b[i] != b'$' {
            i += 1;
            continue;
        }
        out.push_str(&text[copied..i]);
        if b.get(i + 1) == Some(&b'$') {
            out.push('$');
            i += 2;
            copied = i;
            continue;
        }
        let braced = b.get(i + 1) == Some(&b'{');
        let start = i + if braced { 2 } else { 1 };
        if !is_name_start(b.get(start)) {
            return Err(invalid());
        }
        let mut end = start + 1;
        while is_name_char(b.get(end)) {
            end += 1;
        }
        let name = &text[start..end];
        let value = env.get(name);
        if !braced {
            if value.is_none() {
                state.note_unset(name);
            }
            out.push_str(value.as_deref().unwrap_or(""));
            i = end;
            copied = i;
            continue;
        }
        let Some(close) = closing_brace(b, end) else {
            return Err(invalid());
        };
        if end == close {
            if value.is_none() {
                state.note_unset(name);
            }
            out.push_str(value.as_deref().unwrap_or(""));
        } else {
            let colon = b[end] == b':';
            let op_at = end + usize::from(colon);
            let op = b[op_at];
            if op_at >= close || (op != b'-' && op != b'?' && op != b'+') {
                return Err(invalid());
            }
            let arg = &text[op_at + 1..close];
            let missing = match &value {
                None => true,
                Some(v) => colon && v.is_empty(),
            };
            let value = value.unwrap_or_default();
            if op == b'-' {
                if missing {
                    out.push_str(&interpolate_text(arg, env, state)?);
                } else {
                    out.push_str(&value);
                }
            } else if op == b'+' {
                if !missing {
                    out.push_str(&interpolate_text(arg, env, state)?);
                }
            } else if !missing {
                out.push_str(&value);
            } else {
                return Err(format!(
                    "required variable '{name}' is missing a value{}",
                    if arg.is_empty() {
                        String::new()
                    } else {
                        format!(": {arg}")
                    }
                ));
            }
        }
        i = close + 1;
        copied = i;
    }
    out.push_str(&text[copied..]);
    Ok(out)
}

/// Interpolate every string value of parsed data (keys are left alone). `at` is the path of `value`
/// for messages: `services.docs.ports[0]`. The error is the path and the detail.
pub fn interpolate_value(
    value: &Value,
    env: &Environment,
    state: &mut InterpolationState,
    at: &str,
) -> std::result::Result<Value, (String, String)> {
    Ok(match value {
        Value::String(s) => {
            Value::String(interpolate_text(s, env, state).map_err(|d| (at.to_string(), d))?)
        }
        Value::Array(a) => {
            let mut out = Vec::with_capacity(a.len());
            for (i, v) in a.iter().enumerate() {
                out.push(interpolate_value(v, env, state, &format!("{at}[{i}]"))?);
            }
            Value::Array(out)
        }
        Value::Object(o) => {
            let mut out: Map<String, Value> = Map::new();
            for (k, v) in o {
                let path = if at.is_empty() {
                    k.clone()
                } else {
                    format!("{at}.{k}")
                };
                out.insert(k.clone(), interpolate_value(v, env, state, &path)?);
            }
            Value::Object(out)
        }
        other => other.clone(),
    })
}

fn trim_blanks(s: &str) -> &str {
    s.trim_matches(|c| c == ' ' || c == '\t')
}

/// Only blanks or a `#` comment may follow a quoted value.
fn only_comment(rest: &str) -> bool {
    let r = trim_blanks(rest);
    r.is_empty() || r.starts_with('#')
}

fn is_env_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b.iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

/// Read an env file (`.env`) into `env`: `NAME=value` lines, blank lines and `#` comments, an
/// optional `export ` before the name. A value is unquoted (trimmed; ` #` begins a comment),
/// 'single-quoted' (taken as written) or "double-quoted" (escapes `\n \r \t \" \\ \$`); unquoted and
/// double-quoted values are interpolated, from the process environment and then from the lines
/// above. A name alone (`NAME`) is a variable taken from the environment and adds nothing. A later
/// line wins. Errors are `E_DATA` naming the file and line.
pub fn parse_env_file(
    text: &str,
    file: &str,
    env: &mut Environment,
    state: &mut InterpolationState,
) -> Result<()> {
    parse_env_file_ordered(text, file, env, state, &mut Vec::new())
}

/// [`parse_env_file`], also noting in `order` each name the first time it is set.
fn parse_env_file_ordered(
    text: &str,
    file: &str,
    env: &mut Environment,
    state: &mut InterpolationState,
    order: &mut Vec<String>,
) -> Result<()> {
    const QUOTE: &str = "expected a closing quote and nothing after it but a comment";
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    for (n, line) in text.split('\n').enumerate() {
        let fail =
            |detail: &str| SitefileError::plain(E_DATA, format!("{file}:{}: {detail}", n + 1));
        let mut line = trim_blanks(line.strip_suffix('\r').unwrap_or(line));
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some(rest) = line.strip_prefix("export") {
            if rest.starts_with(' ') || rest.starts_with('\t') {
                line = trim_blanks(rest);
            }
        }
        let eq = line.find('=');
        let name = trim_blanks(match eq {
            Some(eq) => &line[..eq],
            None => line,
        });
        if !is_env_name(name) {
            return Err(fail("expected NAME=value"));
        }
        let Some(eq) = eq else {
            continue;
        };
        let raw = trim_blanks(&line[eq + 1..]);
        let value = if let Some(rest) = raw.strip_prefix('\'') {
            match rest.find('\'') {
                Some(close) if only_comment(&rest[close + 1..]) => rest[..close].to_string(),
                _ => return Err(fail(QUOTE)),
            }
        } else if let Some(rest) = raw.strip_prefix('"') {
            let mut quoted = String::new();
            let mut chars = rest.char_indices().peekable();
            let mut close = None;
            while let Some((i, c)) = chars.next() {
                if c == '"' {
                    close = Some(i);
                    break;
                }
                if c != '\\' || chars.peek().is_none() {
                    quoted.push(c);
                    continue;
                }
                let (_, e) = chars.next().unwrap_or((0, '\\'));
                match e {
                    'n' => quoted.push('\n'),
                    'r' => quoted.push('\r'),
                    't' => quoted.push('\t'),
                    '"' => quoted.push('"'),
                    '\\' => quoted.push('\\'),
                    // An escaped dollar is a literal one, which interpolation writes `$$`.
                    '$' => quoted.push_str("$$"),
                    other => {
                        quoted.push('\\');
                        quoted.push(other);
                    }
                }
            }
            match close {
                Some(close) if only_comment(&rest[close + 1..]) => {
                    interpolate_text(&quoted, env, state).map_err(|d| fail(&d))?
                }
                _ => return Err(fail(QUOTE)),
            }
        } else {
            // A comment needs a blank before its `#`, which may be the one after the `=`.
            let rest = &line[eq + 1..];
            let b = rest.as_bytes();
            let comment = (0..b.len().saturating_sub(1))
                .find(|&p| (b[p] == b' ' || b[p] == b'\t') && b[p + 1] == b'#');
            let plain = trim_blanks(match comment {
                Some(p) => &rest[..p],
                None => rest,
            });
            interpolate_text(plain, env, state).map_err(|d| fail(&d))?
        };
        if !order.iter().any(|n| n == name) {
            order.push(name.to_string());
        }
        env.vars.insert(name.to_string(), value);
    }
    Ok(())
}

/// The variables of a Compose file: the process environment first, then the env files. `env_files`
/// are the `--env-file` paths (a later one wins; a missing one is `E_NOT_FOUND`); with none, `.env`
/// in `dir` (the Compose file's directory) when it exists, named `default_label` in messages.
pub fn compose_environment(
    dir: &Path,
    default_label: &str,
    env_files: &[String],
    state: &mut InterpolationState,
) -> Result<Environment> {
    compose_environment_in(Environment::default(), dir, default_label, env_files, state)
}

/// [`compose_environment`] on top of `env`: what it holds comes before the env files (the process
/// environment, and for an included file the including file's variables).
pub fn compose_environment_in(
    env: Environment,
    dir: &Path,
    default_label: &str,
    env_files: &[String],
    state: &mut InterpolationState,
) -> Result<Environment> {
    let mut env = env;
    if env_files.is_empty() {
        if let Ok(text) = std::fs::read_to_string(dir.join(".env")) {
            parse_env_file(&text, default_label, &mut env, state)?;
        }
        return Ok(env);
    }
    for file in env_files {
        let text = std::fs::read_to_string(file).map_err(|_| {
            SitefileError::plain(E_NOT_FOUND, format!("cannot read env file '{file}'"))
        })?;
        parse_env_file(&text, file, &mut env, state)?;
    }
    Ok(env)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// rust/tests/fixtures/compose/env.json: what src/compose-env.ts makes of each input
    /// (generate-env.mjs next to it; test/compose-env.test.ts checks the same file).
    #[test]
    fn differential_fixtures() {
        let fx: Value =
            serde_json::from_str(include_str!("../tests/fixtures/compose/env.json")).unwrap();
        let process: Vec<(&str, &str)> = fx["env"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str().unwrap()))
            .collect();
        let texts = fx["texts"].as_array().unwrap();
        let files = fx["files"].as_array().unwrap();
        assert!(texts.len() > 1000 && files.len() > 500);
        for c in texts {
            let text = c["text"].as_str().unwrap();
            let mut state = InterpolationState::default();
            let got = match interpolate_text(text, &Environment::of(&process), &mut state) {
                Ok(out) => json!({ "text": text, "out": out, "unset": state.unset }),
                Err(error) => json!({ "text": text, "error": error }),
            };
            assert_eq!(&got, c, "{text:?}");
        }
        for c in files {
            let text = c["text"].as_str().unwrap();
            let mut state = InterpolationState::default();
            let mut env = Environment::of(&process);
            // The order the variables were first set in, as a JavaScript Map keeps it.
            let mut order: Vec<String> = Vec::new();
            let got = match parse_env_file_ordered(text, "f.env", &mut env, &mut state, &mut order)
            {
                Ok(()) => {
                    let vars: Vec<Value> = order.iter().map(|k| json!([k, env.vars[k]])).collect();
                    json!({ "text": text, "vars": vars, "unset": state.unset })
                }
                Err(e) => {
                    assert_eq!(e.code, E_DATA);
                    json!({ "text": text, "error": e.detail })
                }
            };
            assert_eq!(&got, c, "{text:?}");
        }
    }

    #[test]
    fn values_are_interpolated_with_their_path_and_keys_are_not() {
        let env = Environment::of(&[("PORT", "8081"), ("TAG", "1")]);
        let mut state = InterpolationState::default();
        let value = json!({
            "services": { "$docs": { "image": "docs:${TAG}", "ports": ["${PORT:-8080}:80", 80], "labels": { "a": "$NOPE", "b": true, "c": null } } }
        });
        assert_eq!(
            interpolate_value(&value, &env, &mut state, "").unwrap(),
            json!({
                "services": { "$docs": { "image": "docs:1", "ports": ["8081:80", 80], "labels": { "a": "", "b": true, "c": null } } }
            })
        );
        assert_eq!(state.unset, ["NOPE"]);
        let bad = json!({ "services": { "docs": { "ports": ["80:80", "${PORT:?set PORT}"] } } });
        assert_eq!(
            interpolate_value(&bad, &Environment::of(&[]), &mut state, "").unwrap_err(),
            (
                "services.docs.ports[1]".to_string(),
                "required variable 'PORT' is missing a value: set PORT".to_string()
            )
        );
    }

    #[test]
    fn the_environment_wins_over_env_files_and_a_later_file_over_an_earlier_one() {
        let dir = std::env::temp_dir().join(format!("sitefile-compose-env-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".env"), "A=default\n").unwrap();
        std::fs::write(dir.join("one.env"), "A=one\nB=one\nC=${A}\n").unwrap();
        std::fs::write(dir.join("two.env"), "B=two\nD=${B}-${C}\n").unwrap();
        let mut state = InterpolationState::default();
        let env = compose_environment(&dir, ".env", &[], &mut state).unwrap();
        assert_eq!(env.vars.get("A").map(String::as_str), Some("default"));
        let files = [
            dir.join("one.env").display().to_string(),
            dir.join("two.env").display().to_string(),
        ];
        let env = compose_environment(&dir, ".env", &files, &mut state).unwrap();
        let get = |k: &str| env.vars.get(k).cloned().unwrap_or_default();
        assert_eq!(
            (get("A"), get("B"), get("C"), get("D")),
            ("one".into(), "two".into(), "one".into(), "two-one".into())
        );
        let missing = [dir.join("missing.env").display().to_string()];
        let e = compose_environment(&dir, ".env", &missing, &mut state).unwrap_err();
        assert_eq!(e.code, E_NOT_FOUND);
        assert!(e.detail.starts_with("cannot read env file '"));
        // No default file: nothing is read.
        std::fs::remove_file(dir.join(".env")).unwrap();
        assert!(compose_environment(&dir, ".env", &[], &mut state)
            .unwrap()
            .vars
            .is_empty());
        std::fs::remove_dir_all(&dir).unwrap();
        // The process environment comes first.
        let mut env = Environment::of(&[("A", "process")]);
        parse_env_file("A=file\nB=${A}\n", "f.env", &mut env, &mut state).unwrap();
        assert_eq!(env.get("A").as_deref(), Some("process"));
        assert_eq!(env.get("B").as_deref(), Some("process"));
    }
}
