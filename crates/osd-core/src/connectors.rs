//! Connector (MCP server) management over the gateway, for the desktop owner.
//!
//! The gateway's routes let an elevated owner do from a browser exactly what
//! the desktop Settings › Connectors section does: write one `mcp.<name>`
//! entry, remove one, and run a remote server's OAuth sign-in. The OAuth flow
//! itself — PKCE, state, dynamic client registration, the token exchange and
//! storage — belongs entirely to the OpenCode sidecar, which serves a
//! loopback, single-attempt callback listener on a random port. A remote
//! browser cannot reach that listener, so the sign-in completes by PASTE: the
//! provider redirects the user's browser to a dead `127.0.0.1:<port>/callback`
//! page, the user pastes that address into the web client, and the gateway
//! forwards ONLY its query string to the listener on this machine. The pasted
//! query carries a one-time authorization code; it is never logged, audited or
//! stored, and the sidecar validates `state` strictly (a foreign or malformed
//! callback fails the attempt — verified against the real sidecar).
//!
//! This module holds the pure parts: name and entry validation, the pasted-URL
//! check, the attempt record, and the structural masking that keeps connector
//! secrets out of config reads. The routes live in `gateway.rs`.

use std::time::{SystemTime, UNIX_EPOCH};

/// One OAuth sign-in in flight, at most one per gateway: the sidecar holds the
/// callback port for the attempt's whole life, and serializing sign-ins keeps
/// "which attempt did this paste belong to" unambiguous.
#[derive(Clone, Debug)]
pub struct OauthAttempt {
    /// The connector (config key) being signed in.
    pub name: String,
    /// The sidecar's integration id for it (`mcp_<hex>`).
    pub integration: String,
    /// The sidecar's attempt id, for its status endpoint.
    pub attempt: String,
    /// The loopback port of the sidecar's callback listener, parsed from the
    /// authorize URL's `redirect_uri`. A pasted callback must name it exactly.
    pub port: u16,
    /// Unix seconds after which the attempt is dead (the sidecar expires its
    /// attempts after ten minutes; this mirrors the value it reports).
    pub expires: u64,
    /// True once the pasted callback was forwarded to the listener. The
    /// record then only serves the status route (the sidecar still exchanges
    /// the code); a second paste is refused, and a new sign-in may replace it.
    pub consumed: bool,
}

pub fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl OauthAttempt {
    pub fn expired(&self) -> bool {
        now_secs() >= self.expires
    }
}

/// A connector name: one config key, one path segment, one audit target.
/// The charset keeps it safe in all three places.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Check one `mcp.<name>` entry the owner wants written, and give back the
/// line the audit log records for it. The entry is owner-power by design — a
/// local command here runs on this machine, exactly as it would typed into the
/// desktop window — so the check is about SHAPE, not about taming the owner:
/// the types OpenCode expects, nothing that was read back masked, and nothing
/// but the known fields.
pub fn check_entry(entry: &serde_json::Value) -> Result<String, String> {
    let obj = entry.as_object().ok_or("an entry is a JSON object")?;
    if has_masked_value(entry) {
        return Err("the entry holds a masked value: re-enter the real one".into());
    }
    let kind = obj.get("type").and_then(|v| v.as_str()).ok_or("type must be \"local\" or \"remote\"")?;
    for key in obj.keys() {
        if !matches!(
            key.as_str(),
            "type" | "command" | "url" | "environment" | "enabled" | "headers" | "oauth" | "codemode"
        ) {
            return Err(format!("unknown field {key:?}"));
        }
    }
    let summary = match kind {
        "local" => {
            let cmd = obj.get("command").and_then(|v| v.as_array()).ok_or("a local entry needs a command array")?;
            if cmd.is_empty() || !cmd.iter().all(|v| v.is_string()) {
                return Err("command is a non-empty array of strings".into());
            }
            // Only the program: arguments can carry secrets (`--key sk-…`),
            // and the summary becomes an audit line.
            let program = cmd[0].as_str().unwrap_or_default().to_string();
            if cmd.len() > 1 { format!("{program} (+{} args)", cmd.len() - 1) } else { program }
        }
        "remote" => {
            let url = obj.get("url").and_then(|v| v.as_str()).ok_or("a remote entry needs a url")?;
            if !(url.starts_with("https://") || url.starts_with("http://")) {
                return Err("url must be http(s)".into());
            }
            // Scheme, host and path only: a hosted MCP URL can carry
            // credentials in its userinfo (`user:pass@`) or query
            // (`?api_key=…`), and the audit log must never hold them.
            let (scheme, rest) = url.split_at(url.find("://").map(|i| i + 3).unwrap_or(0));
            let rest = rest.split(['?', '#']).next().unwrap_or(rest);
            let rest = match (rest.find('@'), rest.find('/')) {
                (Some(at), Some(slash)) if at < slash => &rest[at + 1..],
                (Some(at), None) => &rest[at + 1..],
                _ => rest,
            };
            format!("{scheme}{rest}")
        }
        other => return Err(format!("type {other:?} is neither \"local\" nor \"remote\"")),
    };
    if let Some(env) = obj.get("environment") {
        let map = env.as_object().ok_or("environment is a map of strings")?;
        if !map.values().all(|v| v.is_string()) {
            return Err("environment is a map of strings".into());
        }
    }
    if let Some(headers) = obj.get("headers") {
        let map = headers.as_object().ok_or("headers is a map of strings")?;
        if !map.values().all(|v| v.is_string()) {
            return Err("headers is a map of strings".into());
        }
    }
    // The audit line: what runs or where it connects, and which env NAMES are
    // set — never their values.
    let envs = obj
        .get("environment")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().cloned().collect::<Vec<_>>().join(","))
        .unwrap_or_default();
    Ok(if envs.is_empty() { summary } else { format!("{summary} (env: {envs})") })
}

/// True if the masked placeholder appears anywhere in the value — a client
/// writing back what a masked read served would quietly destroy a secret.
fn has_masked_value(v: &serde_json::Value) -> bool {
    match v {
        serde_json::Value::String(s) => s == MASKED,
        serde_json::Value::Array(a) => a.iter().any(has_masked_value),
        serde_json::Value::Object(o) => o.values().any(has_masked_value),
        _ => false,
    }
}

pub const MASKED: &str = "__redacted__";

/// The pasted callback URL, checked and reduced to its query string. The host
/// must be loopback, the port must be the pending attempt's, and the path the
/// sidecar's own `/callback` — everything else is refused, so the forward can
/// only reach the one listener the sign-in started.
pub fn pasted_query(pasted: &str, port: u16) -> Result<String, String> {
    let rest = pasted
        .trim()
        .strip_prefix("http://")
        .ok_or("paste the full http://127.0.0.1:… address from the browser's address bar")?;
    let (host_port, path_query) = rest.split_once('/').ok_or("that address has no path")?;
    let (host, p) = host_port.split_once(':').ok_or("that address names no port")?;
    if !matches!(host, "127.0.0.1" | "localhost") {
        return Err("the address is not the sign-in's 127.0.0.1 callback".into());
    }
    if p.parse::<u16>().ok() != Some(port) {
        return Err("that address belongs to a different sign-in: start again and paste its own address".into());
    }
    let (path, query) = path_query.split_once('?').unwrap_or((path_query, ""));
    if path != "callback" {
        return Err("the address is not the sign-in's /callback page".into());
    }
    if query.is_empty() {
        return Err("that address carries no sign-in result".into());
    }
    if query.len() > 8192 || query.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("that does not look like a sign-in callback".into());
    }
    Ok(query.to_string())
}

/// The loopback port of the sidecar's callback listener, read out of the
/// authorize URL's `redirect_uri` query parameter. The sidecar binds a random
/// port per attempt; the pasted callback is only ever forwarded to this one.
pub fn redirect_port(authorize_url: &str) -> Option<u16> {
    let query = authorize_url.split_once('?')?.1;
    let raw = query
        .split('&')
        .find_map(|kv| kv.strip_prefix("redirect_uri="))?;
    let uri = percent_decode(raw);
    let rest = uri.strip_prefix("http://")?;
    let host_port = rest.split(['/', '?']).next()?;
    let (host, port) = host_port.split_once(':')?;
    if !matches!(host, "127.0.0.1" | "localhost") {
        return None;
    }
    port.parse().ok()
}

/// Minimal %XX decoding, enough for a URL inside a query parameter.
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            // Decode from the BYTES: slicing the str can panic mid-multibyte.
            let hex = |b: u8| (b as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(if bytes[i] == b'+' { b' ' } else { bytes[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Structural masking for config reads: under the `mcp` map, every
/// environment VALUE, every `headers` value and every command element past the
/// program itself becomes the placeholder. Key-name heuristics miss keys like
/// GEOMCP_EMAIL and never look inside arrays; shape does not.
pub fn mask_mcp(config: &mut serde_json::Value) {
    let Some(entries) = config.get_mut("mcp").and_then(|v| v.as_object_mut()) else { return };
    for entry in entries.values_mut() {
        for field in ["environment", "headers"] {
            if let Some(env) = entry.get_mut(field).and_then(|v| v.as_object_mut()) {
                for value in env.values_mut() {
                    *value = serde_json::Value::String(MASKED.into());
                }
            }
        }
        if let Some(cmd) = entry.get_mut("command").and_then(|v| v.as_array_mut()) {
            for value in cmd.iter_mut().skip(1) {
                *value = serde_json::Value::String(MASKED.into());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn names_are_config_keys_path_segments_and_audit_targets() {
        for good in ["paperpile", "open-science-browser", "a.b_c-d", "X1"] {
            assert!(valid_name(good), "{good}");
        }
        for bad in ["", "a b", "a/b", "a\nb", "ünicode", &"x".repeat(65)] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn an_entry_is_checked_by_shape_and_summarized_without_values() {
        let remote = json!({"type":"remote","url":"https://mcp.paperpile.com/","enabled":true});
        assert_eq!(check_entry(&remote).unwrap(), "https://mcp.paperpile.com/");

        // The summary becomes an audit line: a URL's userinfo and query can
        // carry credentials and must not survive into it.
        let loaded = json!({"type":"remote","url":"https://user:pw@mcp.example.org/mcp?api_key=sk-q"});
        let line = check_entry(&loaded).unwrap();
        assert_eq!(line, "https://mcp.example.org/mcp");

        // Arguments can carry secrets (`--key sk-…`): only the program and an
        // argument count are summarized; env NAMES appear, values never.
        let local = json!({"type":"local","command":["/usr/bin/py","-m","x","--key","sk-arg"],
            "environment":{"MP_API_KEY":"sk-secret","GEOMCP_EMAIL":"a@b.c"}});
        let line = check_entry(&local).unwrap();
        assert!(line.contains("/usr/bin/py (+4 args)"), "{line}");
        assert!(line.contains("GEOMCP_EMAIL") && line.contains("MP_API_KEY"));
        assert!(!line.contains("sk-secret") && !line.contains("a@b.c") && !line.contains("sk-arg"));

        // headers are shape-checked like environment.
        assert!(check_entry(&json!({"type":"remote","url":"https://x","headers":{"A":1}})).is_err());

        assert!(check_entry(&json!({"type":"remote"})).is_err());
        assert!(check_entry(&json!({"type":"local","command":[]})).is_err());
        assert!(check_entry(&json!({"type":"remote","url":"ftp://x"})).is_err());
        assert!(check_entry(&json!({"type":"remote","url":"https://x","surprise":1})).is_err());
        assert!(check_entry(&json!({"type":"local","command":["x"],"environment":{"A":1}})).is_err());
    }

    #[test]
    fn a_masked_read_cannot_be_written_back() {
        let e = json!({"type":"local","command":["py", MASKED],"environment":{}});
        assert!(check_entry(&e).unwrap_err().contains("masked"));
        let e = json!({"type":"remote","url":"https://x","environment":{"K":MASKED}});
        assert!(check_entry(&e).unwrap_err().contains("masked"));
    }

    #[test]
    fn a_pasted_callback_is_loopback_right_port_right_path_or_refused() {
        let ok = pasted_query("http://127.0.0.1:62945/callback?code=abc&state=xyz", 62945).unwrap();
        assert_eq!(ok, "code=abc&state=xyz");
        assert!(pasted_query(" http://localhost:62945/callback?code=a&state=b ", 62945).is_ok());

        for (url, port) in [
            ("https://127.0.0.1:62945/callback?code=a", 62945),      // not http
            ("http://127.0.0.1:62945/callback?code=a", 1),           // wrong port
            ("http://127.0.0.1:62945/other?code=a", 62945),          // wrong path
            ("http://evil.example:62945/callback?code=a", 62945),    // wrong host
            ("http://127.0.0.1:62945/callback", 62945),              // no query
            ("http://127.0.0.1:62945/callback?code=a b", 62945),     // whitespace
            ("http://127.0.0.1/callback?code=a", 62945),             // no port
        ] {
            assert!(pasted_query(url, port).is_err(), "{url}");
        }
    }

    #[test]
    fn masking_is_structural_not_heuristic() {
        let mut cfg = json!({"mcp":{
            "geo":{"type":"local","command":["/py","-m","geo","--key","plain-arg-secret"],
                   "environment":{"GEOMCP_EMAIL":"a@b.c","MP_API_KEY":"sk-1"}},
            "remote":{"type":"remote","url":"https://x","headers":{"Authorization":"Bearer t"}}
        },"model":"m"});
        mask_mcp(&mut cfg);
        let s = cfg.to_string();
        assert!(!s.contains("a@b.c") && !s.contains("sk-1") && !s.contains("Bearer t"));
        assert!(!s.contains("plain-arg-secret"));
        assert_eq!(cfg["mcp"]["geo"]["command"][0], "/py");
        assert_eq!(cfg["mcp"]["remote"]["url"], "https://x"); // the url itself is the point
        assert_eq!(cfg["model"], "m");
    }

    #[test]
    fn the_callback_port_is_read_from_the_authorize_url() {
        let url = "https://api.paperpile.com/api/oauth/authorize?client_id=x&redirect_uri=http%3A%2F%2F127.0.0.1%3A62945%2Fcallback&state=s&code_challenge=c";
        assert_eq!(redirect_port(url), Some(62945));
        // unencoded form too
        assert_eq!(redirect_port("https://p/a?redirect_uri=http://localhost:19876/callback"), Some(19876));
        // not loopback → refused
        assert_eq!(redirect_port("https://p/a?redirect_uri=http%3A%2F%2Fevil%3A1%2Fcallback"), None);
        assert_eq!(redirect_port("https://p/a?other=1"), None);
    }

    #[test]
    fn an_attempt_expires_by_the_clock() {
        let live = OauthAttempt { name: "x".into(), integration: "i".into(), attempt: "a".into(),
            port: 1, expires: now_secs() + 600, consumed: false };
        assert!(!live.expired());
        let dead = OauthAttempt { expires: now_secs().saturating_sub(1), ..live };
        assert!(dead.expired());
    }
}
