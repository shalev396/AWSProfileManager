//! Reads and writes the shared AWS files (`~/.aws/config`, `~/.aws/credentials`) and caches.
//!
//! SECURITY RULE: this app never writes long-lived access keys. No function adds
//! `aws_access_key_id` / `aws_secret_access_key` / `aws_session_token`, and `write_ini_atomic`
//! refuses any write that would introduce a key value that was not already at the same place in
//! that file (it may only keep or remove existing ones). Removing keys also scrubs them from the
//! `.bak`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha1::Sha1;
use sha2::{Digest, Sha256};

use crate::ini::{self, IniDoc, KEY_FIELDS};
use crate::login_session::{estimate_login_session, LoginSessionEstimate};
use crate::Res;

/// Where the app finds the AWS files: the home directory plus the environment variables the AWS
/// CLI honours (`AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `AWS_LOGIN_CACHE_DIRECTORY`).
#[derive(Debug, Clone)]
pub struct AwsEnv {
    pub home: PathBuf,
    pub vars: HashMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AwsPaths {
    pub dir: PathBuf,
    pub config: PathBuf,
    pub credentials: PathBuf,
}

impl AwsEnv {
    pub fn from_process() -> Self {
        #[allow(deprecated)]
        let home = std::env::home_dir().unwrap_or_else(|| PathBuf::from("."));
        Self {
            home,
            vars: std::env::vars().collect(),
        }
    }

    fn var(&self, name: &str) -> Option<&str> {
        self.vars
            .get(name)
            .map(String::as_str)
            .filter(|v| !v.is_empty())
    }

    fn expand_home(&self, p: &str) -> PathBuf {
        if p == "~" {
            return self.home.clone();
        }
        if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) {
            return self.home.join(rest);
        }
        PathBuf::from(p)
    }

    /// `dir` stays `~/.aws` (the SSO token cache is always `~/.aws/sso/cache`).
    pub fn paths(&self) -> AwsPaths {
        let dir = self.home.join(".aws");
        AwsPaths {
            credentials: self
                .var("AWS_SHARED_CREDENTIALS_FILE")
                .map(|p| self.expand_home(p))
                .unwrap_or_else(|| dir.join("credentials")),
            config: self
                .var("AWS_CONFIG_FILE")
                .map(|p| self.expand_home(p))
                .unwrap_or_else(|| dir.join("config")),
            dir,
        }
    }

    /// Expands `%VAR%`, `${VAR}` and `$VAR` (unknown variables are left as written).
    fn expand_vars(&self, input: &str) -> String {
        let chars: Vec<char> = input.chars().collect();
        let mut out = String::new();
        let mut i = 0;
        while i < chars.len() {
            let c = chars[i];
            let mut replaced = false;
            if c == '%' {
                if let Some(end) = chars[i + 1..].iter().position(|&x| x == '%') {
                    let name: String = chars[i + 1..i + 1 + end].iter().collect();
                    if !name.is_empty() {
                        match self.vars.get(&name) {
                            Some(v) => out.push_str(v),
                            None => out.push_str(&format!("%{name}%")),
                        }
                        i += end + 2;
                        replaced = true;
                    }
                }
            } else if c == '$' && chars.get(i + 1) == Some(&'{') {
                if let Some(end) = chars[i + 2..].iter().position(|&x| x == '}') {
                    let name: String = chars[i + 2..i + 2 + end].iter().collect();
                    match self.vars.get(&name) {
                        Some(v) => out.push_str(v),
                        None => out.push_str(&format!("${{{name}}}")),
                    }
                    i += end + 3;
                    replaced = true;
                }
            } else if c == '$'
                && chars
                    .get(i + 1)
                    .is_some_and(|x| x.is_ascii_alphabetic() || *x == '_')
            {
                let len = chars[i + 1..]
                    .iter()
                    .take_while(|x| x.is_ascii_alphanumeric() || **x == '_')
                    .count();
                let name: String = chars[i + 1..i + 1 + len].iter().collect();
                match self.vars.get(&name) {
                    Some(v) => out.push_str(v),
                    None => out.push_str(&format!("${name}")),
                }
                i += len + 1;
                replaced = true;
            }
            if !replaced {
                out.push(c);
                i += 1;
            }
        }
        out
    }

    /// `AWS_LOGIN_CACHE_DIRECTORY` or `~/.aws/login/cache` (same rules as the AWS CLI).
    pub fn login_cache_dir(&self) -> PathBuf {
        match self.var("AWS_LOGIN_CACHE_DIRECTORY") {
            Some(raw) => {
                let expanded = self.expand_vars(raw);
                if let Some(rest) = expanded.strip_prefix('~') {
                    self.home.join(rest.trim_start_matches(['/', '\\']))
                } else {
                    PathBuf::from(expanded)
                }
            }
            None => self.home.join(".aws").join("login").join("cache"),
        }
    }
}

fn read_ini(path: &Path) -> Res<IniDoc> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(IniDoc::parse(&text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(IniDoc::default()),
        Err(e) => Err(format!("Could not read {}: {e}", path.display())),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

fn create_dir_private(dir: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(dir)
}

/// Writes a file readable only by the user (0600 on Unix).
fn write_private(path: &Path, content: &[u8]) -> std::io::Result<()> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path)?;
    f.write_all(content)?;
    f.sync_all()
}

/// tmp + rename, so a crash never leaves a half-written file.
fn write_file_replace(path: &Path, content: &str) -> Res<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            create_dir_private(parent)
                .map_err(|e| format!("Could not create {}: {e}", parent.display()))?;
        }
    }
    let tmp = with_suffix(path, ".tmp");
    let _ = fs::remove_file(&tmp);
    let result = write_private(&tmp, content.as_bytes()).and_then(|()| fs::rename(&tmp, path));
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("Could not write {}: {e}", path.display()));
    }
    Ok(())
}

pub fn key_material_error(path: &Path) -> String {
    format!(
        "Refusing to write AWS access keys to {}: this app no longer stores long-lived keys.",
        file_name(path)
    )
}

/// Atomic INI write (tmp + rename, mode 0600) with a `.bak` of the previous content.
/// Refuses to introduce key material; if the write removes key values, they are also scrubbed
/// from the `.bak` so the backup never keeps keys the live file no longer has.
pub fn write_ini_atomic(path: &Path, next: &IniDoc) -> Res<()> {
    let previous_raw = match fs::read_to_string(path) {
        Ok(t) => Some(t),
        Err(e) if e.kind() == ErrorKind::NotFound => None,
        Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
    };
    let mut previous = previous_raw
        .as_deref()
        .map(IniDoc::parse)
        .unwrap_or_default();
    if ini::introduces_key_material(&previous, next) {
        return Err(key_material_error(path));
    }
    if let Some(raw) = previous_raw {
        let kept = ini::key_values(next);
        let removed: HashSet<String> = ini::key_values(&previous)
            .into_iter()
            .filter(|v| !kept.contains(v))
            .collect();
        let backup = if removed.is_empty() {
            raw
        } else {
            ini::strip_key_values(&mut previous, &removed);
            previous.serialize()
        };
        write_private(&with_suffix(path, ".bak"), backup.as_bytes())
            .map_err(|e| format!("Could not write backup of {}: {e}", path.display()))?;
    }
    write_file_replace(path, &next.serialize())
}

/// In-place scrub of one file (no new backup). Deletes it if nothing is left.
fn scrub_key_values_from_file(path: &Path, values: &HashSet<String>) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    let mut doc = IniDoc::parse(&raw);
    if !ini::strip_key_values(&mut doc, values) {
        return false;
    }
    let content = doc.serialize();
    if content.trim().is_empty() {
        let _ = fs::remove_file(path);
        true
    } else {
        write_file_replace(path, &content).is_ok()
    }
}

/// `AKIA…` / `ASIA…` followed by at least 12 upper-case letters or digits.
fn looks_like_access_key_id(v: &str) -> bool {
    (v.starts_with("AKIA") || v.starts_with("ASIA"))
        && v.len() >= 16
        && v[4..]
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit())
}

pub fn config_section_name(profile: &str) -> String {
    if profile == "default" {
        "default".to_string()
    } else {
        format!("profile {profile}")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProfileAuthType {
    Login,
    Sso,
    AccessKey,
    Unknown,
}

pub struct SsoProfileParams<'a> {
    pub profile_name: &'a str,
    pub sso_session_name: &'a str,
    pub sso_account_id: &'a str,
    pub sso_role_name: &'a str,
    pub sso_start_url: &'a str,
    pub sso_region: &'a str,
    pub region: &'a str,
    pub output: &'a str,
}

pub struct SsoCacheParams<'a> {
    pub start_url: &'a str,
    /// Must match `[sso-session NAME]`: botocore uses it for the cache file name.
    pub sso_session_name: &'a str,
    pub region: &'a str,
    pub client_id: &'a str,
    pub client_secret: &'a str,
    pub access_token: &'a str,
    pub refresh_token: Option<&'a str>,
    pub expires_at: &'a str,
    pub registration_expires_at: Option<&'a str>,
}

/// Settings that make `aws login` refuse a profile or would take precedence over login_session.
const LOGIN_CONFLICTING_KEYS: [&str; 13] = [
    "sso_session",
    "sso_account_id",
    "sso_role_name",
    "sso_start_url",
    "sso_region",
    "credential_process",
    "role_arn",
    "source_profile",
    "credential_source",
    "web_identity_token_file",
    "aws_access_key_id",
    "aws_secret_access_key",
    "aws_session_token",
];

pub struct AwsFiles {
    pub env: AwsEnv,
}

impl AwsFiles {
    pub fn new(env: AwsEnv) -> Self {
        Self { env }
    }

    pub fn paths(&self) -> AwsPaths {
        self.env.paths()
    }

    pub fn ensure_aws_dir(&self) {
        let p = self.paths();
        for d in [
            Some(p.dir.as_path()),
            p.config.parent(),
            p.credentials.parent(),
        ]
        .into_iter()
        .flatten()
        {
            if let Err(e) = create_dir_private(d) {
                log::warn!("Could not create {}: {e}", d.display());
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // Legacy access keys
    // -----------------------------------------------------------------------------------------

    /// True if the credentials or config file has key fields for this profile.
    pub fn profile_has_static_keys(&self, profile: &str) -> Res<bool> {
        let p = self.paths();
        let cred = read_ini(&p.credentials)?;
        let conf = read_ini(&p.config)?;
        let has_keys = |s: Option<&ini::Section>| {
            s.is_some_and(|s| KEY_FIELDS.iter().any(|f| s.get_nonempty(f).is_some()))
        };
        Ok(
            has_keys(cred.section(profile))
                || has_keys(conf.section(&format!("profile {profile}"))),
        )
    }

    /// Key values stored for a profile section in credentials/config and their `.bak`.
    fn key_values_for_profile(&self, profile: &str) -> HashSet<String> {
        let p = self.paths();
        let conf_name = format!("profile {profile}");
        let mut values = HashSet::new();
        for (file, section) in [
            (p.credentials.clone(), profile),
            (with_suffix(&p.credentials, ".bak"), profile),
            (p.config.clone(), conf_name.as_str()),
            (with_suffix(&p.config, ".bak"), conf_name.as_str()),
        ] {
            let doc = read_ini(&file).unwrap_or_default();
            if let Some(s) = doc.section(section) {
                for f in KEY_FIELDS {
                    if let Some(v) = s.get_nonempty(f) {
                        values.insert(v.to_string());
                    }
                }
            }
        }
        values
    }

    /// Removes a legacy access key from this computer's AWS files: the profile's own key fields,
    /// any other section (e.g. `[default]`) holding the same access key id, and the same values in
    /// the `.bak` / `.tmp` leftovers of both files. Returns the files that changed.
    pub fn scrub_access_key(
        &self,
        profile: &str,
        access_key_id: Option<&str>,
        secret_access_key: Option<&str>,
    ) -> Vec<String> {
        let p = self.paths();
        let mut values = self.key_values_for_profile(profile);
        // A profile's keys are only identifiable by value; also catch sections sharing the key id.
        let mut ids: HashSet<String> = values
            .iter()
            .filter(|v| looks_like_access_key_id(v))
            .cloned()
            .collect();
        if let Some(id) = access_key_id.filter(|s| !s.is_empty()) {
            ids.insert(id.to_string());
            values.insert(id.to_string());
        }
        if let Some(secret) = secret_access_key.filter(|s| !s.is_empty()) {
            values.insert(secret.to_string());
        }
        let backups = [
            p.credentials.clone(),
            with_suffix(&p.credentials, ".bak"),
            p.config.clone(),
            with_suffix(&p.config, ".bak"),
        ];
        // Secrets paired with a matching key id anywhere (e.g. [default] copied from the profile).
        for file in &backups {
            let doc = read_ini(file).unwrap_or_default();
            for s in &doc.sections {
                if s.get("aws_access_key_id")
                    .is_some_and(|id| ids.contains(id))
                {
                    for f in KEY_FIELDS {
                        if let Some(v) = s.get_nonempty(f) {
                            values.insert(v.to_string());
                        }
                    }
                }
            }
        }
        if values.is_empty() {
            return Vec::new();
        }
        let mut changed = Vec::new();
        for file in [
            p.credentials.clone(),
            p.config.clone(),
            with_suffix(&p.credentials, ".bak"),
            with_suffix(&p.config, ".bak"),
            with_suffix(&p.credentials, ".tmp"),
            with_suffix(&p.config, ".tmp"),
        ] {
            if scrub_key_values_from_file(&file, &values) {
                changed.push(file.display().to_string());
            }
        }
        changed
    }

    // -----------------------------------------------------------------------------------------
    // IAM Identity Center profiles
    // -----------------------------------------------------------------------------------------

    pub fn upsert_sso_profile_config(&self, p: &SsoProfileParams) -> Res<()> {
        let config = self.paths().config;
        let mut doc = read_ini(&config)?;
        let pairs = |items: &[(&str, &str)]| {
            items
                .iter()
                .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
                .collect::<Vec<_>>()
        };
        doc.set_section(
            &config_section_name(p.profile_name),
            pairs(&[
                ("sso_session", p.sso_session_name),
                ("sso_account_id", p.sso_account_id),
                ("sso_role_name", p.sso_role_name),
                ("region", p.region),
                ("output", p.output),
            ]),
        );
        doc.set_section(
            &format!("sso-session {}", p.sso_session_name),
            pairs(&[
                ("sso_start_url", p.sso_start_url),
                ("sso_region", p.sso_region),
                ("sso_registration_scopes", "sso:account:access"),
            ]),
        );
        write_ini_atomic(&config, &doc)
    }

    // -----------------------------------------------------------------------------------------
    // AWS sign-in (`aws login`) profiles
    // -----------------------------------------------------------------------------------------

    pub fn get_login_session(&self, profile: &str) -> Res<Option<String>> {
        let doc = read_ini(&self.paths().config)?;
        Ok(doc
            .section(&config_section_name(profile))
            .and_then(|s| s.get_nonempty("login_session"))
            .map(str::to_string))
    }

    /// Prepares `[profile P]` for `aws login`: sets region/output, drops settings that conflict
    /// with login, and removes the old `login_session` (otherwise the CLI asks an interactive y/n
    /// question when signing in as a different principal). Returns the old session so it can be
    /// restored if sign-in fails. Refuses when the AWS files still hold static keys for P.
    pub fn prepare_login_profile_config(
        &self,
        profile: &str,
        region: &str,
        output: &str,
    ) -> Res<Option<String>> {
        if self.profile_has_static_keys(profile)? {
            return Err(format!(
                "Profile \"{profile}\" still has access keys in your AWS files. Remove them first \
                 (Settings → Legacy access keys) or pick another profile name."
            ));
        }
        let config = self.paths().config;
        let mut doc = read_ini(&config)?;
        let name = config_section_name(profile);
        let existing = doc.section(&name).cloned().unwrap_or_default();
        let previous = existing.get_nonempty("login_session").map(str::to_string);
        let mut next: Vec<(String, String)> = existing
            .entries
            .into_iter()
            .filter(|(k, _)| k != "login_session" && !LOGIN_CONFLICTING_KEYS.contains(&k.as_str()))
            .collect();
        next.retain(|(k, _)| k != "region" && k != "output");
        next.push(("region".into(), region.into()));
        next.push(("output".into(), output.into()));
        doc.set_section(&name, next);
        write_ini_atomic(&config, &doc)?;
        Ok(previous)
    }

    /// Writes region/output for a login profile without touching its login_session.
    pub fn upsert_login_profile_config(
        &self,
        profile: &str,
        region: &str,
        output: &str,
    ) -> Res<()> {
        let config = self.paths().config;
        let mut doc = read_ini(&config)?;
        let section = doc.section_or_insert(&config_section_name(profile));
        section.set("region", region);
        section.set("output", output);
        write_ini_atomic(&config, &doc)
    }

    pub fn set_login_session(&self, profile: &str, session: Option<&str>) -> Res<()> {
        let config = self.paths().config;
        let mut doc = read_ini(&config)?;
        let section = doc.section_or_insert(&config_section_name(profile));
        match session {
            Some(s) => section.set("login_session", s),
            None => {
                section.remove("login_session");
            }
        }
        write_ini_atomic(&config, &doc)
    }

    /// The CLI keys its login cache by the *session*, not the profile:
    /// `<cache dir>/<sha256(login_session)>.json` (botocore `generate_login_cache_key`).
    pub fn login_cache_file_path(&self, session: &str) -> PathBuf {
        let hash = hex::encode(Sha256::digest(session.as_bytes()));
        self.env.login_cache_dir().join(format!("{hash}.json"))
    }

    pub fn login_cache_exists(&self, session: &str) -> bool {
        fs::metadata(self.login_cache_file_path(session)).is_ok_and(|m| m.is_file())
    }

    /// Reads the `aws login` cache file for a session and estimates when the session ends.
    /// Returns `(exists, estimate)`; never returns any token values.
    pub fn read_login_session_info(
        &self,
        session: &str,
        now_ms: i64,
    ) -> (bool, Option<LoginSessionEstimate>) {
        let file = self.login_cache_file_path(session);
        let Ok(meta) = fs::metadata(&file) else {
            return (false, None);
        };
        if !meta.is_file() {
            return (false, None);
        }
        let to_ms = |t: std::io::Result<std::time::SystemTime>| {
            t.ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
        };
        let parsed: Value = fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Value::Null);
        (
            true,
            estimate_login_session(
                &parsed,
                to_ms(meta.created()),
                to_ms(meta.modified()),
                now_ms,
            ),
        )
    }

    /// Fallback for `aws logout` (e.g. CLI uninstalled): delete the cached tokens directly.
    pub fn delete_login_cache_file(&self, session: &str) -> bool {
        fs::remove_file(self.login_cache_file_path(session)).is_ok()
    }

    // -----------------------------------------------------------------------------------------
    // Profile inspection and default switching
    // -----------------------------------------------------------------------------------------

    pub fn get_profile_auth_type(&self, profile: &str) -> Res<ProfileAuthType> {
        let doc = read_ini(&self.paths().config)?;
        let section = doc
            .section(&config_section_name(profile))
            .or_else(|| doc.section(profile));
        if let Some(s) = section {
            if s.get_nonempty("login_session").is_some() {
                return Ok(ProfileAuthType::Login);
            }
            if s.get_nonempty("sso_session").is_some() || s.get_nonempty("sso_start_url").is_some()
            {
                return Ok(ProfileAuthType::Sso);
            }
        }
        if self.profile_has_static_keys(profile)? {
            return Ok(ProfileAuthType::AccessKey);
        }
        Ok(ProfileAuthType::Unknown)
    }

    /// Makes `[default]` use the given profile's short-lived credentials.
    ///
    /// - AWS sign-in: `[default]` gets the same `login_session` (+ region/output). The CLI and SDKs
    ///   key the login cache by `sha256(login_session)`, so `[default]` reuses the profile's cached
    ///   tokens, and `aws logout --profile P` signs `[default]` out too.
    /// - IAM Identity Center: `[default]` copies the profile's sso_* settings.
    /// - Static access keys: refused.
    ///
    /// In every case `[default]` is removed from the credentials file so no stale static key can
    /// take precedence over the config file.
    pub fn set_default_from_profile(&self, profile: &str) -> Res<()> {
        let p = self.paths();
        let auth = self.get_profile_auth_type(profile)?;
        let mut conf = read_ini(&p.config)?;
        let section = conf
            .section(&config_section_name(profile))
            .or_else(|| conf.section(profile))
            .cloned();
        let entries = match (auth, section) {
            (ProfileAuthType::Login, Some(s)) => {
                let mut next = vec![(
                    "login_session".to_string(),
                    s.get("login_session").unwrap_or_default().to_string(),
                )];
                for k in ["region", "output"] {
                    if let Some(v) = s.get_nonempty(k) {
                        next.push((k.to_string(), v.to_string()));
                    }
                }
                next
            }
            (ProfileAuthType::Sso, Some(s)) => s.entries,
            _ => {
                return Err(format!(
                    "Profile \"{profile}\" is not an AWS sign-in or IAM Identity Center profile. \
                     Access-key profiles can no longer be made the default."
                ))
            }
        };
        conf.set_section("default", entries);
        write_ini_atomic(&p.config, &conf)?;

        let mut cred = read_ini(&p.credentials)?;
        if cred.remove_section("default") {
            write_ini_atomic(&p.credentials, &cred)?;
        }
        Ok(())
    }

    pub fn delete_profile(&self, profile: &str) -> Res<()> {
        let p = self.paths();
        let mut conf = read_ini(&p.config)?;
        let profile_section = format!("profile {profile}");
        let sso_session = conf
            .section(&profile_section)
            .or_else(|| conf.section(profile))
            .and_then(|s| s.get_nonempty("sso_session"))
            .map(str::to_string);
        // Remove the sso-session block only if no other profile references it.
        if let Some(sess) = sso_session {
            let referenced = conf.sections.iter().any(|s| {
                s.name != profile_section
                    && s.name != profile
                    && s.get("sso_session") == Some(sess.as_str())
            });
            if !referenced {
                conf.remove_section(&format!("sso-session {sess}"));
            }
        }
        conf.remove_section(&profile_section);
        conf.remove_section(profile);
        write_ini_atomic(&p.config, &conf)?;

        let mut cred = read_ini(&p.credentials)?;
        if cred.remove_section(profile) {
            write_ini_atomic(&p.credentials, &cred)?;
        }
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // IAM Identity Center token cache
    // -----------------------------------------------------------------------------------------

    /// CLI/botocore SSO cache filename: `~/.aws/sso/cache/<sha1>.json`. With `sso_session` in
    /// config, botocore hashes the **session name**, not the start URL.
    pub fn sso_cache_file_path(&self, start_url: &str, session_name: Option<&str>) -> PathBuf {
        let key = session_name
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(start_url);
        let hash = hex::encode(Sha1::digest(key.as_bytes()));
        self.paths()
            .dir
            .join("sso")
            .join("cache")
            .join(format!("{hash}.json"))
    }

    pub fn write_sso_login_cache(&self, p: &SsoCacheParams) -> Res<()> {
        let file = self.sso_cache_file_path(p.start_url, Some(p.sso_session_name));
        if let Some(dir) = file.parent() {
            create_dir_private(dir)
                .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
        }
        let mut payload = serde_json::Map::new();
        for (k, v) in [
            ("startUrl", p.start_url),
            ("region", p.region),
            ("accessToken", p.access_token),
            ("expiresAt", p.expires_at),
            ("clientId", p.client_id),
            ("clientSecret", p.client_secret),
        ] {
            payload.insert(k.into(), Value::String(v.into()));
        }
        if let Some(r) = p.refresh_token.filter(|s| !s.is_empty()) {
            payload.insert("refreshToken".into(), Value::String(r.into()));
        }
        if let Some(r) = p.registration_expires_at.filter(|s| !s.is_empty()) {
            payload.insert("registrationExpiresAt".into(), Value::String(r.into()));
        }
        write_private(&file, Value::Object(payload).to_string().as_bytes())
            .map_err(|e| format!("Could not write the SSO token cache: {e}"))
    }

    /// Deletes the SSO token cache file this app wrote for a session.
    pub fn delete_sso_login_cache(&self, start_url: &str, session_name: Option<&str>) -> bool {
        fs::remove_file(self.sso_cache_file_path(start_url, session_name)).is_ok()
    }
}

/// `arn:aws:iam::123456789012:user/alice` -> `123456789012`.
pub fn account_id_from_login_session(session: &str) -> Option<String> {
    let mut parts = session.splitn(6, ':');
    let arn = parts.next()?;
    let partition = parts.next()?;
    let service = parts.next()?;
    let region = parts.next()?;
    let account = parts.next()?;
    parts.next()?;
    let partition_ok = partition
        .strip_prefix("aws")
        .is_some_and(|rest| rest.chars().all(|c| c.is_ascii_lowercase() || c == '-'));
    let service_ok = !service.is_empty() && service.chars().all(|c| c.is_ascii_lowercase());
    let account_ok = account.len() == 12 && account.chars().all(|c| c.is_ascii_digit());
    (arn == "arn" && partition_ok && service_ok && region.is_empty() && account_ok)
        .then(|| account.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::login_session::tests::{cache_file, jwt, SESSION};
    use crate::login_session::SignInTimeSource;
    use serde_json::json;

    const KEY_ID: &str = "AKIAIOSFODNN7EXAMPLE";
    const SECRET: &str = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const OTHER_ID: &str = "AKIAOTHERUSERKEY0001";
    const OTHER_SECRET: &str = "otherSecretValueThatBelongsToTheUser0000";

    /// A temporary home directory; the real `~/.aws` is never touched.
    struct TempHome {
        dir: tempfile::TempDir,
        files: AwsFiles,
    }

    impl TempHome {
        fn new() -> Self {
            Self::with_vars(HashMap::new())
        }

        fn with_vars(vars: HashMap<String, String>) -> Self {
            let dir = tempfile::tempdir().unwrap();
            fs::create_dir_all(dir.path().join(".aws")).unwrap();
            let files = AwsFiles::new(AwsEnv {
                home: dir.path().to_path_buf(),
                vars,
            });
            Self { dir, files }
        }

        fn aws(&self) -> PathBuf {
            self.dir.path().join(".aws")
        }

        fn credentials(&self) -> PathBuf {
            self.aws().join("credentials")
        }

        fn config(&self) -> PathBuf {
            self.aws().join("config")
        }

        fn write(&self, path: &Path, text: &str) {
            fs::write(path, text).unwrap();
        }
    }

    fn read(path: &Path) -> String {
        fs::read_to_string(path).unwrap_or_default()
    }

    /// Every file under `dir` (recursive) concatenated, to search for leaked key material.
    fn all_files_text(dir: &Path) -> String {
        let mut out = String::new();
        for e in fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            if p.is_dir() {
                out.push_str(&all_files_text(&p));
            } else {
                out.push_str(&read(&p));
                out.push('\n');
            }
        }
        out
    }

    fn keys(id: &str, secret: &str) -> String {
        format!("aws_access_key_id = {id}\naws_secret_access_key = {secret}\n")
    }

    #[test]
    fn write_refuses_to_add_key_fields_and_leaves_file_untouched() {
        let h = TempHome::new();
        h.write(
            &h.credentials(),
            &format!("[other]\n{}", keys(OTHER_ID, OTHER_SECRET)),
        );
        let before = read(&h.credentials());
        let next = IniDoc::parse(&format!(
            "[other]\n{}[prod]\n{}",
            keys(OTHER_ID, OTHER_SECRET),
            keys(KEY_ID, SECRET)
        ));
        let err = write_ini_atomic(&h.credentials(), &next).unwrap_err();
        assert!(err.contains("Refusing to write AWS access keys"));
        assert_eq!(read(&h.credentials()), before);
        assert!(!with_suffix(&h.credentials(), ".tmp").exists());
    }

    #[test]
    fn write_refuses_to_copy_an_existing_key_into_another_section() {
        let h = TempHome::new();
        h.write(
            &h.credentials(),
            &format!("[prod]\n{}", keys(KEY_ID, SECRET)),
        );
        let next = IniDoc::parse(&format!(
            "[prod]\n{}[default]\n{}",
            keys(KEY_ID, SECRET),
            keys(KEY_ID, SECRET)
        ));
        assert!(write_ini_atomic(&h.credentials(), &next).is_err());
    }

    #[test]
    fn write_may_keep_or_remove_existing_keys_and_scrubs_the_backup() {
        let h = TempHome::new();
        h.write(
            &h.credentials(),
            &format!(
                "[other]\n{}[prod]\n{}",
                keys(OTHER_ID, OTHER_SECRET),
                keys(KEY_ID, SECRET)
            ),
        );
        let next = IniDoc::parse(&format!("[other]\n{}", keys(OTHER_ID, OTHER_SECRET)));
        write_ini_atomic(&h.credentials(), &next).unwrap();
        let now = read(&h.credentials());
        assert!(now.contains(OTHER_ID));
        assert!(!now.contains(KEY_ID));
        // The removed key must not survive in the .bak either.
        let bak = read(&with_suffix(&h.credentials(), ".bak"));
        assert!(!bak.contains(KEY_ID));
        assert!(!bak.contains("wJalrXUtnFEMI"));
        assert!(bak.contains(OTHER_ID));
    }

    #[test]
    fn backup_keeps_previous_content_when_no_key_is_removed() {
        let h = TempHome::new();
        h.write(&h.config(), "[profile a]\nregion = us-east-1\n");
        h.files
            .upsert_login_profile_config("a", "eu-west-1", "json")
            .unwrap();
        assert_eq!(
            read(&with_suffix(&h.config(), ".bak")),
            "[profile a]\nregion = us-east-1\n"
        );
        assert!(read(&h.config()).contains("region = eu-west-1"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(h.config()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn no_writer_produces_key_fields() {
        let h = TempHome::new();
        let f = &h.files;
        f.upsert_sso_profile_config(&SsoProfileParams {
            profile_name: "sso1",
            sso_session_name: "sso1-session",
            sso_account_id: "123456789012",
            sso_role_name: "Admin",
            sso_start_url: "https://example.awsapps.com/start",
            sso_region: "us-east-1",
            region: "us-east-1",
            output: "json",
        })
        .unwrap();
        f.prepare_login_profile_config("dev", "eu-west-1", "json")
            .unwrap();
        f.set_login_session("dev", Some(SESSION)).unwrap();
        f.upsert_login_profile_config("dev", "eu-west-1", "table")
            .unwrap();
        f.set_default_from_profile("dev").unwrap();
        f.set_default_from_profile("sso1").unwrap();
        f.write_sso_login_cache(&SsoCacheParams {
            start_url: "https://example.awsapps.com/start",
            sso_session_name: "sso1-session",
            region: "us-east-1",
            client_id: "cid",
            client_secret: "csecret",
            access_token: "token",
            refresh_token: None,
            expires_at: "2026-12-11T20:00:00.000Z",
            registration_expires_at: None,
        })
        .unwrap();
        f.delete_profile("sso1").unwrap();
        let everything = all_files_text(&h.aws());
        for field in KEY_FIELDS {
            assert!(!everything.contains(field), "{field} was written");
        }
    }

    #[test]
    fn login_default_reuses_session_and_region_and_drops_static_keys() {
        let h = TempHome::new();
        h.write(
            &h.config(),
            &format!(
                "[profile dev]\nlogin_session = {SESSION}\nregion = eu-west-1\noutput = json\n"
            ),
        );
        h.write(
            &h.credentials(),
            &format!(
                "[default]\n{}[other]\n{}",
                keys(KEY_ID, SECRET),
                keys(OTHER_ID, OTHER_SECRET)
            ),
        );
        h.files.set_default_from_profile("dev").unwrap();
        let conf = IniDoc::parse(&read(&h.config()));
        assert_eq!(
            conf.section("default").unwrap().entries,
            vec![
                ("login_session".to_string(), SESSION.to_string()),
                ("region".to_string(), "eu-west-1".to_string()),
                ("output".to_string(), "json".to_string()),
            ]
        );
        let cred = IniDoc::parse(&read(&h.credentials()));
        assert!(!cred.has_section("default"));
        assert_eq!(
            cred.section("other").unwrap().get("aws_access_key_id"),
            Some(OTHER_ID)
        );
        assert!(!read(&with_suffix(&h.credentials(), ".bak")).contains(KEY_ID));
    }

    #[test]
    fn refuses_to_make_an_access_key_profile_the_default() {
        let h = TempHome::new();
        h.write(
            &h.credentials(),
            &format!("[prod]\n{}", keys(KEY_ID, SECRET)),
        );
        let err = h.files.set_default_from_profile("prod").unwrap_err();
        assert!(err.contains("no longer"));
        assert!(!IniDoc::parse(&read(&h.credentials())).has_section("default"));
    }

    #[test]
    fn prepare_login_strips_conflicting_settings_and_refuses_static_keys() {
        let h = TempHome::new();
        h.write(
            &h.config(),
            &format!("[profile dev]\nlogin_session = {SESSION}\ncredential_process = x\nsso_session = s\nregion = us-east-1\ncli_pager =\n"),
        );
        let previous = h
            .files
            .prepare_login_profile_config("dev", "eu-west-1", "json")
            .unwrap();
        assert_eq!(previous.as_deref(), Some(SESSION));
        let conf = IniDoc::parse(&read(&h.config()));
        assert_eq!(
            conf.section("profile dev").unwrap().entries,
            vec![
                ("cli_pager".to_string(), String::new()),
                ("region".to_string(), "eu-west-1".to_string()),
                ("output".to_string(), "json".to_string()),
            ]
        );
        h.write(
            &h.credentials(),
            &format!("[dev]\n{}", keys(KEY_ID, SECRET)),
        );
        let err = h
            .files
            .prepare_login_profile_config("dev", "eu-west-1", "json")
            .unwrap_err();
        assert!(err.contains("access keys"));
    }

    #[test]
    fn delete_profile_keeps_shared_sso_sessions() {
        let h = TempHome::new();
        h.write(
            &h.config(),
            "[profile a]\nsso_session = s\n[profile b]\nsso_session = s\n[sso-session s]\nsso_region = us-east-1\n[profile c]\nsso_session = t\n[sso-session t]\nsso_region = us-east-1\n",
        );
        h.files.delete_profile("a").unwrap();
        h.files.delete_profile("c").unwrap();
        let conf = IniDoc::parse(&read(&h.config()));
        assert!(conf.has_section("sso-session s"));
        assert!(!conf.has_section("sso-session t"));
        assert!(!conf.has_section("profile a"));
        assert!(conf.has_section("profile b"));
    }

    #[test]
    fn login_cache_is_keyed_by_sha256_of_session_and_honours_override() {
        let h = TempHome::new();
        let hash = hex::encode(Sha256::digest(SESSION.as_bytes()));
        assert_eq!(
            h.files.login_cache_file_path(SESSION),
            h.dir
                .path()
                .join(".aws")
                .join("login")
                .join("cache")
                .join(format!("{hash}.json"))
        );
        let custom = h.dir.path().join("custom-cache");
        let h2 = TempHome::with_vars(HashMap::from([(
            "AWS_LOGIN_CACHE_DIRECTORY".to_string(),
            custom.display().to_string(),
        )]));
        assert_eq!(
            h2.files.login_cache_file_path(SESSION),
            custom.join(format!("{hash}.json"))
        );
        assert_eq!(
            account_id_from_login_session(SESSION).as_deref(),
            Some("123456789012")
        );
        assert_eq!(
            account_id_from_login_session("arn:aws-us-gov:iam::123456789012:role/x").as_deref(),
            Some("123456789012")
        );
        assert_eq!(
            account_id_from_login_session("arn:aws:iam::12345:user/x"),
            None
        );
        assert_eq!(account_id_from_login_session("nonsense"), None);
    }

    #[test]
    fn login_cache_dir_expands_variables_and_home() {
        let env = AwsEnv {
            home: PathBuf::from("/home/u"),
            vars: HashMap::from([
                (
                    "AWS_LOGIN_CACHE_DIRECTORY".to_string(),
                    "$BASE/${SUB}/%LEAF%/$MISSING".to_string(),
                ),
                ("BASE".to_string(), "/data".to_string()),
                ("SUB".to_string(), "aws".to_string()),
                ("LEAF".to_string(), "cache".to_string()),
            ]),
        };
        assert_eq!(
            env.login_cache_dir(),
            PathBuf::from("/data/aws/cache/$MISSING")
        );
        let tilde = AwsEnv {
            home: PathBuf::from("/home/u"),
            vars: HashMap::from([("AWS_LOGIN_CACHE_DIRECTORY".to_string(), "~/lc".to_string())]),
        };
        assert_eq!(tilde.login_cache_dir(), PathBuf::from("/home/u/lc"));
    }

    #[test]
    fn honours_aws_config_file_and_shared_credentials_file() {
        let env = AwsEnv {
            home: PathBuf::from("/home/u"),
            vars: HashMap::from([
                ("AWS_CONFIG_FILE".to_string(), "/x/config".to_string()),
                (
                    "AWS_SHARED_CREDENTIALS_FILE".to_string(),
                    "~/creds".to_string(),
                ),
            ]),
        };
        let p = env.paths();
        assert_eq!(p.config, PathBuf::from("/x/config"));
        assert_eq!(p.credentials, PathBuf::from("/home/u/creds"));
        let d = AwsEnv {
            home: PathBuf::from("/home/u"),
            vars: HashMap::new(),
        }
        .paths();
        assert_eq!(d.config, PathBuf::from("/home/u/.aws/config"));
        assert_eq!(d.credentials, PathBuf::from("/home/u/.aws/credentials"));
    }

    #[test]
    fn scrubs_legacy_key_from_profile_default_copy_and_every_bak_and_tmp() {
        let h = TempHome::new();
        let legacy = keys(KEY_ID, SECRET);
        let other = keys(OTHER_ID, OTHER_SECRET);
        h.write(
            &h.credentials(),
            &format!("[prod]\n{legacy}[default]\n{legacy}[other]\n{other}"),
        );
        h.write(
            &with_suffix(&h.credentials(), ".bak"),
            &format!("[prod]\n{legacy}[default]\n{legacy}"),
        );
        h.write(
            &with_suffix(&h.credentials(), ".tmp"),
            &format!("[prod]\n{legacy}"),
        );
        h.write(
            &h.config(),
            "[profile prod]\nregion = us-east-1\n[default]\nregion = us-east-1\n",
        );
        h.write(
            &with_suffix(&h.config(), ".bak"),
            &format!("[default]\n{legacy}region = us-east-1\n"),
        );

        let changed = h.files.scrub_access_key("prod", Some(KEY_ID), None);
        assert!(changed.len() >= 3, "{changed:?}");

        let everything = all_files_text(&h.aws());
        assert!(!everything.contains(KEY_ID));
        assert!(!everything.contains(SECRET));
        // Unrelated user keys are kept.
        let cred = IniDoc::parse(&read(&h.credentials()));
        assert_eq!(
            cred.section("other").unwrap().get("aws_access_key_id"),
            Some(OTHER_ID)
        );
        // Empty leftovers are deleted; non-key settings survive.
        assert!(!with_suffix(&h.credentials(), ".bak").exists());
        assert!(!with_suffix(&h.credentials(), ".tmp").exists());
        let conf_bak = IniDoc::parse(&read(&with_suffix(&h.config(), ".bak")));
        assert_eq!(
            conf_bak.section("default").unwrap().get("region"),
            Some("us-east-1")
        );
        assert!(!h.files.profile_has_static_keys("prod").unwrap());
    }

    #[test]
    fn finds_the_key_by_profile_name_when_the_stored_secret_is_unreadable() {
        let h = TempHome::new();
        h.write(
            &h.credentials(),
            &format!(
                "[prod]\n{}[default]\n{}",
                keys(KEY_ID, SECRET),
                keys(KEY_ID, SECRET)
            ),
        );
        h.files.scrub_access_key("prod", None, None);
        assert!(!all_files_text(&h.aws()).contains(SECRET));
    }

    #[test]
    fn reads_login_session_info_without_returning_token_values() {
        let h = TempHome::new();
        let now = crate::time::now_ms();
        assert_eq!(h.files.read_login_session_info(SESSION, now), (false, None));
        let file = h.files.login_cache_file_path(SESSION);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        let sign_in = now - 3_600_000;
        let id_token = jwt(json!({"iat": sign_in / 1000}));
        fs::write(
            &file,
            cache_file(&id_token, "2026-12-11T20:10:00Z").to_string(),
        )
        .unwrap();
        let (exists, est) = h.files.read_login_session_info(SESSION, now);
        assert!(exists);
        let est = est.unwrap();
        assert_eq!(est.source, SignInTimeSource::IdToken);
        assert!(!format!("{est:?}").contains("fake"));

        fs::write(&file, "{not json").unwrap();
        let (exists, est) = h.files.read_login_session_info(SESSION, now);
        assert!(exists);
        assert_ne!(est.unwrap().source, SignInTimeSource::IdToken);
        assert!(h.files.delete_login_cache_file(SESSION));
        assert!(!h.files.login_cache_exists(SESSION));
    }

    #[test]
    fn sso_cache_file_is_keyed_by_session_name_else_start_url() {
        let h = TempHome::new();
        let by_session = h
            .files
            .sso_cache_file_path("https://x.awsapps.com/start", Some("my-sso"));
        assert!(by_session.ends_with(format!("{}.json", hex::encode(Sha1::digest(b"my-sso")))));
        let by_url = h
            .files
            .sso_cache_file_path("https://x.awsapps.com/start", Some("  "));
        assert!(by_url.ends_with(format!(
            "{}.json",
            hex::encode(Sha1::digest(b"https://x.awsapps.com/start"))
        )));
    }
}
