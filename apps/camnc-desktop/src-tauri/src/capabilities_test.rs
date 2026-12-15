use serde::Deserialize;
use url::Url;
use urlpattern::{UrlPattern, UrlPatternMatchInput};

#[derive(Deserialize)]
struct Capability {
    permissions: Vec<PermissionEntry>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum PermissionEntry {
    Name(String),
    Scoped {
        identifier: String,
        #[serde(default)]
        allow: Vec<AllowEntry>,
    },
}

#[derive(Deserialize)]
struct AllowEntry {
    url: String,
}

/// Mirrors `tauri-plugin-http`'s `parse_url_pattern` in `src/scope.rs`.
fn parse_http_url_pattern(s: &str) -> Result<UrlPattern, urlpattern::quirks::Error> {
    let mut init = urlpattern::UrlPatternInit::parse_constructor_string::<regex::Regex>(s, None)?;
    if init.search.as_ref().map(|p| p.is_empty()).unwrap_or(true) {
        init.search.replace("*".to_string());
    }
    if init.hash.as_ref().map(|p| p.is_empty()).unwrap_or(true) {
        init.hash.replace("*".to_string());
    }
    if init
        .pathname
        .as_ref()
        .map(|p| p.is_empty() || p == "/")
        .unwrap_or(true)
    {
        init.pathname.replace("*".to_string());
    }
    UrlPattern::parse(init, Default::default())
}

fn load_http_allow_patterns() -> Vec<UrlPattern> {
    let cap: Capability = serde_json::from_str(include_str!("../capabilities/default.json"))
        .expect("valid capabilities/default.json");
    let allow = cap
        .permissions
        .into_iter()
        .find_map(|p| match p {
            PermissionEntry::Scoped { identifier, allow } if identifier == "http:default" => {
                Some(allow)
            }
            _ => None,
        })
        .expect("http:default scoped permission must exist");

    assert!(!allow.is_empty());
    allow
        .into_iter()
        .map(|entry| {
            parse_http_url_pattern(&entry.url)
                .unwrap_or_else(|err| panic!("invalid http:default scope `{}`: {err}", entry.url))
        })
        .collect()
}

fn is_http_allowed(patterns: &[UrlPattern], raw_url: &str) -> bool {
    let url = Url::parse(raw_url).unwrap_or_else(|e| panic!("invalid test URL `{raw_url}`: {e}"));
    patterns
        .iter()
        .any(|pattern| pattern.test(UrlPatternMatchInput::Url(url.clone())).unwrap_or(false))
}

#[test]
fn http_default_capability_allows_only_expected_lan_urls() {
    let patterns = load_http_allow_patterns();

    for allowed in [
        "http://192.168.1.20/upload",
        "http://192.168.0.1:80/",
        "http://10.0.0.1:8080/",
        "http://10.255.255.254/api",
        "http://172.16.0.1/",
        "http://172.31.255.254/",
        "http://169.254.1.1/",
        "http://127.0.0.1:8080/",
        "http://localhost:3000/",
        "http://sub.localhost:8080/",
        "http://[::1]:8080/",
        "http://[fc00::1]/",
        "http://[fd12::3]/",
        "http://[fd12:3456::1]:8080/upload",
        "http://[fe80::1]/",
        "http://[febf::1]/",
        "http://fluidnc.local/",
        "http://cnc.lan:8080/status",
        "http://cnc.home/",
        "http://router.home.arpa/",
        "http://box.internal/",
        "http://box.localdomain/",
        "http://fritz.fritz.box/",
    ] {
        assert!(
            is_http_allowed(&patterns, allowed),
            "expected `{allowed}` to be allowed by capabilities/default.json"
        );
    }

    for blocked in [
        "http://172.15.255.255/",
        "http://172.32.0.1/",
        "http://192.168.1.20.evil.com/",
        "http://10.0.0.1.evil.com/",
        "http://192.169.1.1/",
        "http://169.255.1.1/",
        "http://[fc::1]/",
        "http://[fd::1]/",
        "http://[fe8::1]/",
        "http://[fec0::1]/",
        "http://[2001:db8::1]/",
        "http://evil.com/",
        "http://fluidnc.local.evil.com/",
        "http://localhost.evil.com/",
        "https://192.168.1.20/",
    ] {
        assert!(
            !is_http_allowed(&patterns, blocked),
            "expected `{blocked}` to be blocked by capabilities/default.json"
        );
    }
}

#[test]
fn websocket_capability_uses_explicit_commands_not_default_bundle() {
    let cap: Capability = serde_json::from_str(include_str!("../capabilities/default.json"))
        .expect("valid capabilities/default.json");
    let names: Vec<String> = cap
        .permissions
        .into_iter()
        .filter_map(|p| match p {
            PermissionEntry::Name(n) => Some(n),
            PermissionEntry::Scoped { .. } => None,
        })
        .collect();
    assert!(!names.iter().any(|n| n == "websocket:default"));
    assert!(names.iter().any(|n| n == "websocket:allow-connect"));
    assert!(names.iter().any(|n| n == "websocket:allow-send"));
}
