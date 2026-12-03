//! Run text is filtered before persistence. Media and application responses are separate.
use std::sync::LazyLock;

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
    literals: Option<Regex>,
}

impl Output {
    pub fn new(values: Vec<String>) -> Self {
        let mut forms = Vec::new();
        for value in &values {
            forms.push(value.clone());
            let escaped = serde_json::to_string(value).expect("string");
            forms.push(escaped[1..escaped.len() - 1].to_string());
            forms.extend(value.lines().map(str::to_string));
            let encoded: String = url_encode(value);
            forms.push(encoded.clone());
            forms.push(encoded.replace('+', "%20"));
        }
        forms.retain(|v| !v.is_empty());
        forms.sort_unstable_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        forms.dedup();
        let literals = (!forms.is_empty()).then(|| {
            Regex::new(&forms.iter().map(|v| regex::escape(v)).collect::<Vec<_>>().join("|")).ok()
        }).flatten();
        Self { values, literals }
    }

    pub fn text(&self, text: &str) -> String {
        let mut text = match &self.literals {
            Some(pattern) => {
                let mut output = String::with_capacity(text.len());
                let mut start = 0;
                let word = |byte: &u8| byte.is_ascii_alphanumeric() || *byte == b'_';
                for found in pattern.find_iter(text) {
                    if found.len() < 8 && (found.start().checked_sub(1).and_then(|i| text.as_bytes().get(i)).is_some_and(word)
                        || text.as_bytes().get(found.end()).is_some_and(word)) {
                        continue;
                    }
                    output.push_str(&text[start..found.start()]);
                    output.push_str("[redacted run credential]");
                    start = found.end();
                }
                output.push_str(&text[start..]);
                output
            },
            None if self.values.is_empty() => text.to_string(),
            // An unusable filter must not disclose the input.
            None => return "[redacted output]".to_string(),
        };
        for (marker, pattern) in &*FORMATS {
            if let std::borrow::Cow::Owned(replaced) = pattern.replace_all(&text, marker.as_str()) {
                text = replaced;
            }
        }
        text
    }

    pub fn json(&self, value: &mut Value) {
        match value {
            Value::String(text) => *text = self.text(text),
            Value::Array(items) => items.iter_mut().for_each(|item| self.json(item)),
            Value::Object(fields) => fields.values_mut().for_each(|field| self.json(field)),
            _ => {}
        }
    }
}

/// Authentication files also contain labels and timestamps. Only collect credential fields.
pub fn auth_values(text: &str) -> Vec<String> {
    fn collect(value: &Value, values: &mut Vec<String>) {
        match value {
            Value::Object(fields) => for (key, entry) in fields {
                if matches!(key.to_ascii_lowercase().as_str(), "access" | "refresh" | "access_token" | "refresh_token" | "id_token" | "openai_api_key" | "apikey") {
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
    fn run_credentials_and_provider_formats_are_filtered() {
        let github = format!("ghp_{}", "A".repeat(36));
        let secret = "GESPANN_FIXTURE_two words";
        let filter = Output::new(vec![secret.to_string()]);
        let mut data = serde_json::json!({"observed": format!("ready {secret} {github} GESPANN_FIXTURE_two+words")});
        filter.json(&mut data);
        assert_eq!(data["observed"], "ready [redacted run credential] [redacted GitHub token] [redacted run credential]");
        for version in [include_str!("../../test/process/fixtures/pass-comment.md"), include_str!("../../test/process/fixtures/fail-comment.md")] {
            assert_eq!(filter.text(version), version);
        }
    }
}
