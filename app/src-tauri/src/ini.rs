//! Small ordered INI model for the AWS shared files (`~/.aws/config`, `~/.aws/credentials`).
//!
//! Keeps section and key order, merges duplicate section headers (like the AWS CLI), and keeps
//! AWS "nested" values (indented lines under `s3 =`) attached to their parent key instead of
//! flattening them. Comments are not preserved (the Electron version, which used the `ini`
//! package, dropped them too).

use std::collections::{HashMap, HashSet};

/// The only fields that hold long-lived credentials. The app never writes new values for them.
pub const KEY_FIELDS: [&str; 3] = [
    "aws_access_key_id",
    "aws_secret_access_key",
    "aws_session_token",
];

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Section {
    pub name: String,
    pub entries: Vec<(String, String)>,
}

impl Section {
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_string(),
            entries: Vec::new(),
        }
    }

    pub fn get(&self, key: &str) -> Option<&str> {
        self.entries
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    /// Value if present and non-empty.
    pub fn get_nonempty(&self, key: &str) -> Option<&str> {
        self.get(key).filter(|v| !v.is_empty())
    }

    pub fn set(&mut self, key: &str, value: &str) {
        if let Some(entry) = self.entries.iter_mut().find(|(k, _)| k == key) {
            entry.1 = value.to_string();
        } else {
            self.entries.push((key.to_string(), value.to_string()));
        }
    }

    pub fn remove(&mut self, key: &str) -> Option<String> {
        let idx = self.entries.iter().position(|(k, _)| k == key)?;
        Some(self.entries.remove(idx).1)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IniDoc {
    /// A section named `""` holds keys that appear before the first header.
    pub sections: Vec<Section>,
}

impl IniDoc {
    pub fn parse(text: &str) -> Self {
        let mut doc = IniDoc::default();
        let mut current: Option<usize> = None;
        let mut last_key: Option<String> = None;
        for raw in text.lines() {
            let line = raw.trim_end_matches('\r');
            let trimmed = line.trim();
            if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with(';') {
                continue;
            }
            if trimmed.starts_with('[') && trimmed.ends_with(']') && trimmed.len() >= 2 {
                let name = trimmed[1..trimmed.len() - 1].trim();
                current = Some(doc.index_or_insert(name));
                last_key = None;
                continue;
            }
            let indented = line.starts_with(' ') || line.starts_with('\t');
            if indented {
                if let (Some(idx), Some(key)) = (current, last_key.as_ref()) {
                    // Nested value (e.g. `s3 =` followed by indented `max_concurrent_requests = 20`).
                    let section = &mut doc.sections[idx];
                    if let Some(entry) = section.entries.iter_mut().find(|(k, _)| k == key) {
                        entry.1.push('\n');
                        entry.1.push_str("  ");
                        entry.1.push_str(trimmed);
                        continue;
                    }
                }
            }
            let Some((k, v)) = trimmed.split_once('=') else {
                continue;
            };
            let key = k.trim();
            if key.is_empty() {
                continue;
            }
            let idx = match current {
                Some(i) => i,
                None => {
                    let i = doc.index_or_insert("");
                    current = Some(i);
                    i
                }
            };
            doc.sections[idx].set(key, v.trim());
            last_key = Some(key.to_string());
        }
        doc
    }

    pub fn serialize(&self) -> String {
        let mut out = String::new();
        for section in &self.sections {
            if section.name.is_empty() && section.entries.is_empty() {
                continue;
            }
            if !out.is_empty() {
                out.push('\n');
            }
            if !section.name.is_empty() {
                out.push('[');
                out.push_str(&one_line(&section.name).replace([']', '['], ""));
                out.push_str("]\n");
            }
            for (k, v) in &section.entries {
                out.push_str(&one_line(k).replace('=', ""));
                if let Some(nested) = v.strip_prefix('\n') {
                    // Nested block: every line must stay indented so it cannot start a section.
                    out.push_str(" =");
                    for line in nested.lines() {
                        out.push_str("\n  ");
                        out.push_str(line.trim());
                    }
                } else {
                    out.push_str(" = ");
                    out.push_str(&one_line(v));
                }
                out.push('\n');
            }
        }
        out
    }

    fn index_or_insert(&mut self, name: &str) -> usize {
        if let Some(i) = self.sections.iter().position(|s| s.name == name) {
            return i;
        }
        self.sections.push(Section::new(name));
        self.sections.len() - 1
    }

    pub fn section(&self, name: &str) -> Option<&Section> {
        self.sections.iter().find(|s| s.name == name)
    }

    pub fn section_or_insert(&mut self, name: &str) -> &mut Section {
        let i = self.index_or_insert(name);
        &mut self.sections[i]
    }

    /// Replaces a section's entries (keeping its position) or appends it.
    pub fn set_section(&mut self, name: &str, entries: Vec<(String, String)>) {
        self.section_or_insert(name).entries = entries;
    }

    pub fn remove_section(&mut self, name: &str) -> bool {
        let before = self.sections.len();
        self.sections.retain(|s| s.name != name);
        before != self.sections.len()
    }

    #[cfg(test)]
    pub fn has_section(&self, name: &str) -> bool {
        self.section(name).is_some()
    }
}

/// Line breaks in a name or value would let it inject new sections or keys
/// (e.g. `credential_process`), so they are flattened to spaces.
fn one_line(s: &str) -> String {
    s.replace(['\r', '\n'], " ")
}

/// Every (section, key field) -> value in a document.
pub fn collect_key_material(doc: &IniDoc) -> HashMap<(String, String), String> {
    let mut out = HashMap::new();
    for section in &doc.sections {
        for field in KEY_FIELDS {
            if let Some(v) = section.get_nonempty(field) {
                out.insert((section.name.clone(), field.to_string()), v.to_string());
            }
        }
    }
    out
}

/// All key values in a document (regardless of where they are).
pub fn key_values(doc: &IniDoc) -> HashSet<String> {
    collect_key_material(doc).into_values().collect()
}

/// True unless every key value in `next` already existed at the same place in `previous`.
pub fn introduces_key_material(previous: &IniDoc, next: &IniDoc) -> bool {
    let before = collect_key_material(previous);
    collect_key_material(next)
        .into_iter()
        .any(|(k, v)| before.get(&k) != Some(&v))
}

/// Removes every key field whose value is in `values`, and sections that become empty.
/// Returns whether anything changed.
pub fn strip_key_values(doc: &mut IniDoc, values: &HashSet<String>) -> bool {
    let mut changed = false;
    let mut emptied: Vec<String> = Vec::new();
    for section in &mut doc.sections {
        let before = section.entries.len();
        section
            .entries
            .retain(|(k, v)| !(KEY_FIELDS.contains(&k.as_str()) && values.contains(v)));
        if section.entries.len() != before {
            changed = true;
            if section.entries.is_empty() {
                emptied.push(section.name.clone());
            }
        }
    }
    doc.sections.retain(|s| !emptied.contains(&s.name));
    changed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sections_keys_and_nested_values() {
        let doc = IniDoc::parse(
            "# comment\n[default]\nregion=us-east-1\n\n[profile dev]\nregion = eu-west-1\ns3 =\n  max_concurrent_requests = 20\n  addressing_style = path\noutput = json\n[default]\noutput = text\n",
        );
        let default = doc.section("default").unwrap();
        assert_eq!(default.get("region"), Some("us-east-1"));
        assert_eq!(default.get("output"), Some("text"));
        let dev = doc.section("profile dev").unwrap();
        assert_eq!(
            dev.get("s3"),
            Some("\n  max_concurrent_requests = 20\n  addressing_style = path")
        );
        assert_eq!(dev.get("output"), Some("json"));
        assert_eq!(doc.sections.len(), 2);
    }

    #[test]
    fn round_trips() {
        let text = "[profile dev]\nregion = eu-west-1\ns3 =\n  max_concurrent_requests = 20\n\n[sso-session x]\nsso_start_url = https://a.awsapps.com/start#/\n";
        let doc = IniDoc::parse(text);
        assert_eq!(doc.serialize(), text);
        assert_eq!(IniDoc::parse(&doc.serialize()), doc);
    }

    #[test]
    fn line_breaks_cannot_inject_sections_or_keys() {
        let mut doc = IniDoc::default();
        doc.section_or_insert("profile x")
            .set("region", "us-east-1\n[default]\ncredential_process = evil");
        doc.section_or_insert("profile y\n[z]")
            .set("output", "json");
        let text = doc.serialize();
        let parsed = IniDoc::parse(&text);
        assert!(!parsed.has_section("default"));
        assert!(!parsed.has_section("z"));
        assert_eq!(parsed.sections.len(), 2);
        assert!(parsed
            .sections
            .iter()
            .all(|s| s.get("credential_process").is_none()));
    }

    #[test]
    fn values_may_contain_equals_signs() {
        let doc = IniDoc::parse("[a]\ncredential_process = tool --opt=1\n");
        assert_eq!(
            doc.section("a").unwrap().get("credential_process"),
            Some("tool --opt=1")
        );
    }

    #[test]
    fn detects_new_or_moved_key_material() {
        let prev = IniDoc::parse("[prod]\naws_access_key_id = AKIA1\n");
        let same = prev.clone();
        assert!(!introduces_key_material(&prev, &same));
        let moved = IniDoc::parse(
            "[prod]\naws_access_key_id = AKIA1\n[default]\naws_access_key_id = AKIA1\n",
        );
        assert!(introduces_key_material(&prev, &moved));
        let removed = IniDoc::parse("[prod]\nregion = us-east-1\n");
        assert!(!introduces_key_material(&prev, &removed));
    }

    #[test]
    fn strips_key_values_and_empty_sections() {
        let mut doc = IniDoc::parse(
            "[prod]\naws_access_key_id = AKIA1\naws_secret_access_key = S1\n[other]\naws_access_key_id = AKIA2\n[default]\naws_access_key_id = AKIA1\nregion = us-east-1\n",
        );
        let values: HashSet<String> = ["AKIA1".to_string(), "S1".to_string()].into();
        assert!(strip_key_values(&mut doc, &values));
        assert!(!doc.has_section("prod"));
        assert_eq!(
            doc.section("other").unwrap().get("aws_access_key_id"),
            Some("AKIA2")
        );
        assert_eq!(doc.section("default").unwrap().entries.len(), 1);
        assert!(!strip_key_values(&mut doc, &values));
    }
}
