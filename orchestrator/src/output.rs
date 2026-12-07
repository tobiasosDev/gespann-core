//! Run text is filtered before persistence. Media and application responses are separate.
use std::sync::LazyLock;
use aho_corasick::{AhoCorasick, MatchKind};

static DECORATION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]|[\r\n]").unwrap());

use base64::Engine;
use regex::Regex;
use serde_json::Value;

static FORMATS: LazyLock<Vec<(String, Regex)>> = LazyLock::new(|| {
    let rules: std::collections::BTreeMap<String, String> =
        serde_json::from_str(include_str!("../../src/verify/output-patterns.json")).expect("output patterns");
    rules.into_iter().map(|(kind, pattern)| {
        (format!("[redacted {kind}]"), Regex::new(&pattern).expect("output pattern"))
    }).collect()
});

#[derive(Default)]
pub struct Output {
    pub values: Vec<String>,
    literals: Option<AhoCorasick>,
    markers: Vec<String>,
}

impl Output {
    pub fn new(values: Vec<String>, seed: Option<&str>) -> Self {
        use aws_lc_rs::hmac;
        let mut markers = std::collections::HashMap::new();
        let mut forms = Vec::new();
        for value in &values {
            let start = forms.len();
            forms.push(value.clone());
            forms.push(base64::engine::general_purpose::STANDARD.encode(value));
            forms.push(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(value));
            let escaped = serde_json::to_string(value).expect("string");
            forms.push(escaped[1..escaped.len() - 1].to_string());
            forms.extend(value.lines().map(str::to_string));
            let encoded: String = url_encode(value);
            forms.push(encoded.clone());
            forms.push(encoded.replace('+', "%20"));
            let marker = seed.map_or_else(|| "[redacted run credential]".to_owned(), |key| {
                let tag = hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key.as_bytes()), value.as_bytes());
                format!("[redacted run credential {}]", hex::encode(&tag.as_ref()[..6]))
            });
            for form in &forms[start..] { markers.entry(form.clone()).or_insert_with(|| marker.clone()); }
        }
        forms.retain(|v| !v.is_empty());
        forms.sort_unstable_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        forms.dedup();
        let literals = (!forms.is_empty()).then(|| AhoCorasick::builder().match_kind(MatchKind::LeftmostLongest).build(&forms).expect("registered credentials"));
        let markers = forms.iter().map(|s| markers.remove(s).unwrap()).collect();
        Self { values, literals, markers }
    }

    pub fn text(&self, source: &str) -> String {
        let mut text = source.to_owned();
        if let Some(literals) = &self.literals {
            let normalized = DECORATION.replace_all(source, "");
            if literals.is_match(normalized.as_bytes()) {
                let mut skipped = 0;
                let mut decorations = DECORATION.find_iter(source).peekable();
                let mut last = 0;
                text.clear();
                for matched in literals.find_iter(normalized.as_bytes()) {
                    let (start, end) = (matched.start(), matched.end());
                    if start + skipped < last { continue; }
                    while decorations.peek().is_some_and(|m| m.start() - skipped <= start) {
                        skipped += decorations.next().unwrap().len();
                    }
                    let left = start + skipped;
                    while decorations.peek().is_some_and(|m| m.start() - skipped < end) {
                        skipped += decorations.next().unwrap().len();
                    }
                    let right = end + skipped;
                    let word = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
                    if end - start < 8 && (left.checked_sub(1).and_then(|i| source.as_bytes().get(i)).is_some_and(word) || source.as_bytes().get(right).is_some_and(word)) {
                        continue;
                    }
                    text.push_str(&source[last..left]);
                    text.push_str(&self.markers[matched.pattern().as_usize()]);
                    last = right;
                }
                text.push_str(&source[last..]);
            }
        }
        for (marker, pattern) in &*FORMATS {
            if let std::borrow::Cow::Owned(replaced) = pattern.replace_all(&text, marker.as_str()) {
                text = replaced;
            }
        }
        text
    }

    pub fn json(&self, value: &mut Value, path: &str) {
        match value {
            Value::String(text) => {
                let typed = match path {
                    "progress.checks[].id" | "verdict.checks[].id" => !text.trim().is_empty(),
                    "verdict.verdict" | "judged.outcome" => matches!(text.as_str(), "PASS" | "FAIL" | "BLOCKED" | "SKIP"),
                    "progress.checks[].result" | "verdict.checks[].result" => matches!(text.as_str(), "pass" | "fail" | "blocked" | "not_applicable"),
                    "verdict.references[].result" | "verdict.goals[].result" => matches!(text.as_str(), "met" | "missed" | "blocked"),
                    "progress.checks[].state" | "verdict.checks[].state" => matches!(text.as_str(), "off" | "on"),
                    "verdict.checks[].gap" => matches!(text.as_str(), "setup" | "data"),
                    _ => false,
                };
                if !typed { *text = self.text(text); }
            }
            Value::Array(items) => {
                for item in items { self.json(item, &format!("{path}[]")); }
            }
            Value::Object(fields) => {
                for (name, field) in fields {
                    // Unknown keys cannot construct a schema path.
                    let child = if name.contains(['.', '[', ']']) { "metadata".into() }
                        else if path == "judged" && name == "verdict" { "verdict".into() }
                        else { format!("{path}.{name}") };
                    self.json(field, &child);
                }
            }
            _ => {}
        }
    }
}

/// Authentication files also contain labels and timestamps. Only collect credential fields.
pub fn auth_values(text: &str) -> Vec<String> {
    fn collect(value: &Value, values: &mut Vec<String>) {
        match value {
            Value::Object(fields) => for (key, entry) in fields {
                if matches!(key.to_ascii_lowercase().as_str(), "access" | "refresh" | "access_token" | "refresh_token" | "id_token" | "key" | "openai_api_key" | "apikey") {
                    if let Some(token) = entry.as_str() {
                        values.push(token.to_string());
                    }
                } else {
                    collect(entry, values);
                }
            },
            Value::Array(items) => items.iter().for_each(|entry| collect(entry, values)),
            _ => {}
        }
    }
    let mut values = Vec::new();
    if let Ok(value) = serde_json::from_str(text) {
        collect(&value, &mut values);
    }
    values
}

fn url_encode(value: &str) -> String {
    use std::fmt::Write;
    let mut encoded = String::new();
    for byte in value.bytes() {
        match byte {
            b' ' => encoded.push('+'),
            b if b.is_ascii_alphanumeric() || b"*-._".contains(&b) => encoded.push(char::from(b)),
            b => { let _ = write!(encoded, "%{b:02X}"); }
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn issued_grok_values_share_a_run_marker_across_transports() {
        let auth = r#"{"account":{"key":"opaque value","refresh_token":"renewal","label":"ordinary"}}"#;
        let values = auth_values(auth);
        let filter = Output::new(values.clone(), Some("first-run"));
        let marker = filter.text("opaque value");
        assert_ne!(marker, "opaque value");
        assert_eq!(filter.text("ordinary"), "ordinary");
        assert_eq!(filter.text("opaque\n value"), marker);
        assert_eq!(filter.text("opaque\x1b[31m value"), marker);
        assert_eq!(filter.text(&base64::engine::general_purpose::STANDARD.encode("opaque value")), marker);
        assert_ne!(Output::new(values, Some("second-run")).text("opaque value"), marker);
        let mut verdict = serde_json::json!({"verdict":"PASS","summary":"PASS"});
        Output::new(vec!["PASS".into()], Some("run")).json(&mut verdict, "verdict");
        assert_eq!(verdict["verdict"], "PASS");
        assert_ne!(verdict["summary"], "PASS");
    }

    #[test]
    fn run_credentials_and_provider_formats_are_filtered() {
        let github = format!("ghp_{}", "A".repeat(36));
        let secret = "GESPANN_FIXTURE_two words";
        let filter = Output::new(vec![secret.to_string()], None);
        let mut data = serde_json::json!({"observed": format!("ready {secret} {github} GESPANN_FIXTURE_two+words")});
        filter.json(&mut data, "metadata");
        assert_eq!(data["observed"], "ready [redacted run credential] [redacted GitHub token] [redacted run credential]");
        for version in [include_str!("../../test/process/fixtures/pass-comment.md"), include_str!("../../test/process/fixtures/fail-comment.md")] {
            assert_eq!(filter.text(version), version);
        }
    }
}
