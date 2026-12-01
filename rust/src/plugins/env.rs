//! The environment of a process a build starts for a plugin or a tool.
//!
//! It is scrubbed so that nothing from the build's own environment (tokens, keys) reaches
//! the child. On Windows a child that has no `SystemRoot` cannot load the system's random
//! number provider, and Node 26.14 asserts at start-up (`ncrypto::CSPRNG`, exit code 134),
//! so there, and only there, `SystemRoot` is copied from the parent. Nothing else is added:
//! no `windir`, no `SystemDrive`, no `PATH`. If the parent has no `SystemRoot`, none is made up.
//!
//! The platform and the parent's environment are parameters of `startup_env_from` so that
//! the Windows result can be tested on any system. Keep in step with `src/plugins/env.ts`.

use std::ffi::OsString;

/// The only variables copied from the parent on Windows.
pub const WINDOWS_KEPT_ENV: &[&str] = &["SystemRoot"];

/// What a process needs in order to start, taken from this process's environment.
/// Empty off Windows.
pub fn startup_env() -> Vec<(&'static str, OsString)> {
    startup_env_from(cfg!(windows), std::env::vars_os())
}

/// `startup_env` for a given platform and parent environment.
pub fn startup_env_from(
    windows: bool,
    parent: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(&'static str, OsString)> {
    if !windows {
        return Vec::new();
    }
    let parent: Vec<(OsString, OsString)> = parent.into_iter().collect();
    let mut out = Vec::new();
    for name in WINDOWS_KEPT_ENV {
        // Windows names are case-insensitive; the parent may spell it SYSTEMROOT.
        let found = parent
            .iter()
            .find(|(k, _)| k.to_str().is_some_and(|k| k.eq_ignore_ascii_case(name)));
        if let Some((_, v)) = found {
            if !v.is_empty() {
                out.push((*name, v.clone()));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parent(pairs: &[(&str, &str)]) -> Vec<(OsString, OsString)> {
        pairs.iter().map(|(k, v)| (k.into(), v.into())).collect()
    }

    fn names(v: &[(&str, OsString)]) -> Vec<String> {
        v.iter().map(|(k, _)| k.to_string()).collect()
    }

    #[test]
    fn windows_keeps_exactly_system_root_and_nothing_else() {
        let p = parent(&[
            ("SystemRoot", r"C:\Windows"),
            ("windir", r"C:\Windows"),
            ("SystemDrive", "C:"),
            ("PATH", r"C:\Windows\System32"),
            ("TEMP", r"C:\Temp"),
            ("NPM_TOKEN", "hunter2"),
        ]);
        let got = startup_env_from(true, p);
        assert_eq!(names(&got), vec!["SystemRoot"]);
        assert_eq!(got[0].1, OsString::from(r"C:\Windows"));
    }

    #[test]
    fn windows_matches_the_name_in_any_case() {
        let got = startup_env_from(true, parent(&[("SYSTEMROOT", r"D:\WIN")]));
        assert_eq!(names(&got), vec!["SystemRoot"]);
        assert_eq!(got[0].1, OsString::from(r"D:\WIN"));
    }

    #[test]
    fn windows_without_a_system_root_makes_none_up() {
        assert!(startup_env_from(true, parent(&[("PATH", "x"), ("NPM_TOKEN", "t")])).is_empty());
        assert!(startup_env_from(true, parent(&[("SystemRoot", "")])).is_empty());
    }

    #[test]
    fn other_platforms_keep_nothing() {
        let p = parent(&[
            ("SystemRoot", r"C:\Windows"),
            ("HOME", "/h"),
            ("NPM_TOKEN", "t"),
        ]);
        assert!(startup_env_from(false, p).is_empty());
    }
}
