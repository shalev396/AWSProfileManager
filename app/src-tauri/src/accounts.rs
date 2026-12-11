//! Account management: the Rust port of the Electron `accountService.ts`.
//!
//! Profiles get credentials only through AWS sign-in (`aws login`) or IAM Identity Center.
//! Legacy access-key (`iam`) accounts are read-only: they can only be removed or converted.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};

use rusqlite::Connection;
use serde::Serialize;
use tokio::sync::watch;

use crate::aws_cli::{
    assert_profile_name, assert_region, AwsCli, AwsCliStatus, CallerIdentity, LoginArgs,
    LoginControl,
};
use crate::aws_files::{account_id_from_login_session, AwsFiles, SsoCacheParams, SsoProfileParams};
use crate::db::{self, AccountPatch, AccountRow, AuthType};
use crate::login_session::SignInTimeSource;
use crate::secrets::{SecretStore, SsoSecret};
use crate::session_duration::{
    check_signin_session_duration, is_check_current, parse_session_duration_check,
    session_check_key, DEFAULT_SIGNIN_SESSION_SECONDS,
};
use crate::sso::{is_oidc_registration_expired, AwsError, SsoClient};
use crate::time::{iso_from_ms, now_iso, now_ms, parse_iso_ms};
use crate::Res;

const LEGACY_ERROR: &str =
    "This profile uses long-lived access keys, which are no longer supported. \
     Convert it to AWS sign-in or remove the keys (Settings → Legacy access keys).";
const OUTPUT_FORMATS: [&str; 5] = ["json", "text", "table", "yaml", "yaml-stream"];
/// Refresh the OIDC access token this long before it expires.
const SSO_ACCESS_REFRESH_SKEW_MS: i64 = 60_000;

fn normalize_output(output: &str) -> String {
    if OUTPUT_FORMATS.contains(&output) {
        output.to_string()
    } else {
        "json".to_string()
    }
}

fn mask_access_key_id(id: &str) -> String {
    if id.len() > 8 && id.is_ascii() {
        format!("{}…{}", &id[..4], &id[id.len() - 4..])
    } else {
        "…".to_string()
    }
}

/// Returned to the webview: no secret fields.
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AccountSummary {
    pub id: String,
    pub name: String,
    pub auth_type: Option<AuthType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aws_account_id: Option<String>,
    pub profile_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_name: Option<String>,
    pub region: String,
    pub output: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sso_region: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sso_session_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logo_path: Option<String>,
    /// AWS sign-in: the CLI login cache exists and the session has not (by estimate) run out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signed_in: Option<bool>,
    /// When the user has to sign in again in the browser (AWS sign-in: estimated).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_expiry_estimated: Option<bool>,
    /// 'id-token' | 'file-created' | 'file-modified'.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_expiry_source: Option<String>,
    /// AWS sign-in: session length used for the countdown (from IAM, or the 12 h default).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_duration_seconds: Option<i64>,
    /// AWS sign-in: true when the session length was read from IAM.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_duration_verified: Option<bool>,
    /// AWS sign-in: shown on hover, e.g. why the length could not be verified.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_duration_detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy: Option<bool>,
    pub created_at: String,
    pub updated_at: String,
}

fn nonempty(s: &str) -> Option<String> {
    (!s.is_empty()).then(|| s.to_string())
}

impl AccountSummary {
    fn from_row(r: &AccountRow) -> Self {
        Self {
            id: r.id.clone(),
            name: r.name.clone(),
            auth_type: Some(r.auth_type),
            aws_account_id: nonempty(&r.aws_account_id),
            profile_name: r.profile_name.clone(),
            role_name: nonempty(&r.role_name),
            region: r.region.clone(),
            output: r.output.clone(),
            start_url: nonempty(&r.start_url),
            sso_region: nonempty(&r.sso_region),
            sso_session_name: nonempty(&r.sso_session_name),
            expires_at: r.expires_at.clone(),
            logo_path: r.logo_path.clone(),
            legacy: (r.auth_type == AuthType::Iam).then_some(true),
            created_at: r.created_at.clone(),
            updated_at: r.updated_at.clone(),
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyKeyAccount {
    pub id: String,
    pub name: String,
    pub profile_name: String,
    pub region: String,
    /// e.g. `AKIA…WXYZ` so the user can find the key in the IAM console; null if unknown.
    pub access_key_id_masked: Option<String>,
    /// Whether the credentials or config file still holds static keys for this profile.
    pub keys_on_disk: bool,
    pub is_active: bool,
}

#[derive(Debug, Default)]
pub struct SwitchResult {
    pub verified: bool,
    pub identity: Option<CallerIdentity>,
    pub error: Option<String>,
    pub requires_sso_login: bool,
    pub requires_aws_login: bool,
}

#[derive(Debug, Clone, Default)]
pub struct LoginInput {
    pub profile_name: String,
    pub display_name: Option<String>,
    pub region: String,
    pub output: String,
    /// `None` = unchanged, `Some("")` = clear, otherwise an already validated path.
    pub logo_path: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct SsoInput {
    pub profile_name: String,
    pub display_name: Option<String>,
    pub sso_start_url: String,
    pub sso_account_id: String,
    pub sso_role_name: String,
    pub sso_region: String,
    pub sso_session_name: Option<String>,
    pub region: String,
    pub output: String,
    pub logo_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAuthorizationStarted {
    pub user_code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_uri: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_uri_complete: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in: Option<i64>,
}

pub struct SsoLoginHooks {
    pub on_started: Box<dyn Fn(&DeviceAuthorizationStarted) + Send + Sync>,
    pub open_url: Box<dyn Fn(&str) + Send + Sync>,
}

/// Validates IAM Identity Center fields before they are written to `~/.aws/config`.
fn validate_sso_input(input: &SsoInput) -> Res<()> {
    if input.sso_start_url.is_empty()
        || input.sso_account_id.is_empty()
        || input.sso_role_name.is_empty()
    {
        return Err("SSO Start URL, Account ID, and Role Name are required".into());
    }
    let url_ok = url::Url::parse(&input.sso_start_url)
        .is_ok_and(|u| u.scheme() == "https" && u.host_str().is_some())
        && !input.sso_start_url.chars().any(char::is_whitespace);
    if !url_ok {
        return Err("SSO Start URL must be an https:// URL".into());
    }
    if input.sso_account_id.len() != 12 || !input.sso_account_id.chars().all(|c| c.is_ascii_digit())
    {
        return Err("SSO Account ID must be 12 digits".into());
    }
    let role_ok = input.sso_role_name.len() <= 64
        && input
            .sso_role_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "+=,.@_-".contains(c));
    if !role_ok {
        return Err("Invalid SSO role name".into());
    }
    assert_region(&input.region)?;
    assert_region(&input.sso_region)
        .map_err(|_| "Invalid SSO region (expected something like us-east-1)".to_string())?;
    if let Some(name) = &input.sso_session_name {
        let ok = name.len() <= 100 && !name.chars().any(|c| c.is_control() || c == '[' || c == ']');
        if !ok {
            return Err("Invalid SSO session name".into());
        }
    }
    Ok(())
}

struct SignInEntry {
    control: Option<LoginControl>,
    cancelled: bool,
    finished: watch::Receiver<bool>,
}

pub struct AccountService {
    conn: Mutex<Connection>,
    pub files: AwsFiles,
    pub cli: AwsCli,
    pub secrets: SecretStore,
    sso: SsoClient,
    pub logos_dir: PathBuf,
    logins: Mutex<HashMap<String, SignInEntry>>,
    self_ref: OnceLock<Weak<AccountService>>,
    duration_checks: Mutex<HashSet<String>>,
    session_info_listener: OnceLock<Box<dyn Fn() + Send + Sync>>,
}

impl AccountService {
    pub fn new(
        conn: Connection,
        files: AwsFiles,
        cli: AwsCli,
        secrets: SecretStore,
        logos_dir: PathBuf,
    ) -> Self {
        Self {
            conn: Mutex::new(conn),
            files,
            cli,
            secrets,
            sso: SsoClient::new(),
            logos_dir,
            logins: Mutex::new(HashMap::new()),
            self_ref: OnceLock::new(),
            duration_checks: Mutex::new(HashSet::new()),
            session_info_listener: OnceLock::new(),
        }
    }

    /// Runs `f` with the database. Never held across an `.await`.
    pub fn db<T>(&self, f: impl FnOnce(&Connection) -> Res<T>) -> Res<T> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "Database lock poisoned".to_string())?;
        f(&conn)
    }

    fn row(&self, id: &str) -> Res<Option<AccountRow>> {
        self.db(|c| db::get_by_id(c, id))
    }

    fn patch(&self, id: &str, patch: AccountPatch) -> Res<()> {
        self.db(|c| db::update_account(c, id, patch))
    }

    pub fn active_account_id(&self) -> Res<Option<String>> {
        self.db(db::get_active_account_id)
    }

    fn is_active(&self, id: &str) -> Res<bool> {
        Ok(self.active_account_id()?.as_deref() == Some(id))
    }

    fn clear_active_if(&self, id: &str) -> Res<()> {
        if self.is_active(id)? {
            self.db(|c| db::set_active_account_id(c, None))?;
        }
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // Secrets
    // -----------------------------------------------------------------------------------------

    /// Stored SSO tokens. `None` when there is no row or it cannot be read (e.g. written by the
    /// Electron version), which means "not signed in".
    fn sso_secret(&self, row: &AccountRow) -> Res<Option<SsoSecret>> {
        let Some(blob) = self.db(|c| db::get_secret_blob(c, &row.secret_key))? else {
            return Ok(None);
        };
        self.secrets.open(&row.secret_key, &blob)
    }

    fn save_sso_secret(&self, row: &AccountRow, secret: &SsoSecret) -> Res<()> {
        let blob = self.secrets.seal(&row.secret_key, secret)?;
        self.db(|c| db::save_secret_blob(c, &row.secret_key, &blob))
    }

    fn delete_secret(&self, secret_key: &str) -> Res<()> {
        self.db(|c| {
            db::delete_secret(c, secret_key)?;
            db::compact(c);
            Ok(())
        })
    }

    // -----------------------------------------------------------------------------------------
    // Listing
    // -----------------------------------------------------------------------------------------

    /// Accounts for the UI. For IAM Identity Center the stored token expiry is the source of
    /// truth; for AWS sign-in, `signedIn` is whether the CLI's login cache file exists.
    pub fn list_summaries(&self) -> Res<Vec<AccountSummary>> {
        let rows = self.db(db::list_accounts)?;
        let mut out = Vec::with_capacity(rows.len());
        for row in rows {
            let mut s = AccountSummary::from_row(&row);
            match row.auth_type {
                AuthType::Iam => {}
                AuthType::Login => self.fill_login_session_status(&row.profile_name, &mut s),
                AuthType::Sso => {
                    let secret = if self.secrets.is_available() {
                        self.sso_secret(&row).ok().flatten()
                    } else {
                        None
                    };
                    match secret
                        .as_ref()
                        .and_then(|x| x.access_token_expires_at.clone())
                    {
                        Some(exp) if parse_iso_ms(&exp).is_some() => {
                            if row.expires_at.as_deref() != Some(exp.as_str()) {
                                self.patch(
                                    &row.id,
                                    AccountPatch {
                                        expires_at: Some(Some(exp.clone())),
                                        ..Default::default()
                                    },
                                )?;
                            }
                            s.expires_at = Some(exp);
                        }
                        _ if secret.as_ref().is_none_or(|x| x.access_token.is_none()) => {
                            // No readable tokens: show as signed out rather than a stale expiry.
                            s.expires_at = None;
                        }
                        _ => {}
                    }
                }
            }
            out.push(s);
        }
        Ok(out)
    }

    /// Signed-in state plus the estimated time until `aws login` is needed again. A cache file
    /// whose estimated session end has passed counts as signed out.
    fn fill_login_session_status(&self, profile: &str, s: &mut AccountSummary) {
        s.signed_in = Some(false);
        let Ok(Some(session)) = self.files.get_login_session(profile) else {
            return;
        };
        let now = now_ms();
        let (exists, estimate) = self.files.read_login_session_info(&session, now);
        if !exists {
            return;
        }
        let Some(est) = estimate else {
            s.signed_in = Some(true);
            return;
        };
        let Some(signed_in_ms) = parse_iso_ms(&est.signed_in_at) else {
            s.signed_in = Some(true);
            return;
        };
        let key = session_check_key(&session);
        let stored = parse_session_duration_check(
            self.db(|c| db::get_setting(c, &key))
                .ok()
                .flatten()
                .as_deref(),
        );
        let check = stored
            .as_ref()
            .filter(|c| c.signed_in_at == est.signed_in_at);
        let duration = check.map_or(DEFAULT_SIGNIN_SESSION_SECONDS, |c| c.duration_seconds);
        let expires_ms = signed_in_ms + duration * 1000;
        let signed_in = expires_ms > now;
        if signed_in && !is_check_current(stored.as_ref(), &est.signed_in_at, now) {
            self.schedule_session_duration_check(profile, &session, &est.signed_in_at);
        }
        let verified = check.is_some_and(|c| c.verified);
        s.signed_in = Some(signed_in);
        s.session_expires_at = Some(iso_from_ms(expires_ms));
        // Exact only when the length was read from IAM and the sign-in time from the token.
        s.session_expiry_estimated = Some(!(verified && est.source == SignInTimeSource::IdToken));
        s.session_expiry_source = Some(est.source.as_str().to_string());
        s.session_duration_seconds = Some(duration);
        s.session_duration_verified = Some(verified);
        s.session_duration_detail = Some(check.map_or_else(
            || {
                "Checking the session length set in IAM. Using the AWS default of 12 hours until then."
                    .to_string()
            },
            |c| c.detail.clone(),
        ));
    }

    /// Registers the shared handle so background work can be started, and the callback run when
    /// a background session-length check finished (the UI and tray should refresh).
    pub fn attach(self: &Arc<Self>, on_session_info_changed: impl Fn() + Send + Sync + 'static) {
        let _ = self.self_ref.set(Arc::downgrade(self));
        let _ = self
            .session_info_listener
            .set(Box::new(on_session_info_changed));
    }

    /// Reads the session length from IAM in the background (once per browser sign-in; failures
    /// are retried after 30 minutes) and saves it.
    fn schedule_session_duration_check(&self, profile: &str, session: &str, signed_in_at: &str) {
        let Some(svc) = self.self_ref.get().and_then(Weak::upgrade) else {
            return;
        };
        let in_flight = format!("{session}|{signed_in_at}");
        if !self
            .duration_checks
            .lock()
            .expect("lock")
            .insert(in_flight.clone())
        {
            return;
        }
        let (profile, key, signed_in_at) = (
            profile.to_string(),
            session_check_key(session),
            signed_in_at.to_string(),
        );
        tauri::async_runtime::spawn(async move {
            let check =
                check_signin_session_duration(&svc.cli, &profile, &signed_in_at, now_ms()).await;
            if let Ok(json) = serde_json::to_string(&check) {
                let _ = svc.db(|c| db::set_setting(c, &key, &json));
            }
            svc.duration_checks.lock().expect("lock").remove(&in_flight);
            if let Some(listener) = svc.session_info_listener.get() {
                listener();
            }
        });
    }

    fn is_login_signed_in(&self, profile: &str) -> bool {
        matches!(self.files.get_login_session(profile), Ok(Some(s)) if self.files.login_cache_exists(&s))
    }

    pub fn public_edit_fields(&self, id: &str) -> Res<AccountSummary> {
        self.row(id)?
            .map(|r| AccountSummary::from_row(&r))
            .ok_or_else(|| "Account not found".into())
    }

    // -----------------------------------------------------------------------------------------
    // Logos
    // -----------------------------------------------------------------------------------------

    fn safe_logo_name(profile: &str) -> String {
        profile
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    }

    fn copy_logo_to_store(&self, source: &str, profile: &str) -> Res<String> {
        let src = Path::new(source);
        let logos = fs::canonicalize(&self.logos_dir).unwrap_or_else(|_| self.logos_dir.clone());
        if fs::canonicalize(src).is_ok_and(|real| crate::security::is_inside_dir(&real, &logos)) {
            return Ok(source.to_string());
        }
        fs::create_dir_all(&self.logos_dir).map_err(|e| e.to_string())?;
        let ext = src
            .extension()
            .map(|e| e.to_string_lossy().into_owned())
            .unwrap_or_else(|| "png".into());
        let dest = self
            .logos_dir
            .join(format!("{}.{ext}", Self::safe_logo_name(profile)));
        fs::copy(src, &dest).map_err(|e| e.to_string())?;
        Ok(dest.display().to_string())
    }

    fn remove_stored_logo(&self, profile: &str) {
        let prefix = format!("{}.", Self::safe_logo_name(profile));
        let Ok(entries) = fs::read_dir(&self.logos_dir) else {
            return;
        };
        for e in entries.flatten() {
            if e.file_type().is_ok_and(|t| t.is_file())
                && e.file_name().to_string_lossy().starts_with(&prefix)
            {
                let _ = fs::remove_file(e.path());
            }
        }
    }

    /// New logo value for an update: unchanged, cleared, or a fresh copy in the logo store.
    fn next_logo(&self, input: Option<&str>, row: &AccountRow) -> Option<String> {
        match input {
            None => row.logo_path.clone(),
            Some("") => {
                self.remove_stored_logo(&row.profile_name);
                None
            }
            Some(path) => self
                .copy_logo_to_store(path, &row.profile_name)
                .ok()
                .or_else(|| row.logo_path.clone()),
        }
    }

    // -----------------------------------------------------------------------------------------
    // Writing AWS files
    // -----------------------------------------------------------------------------------------

    /// Writes the profile's non-secret config to `~/.aws/config` (and the SSO token cache when
    /// signed in). Never writes access keys; legacy accounts are not materialized.
    fn materialize(&self, row: &AccountRow, secret: Option<&SsoSecret>) -> Res<()> {
        match row.auth_type {
            AuthType::Login => {
                self.files
                    .upsert_login_profile_config(&row.profile_name, &row.region, &row.output)
            }
            AuthType::Iam => Ok(()),
            AuthType::Sso => {
                let session = row.effective_session_name();
                let sso_region = row.effective_sso_region();
                let role = if row.role_name.is_empty() {
                    &row.profile_name
                } else {
                    &row.role_name
                };
                self.files.upsert_sso_profile_config(&SsoProfileParams {
                    profile_name: &row.profile_name,
                    sso_session_name: &session,
                    sso_account_id: &row.aws_account_id,
                    sso_role_name: role,
                    sso_start_url: &row.start_url,
                    sso_region: &sso_region,
                    region: &row.region,
                    output: &row.output,
                })?;
                if let Some(s) = secret {
                    if let (Some(token), Some(client_id), Some(client_secret)) =
                        (&s.access_token, &s.oidc_client_id, &s.oidc_client_secret)
                    {
                        if !row.start_url.is_empty() {
                            let expires = s
                                .access_token_expires_at
                                .clone()
                                .unwrap_or_else(|| iso_from_ms(now_ms() + 3_600_000));
                            self.files.write_sso_login_cache(&SsoCacheParams {
                                start_url: &row.start_url,
                                sso_session_name: &session,
                                region: &sso_region,
                                client_id,
                                client_secret,
                                access_token: token,
                                refresh_token: s.refresh_token.as_deref(),
                                expires_at: &expires,
                                registration_expires_at: s.oidc_registration_expires_at.as_deref(),
                            })?;
                        }
                    }
                }
                Ok(())
            }
        }
    }

    // -----------------------------------------------------------------------------------------
    // AWS sign-in (`aws login`) accounts
    // -----------------------------------------------------------------------------------------

    pub async fn aws_cli_status(&self, force: bool) -> AwsCliStatus {
        self.cli.detect(force).await
    }

    /// Creates an AWS sign-in account. Stores no AWS secret; sign-in happens via `aws_sign_in`.
    pub fn create_login_account(&self, input: LoginInput) -> Res<String> {
        assert_profile_name(&input.profile_name)?;
        assert_region(&input.region)?;
        if input.profile_name == "default" {
            return Err(
                "\"default\" is managed by the app when you activate a profile; pick another name."
                    .into(),
            );
        }
        if self
            .db(|c| db::get_by_profile_name(c, &input.profile_name))?
            .is_some()
        {
            return Err(format!("Profile \"{}\" already exists", input.profile_name));
        }
        if self.files.profile_has_static_keys(&input.profile_name)? {
            return Err(format!(
                "Profile \"{}\" has access keys in your AWS files. Remove them or pick another name.",
                input.profile_name
            ));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let t = now_iso();
        let logo_path = input
            .logo_path
            .as_deref()
            .filter(|p| !p.is_empty())
            .and_then(|p| self.copy_logo_to_store(p, &input.profile_name).ok());
        let row = AccountRow {
            id: id.clone(),
            name: input
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&input.profile_name)
                .to_string(),
            auth_type: AuthType::Login,
            aws_account_id: String::new(),
            profile_name: input.profile_name.clone(),
            role_name: String::new(),
            region: input.region.clone(),
            output: normalize_output(&input.output),
            start_url: String::new(),
            sso_region: String::new(),
            sso_session_name: String::new(),
            // Placeholder only (column is NOT NULL UNIQUE); no secrets row is written for login.
            secret_key: format!("login:{}", uuid::Uuid::new_v4()),
            expires_at: None,
            logo_path,
            created_at: t.clone(),
            updated_at: t,
        };
        self.db(|c| db::insert_account(c, &row))?;
        self.materialize(&row, None)?;
        Ok(id)
    }

    pub fn update_login_account(&self, id: &str, input: LoginInput) -> Res<()> {
        let row = self
            .row(id)?
            .filter(|r| r.auth_type == AuthType::Login)
            .ok_or("AWS sign-in account not found")?;
        assert_region(&input.region)?;
        let logo_path = self.next_logo(input.logo_path.as_deref(), &row);
        let name = match input.display_name.as_deref() {
            Some(d) if !d.trim().is_empty() => d.trim().to_string(),
            Some(_) => row.profile_name.clone(),
            None => row.name.clone(),
        };
        self.patch(
            id,
            AccountPatch {
                name: Some(name),
                region: Some(input.region.clone()),
                output: Some(normalize_output(&input.output)),
                logo_path: Some(logo_path),
                ..Default::default()
            },
        )?;
        let row = self.row(id)?.ok_or("Account not found")?;
        self.materialize(&row, None)?;
        if self.is_active(id)? && self.files.get_login_session(&row.profile_name)?.is_some() {
            self.files.set_default_from_profile(&row.profile_name)?;
        }
        Ok(())
    }

    /// Runs `aws login --profile P --region R [--remote]`. The CLI opens the browser (or, in remote
    /// mode, prints a URL and waits for the pasted code) and writes `login_session` to the config
    /// plus short-lived credentials to its own cache. Nothing secret passes through the app.
    pub async fn aws_sign_in(
        &self,
        id: &str,
        remote: bool,
        on_url: Arc<dyn Fn(String) + Send + Sync>,
    ) -> Res<Option<CallerIdentity>> {
        let row = self
            .row(id)?
            .filter(|r| r.auth_type == AuthType::Login)
            .ok_or("AWS sign-in account not found")?;
        let (done_tx, done_rx) = watch::channel(false);
        {
            let mut logins = self.logins.lock().expect("lock");
            if logins.contains_key(id) {
                return Err("Sign-in is already in progress for this profile.".into());
            }
            logins.insert(
                id.to_string(),
                SignInEntry {
                    control: None,
                    cancelled: false,
                    finished: done_rx,
                },
            );
        }
        let result = self.run_aws_sign_in(&row, remote, on_url).await;
        self.logins.lock().expect("lock").remove(id);
        let _ = done_tx.send(true);
        result
    }

    fn sign_in_cancelled(&self, id: &str) -> bool {
        self.logins
            .lock()
            .expect("lock")
            .get(id)
            .is_some_and(|e| e.cancelled)
    }

    async fn run_aws_sign_in(
        &self,
        row: &AccountRow,
        remote: bool,
        on_url: Arc<dyn Fn(String) + Send + Sync>,
    ) -> Res<Option<CallerIdentity>> {
        let profile = &row.profile_name;
        let previous =
            self.files
                .prepare_login_profile_config(profile, &row.region, &row.output)?;
        let attempt: Res<()> = async {
            if self.sign_in_cancelled(&row.id) {
                return Err("Sign-in cancelled.".to_string());
            }
            let args = LoginArgs {
                profile: profile.clone(),
                region: row.region.clone(),
                remote,
                redirect_port: None,
            };
            let (control, done) = self.cli.login(&args, Some(on_url)).await?;
            {
                let mut logins = self.logins.lock().expect("lock");
                if let Some(entry) = logins.get_mut(&row.id) {
                    if entry.cancelled {
                        control.cancel();
                    }
                    entry.control = Some(control);
                }
            }
            done.await
        }
        .await;
        if let Err(e) = attempt {
            if previous.is_some() && matches!(self.files.get_login_session(profile), Ok(None)) {
                let _ = self.files.set_login_session(profile, previous.as_deref());
            }
            return Err(e);
        }
        let session = self
            .files
            .get_login_session(profile)?
            .ok_or("aws login finished but did not record a login_session for this profile.")?;
        // The CLI does not save --region when it has no terminal; make sure the profile keeps it.
        self.files
            .upsert_login_profile_config(profile, &row.region, &row.output)?;
        if let Some(account) = account_id_from_login_session(&session) {
            self.patch(
                &row.id,
                AccountPatch {
                    aws_account_id: Some(account),
                    ..Default::default()
                },
            )?;
        }
        if self.is_active(&row.id)? {
            self.files.set_default_from_profile(profile)?;
        }
        Ok(self.cli.get_caller_identity(profile).await.ok())
    }

    /// Remote sign-in: forward the code the user pasted to the waiting `aws login --remote`.
    pub fn submit_aws_login_code(&self, id: &str, code: &str) -> Res<()> {
        let logins = self.logins.lock().expect("lock");
        let control = logins
            .get(id)
            .and_then(|e| e.control.clone())
            .ok_or("No sign-in is waiting for a code.")?;
        drop(logins);
        control.submit_code(code)
    }

    /// Stops a running `aws login` and waits until its cleanup has finished.
    pub async fn cancel_aws_sign_in(&self, id: &str) {
        let rx = {
            let mut logins = self.logins.lock().expect("lock");
            let Some(entry) = logins.get_mut(id) else {
                return;
            };
            entry.cancelled = true;
            if let Some(c) = &entry.control {
                c.cancel();
            }
            entry.finished.clone()
        };
        let mut rx = rx;
        while !*rx.borrow() {
            if rx.changed().await.is_err() {
                break;
            }
        }
    }

    async fn cancel_all_sign_ins(&self) {
        let ids: Vec<String> = self.logins.lock().expect("lock").keys().cloned().collect();
        for id in ids {
            self.cancel_aws_sign_in(&id).await;
        }
    }

    // -----------------------------------------------------------------------------------------
    // Sign-out
    // -----------------------------------------------------------------------------------------

    /// Signs one profile out so nothing usable is left on disk for it:
    /// - AWS sign-in: `aws logout --profile P` (+ direct cache-file delete as fallback);
    /// - IAM Identity Center: delete the stored tokens and the `~/.aws/sso/cache` file.
    pub async fn sign_out(&self, id: &str) -> Res<()> {
        let row = self.row(id)?.ok_or("Account not found")?;
        match row.auth_type {
            AuthType::Iam => Err(LEGACY_ERROR.into()),
            AuthType::Login => {
                self.cancel_aws_sign_in(id).await;
                self.logout_login_profile(&row.profile_name).await
            }
            AuthType::Sso => {
                self.delete_secret(&row.secret_key)?;
                if !row.start_url.is_empty() {
                    self.files.delete_sso_login_cache(
                        &row.start_url,
                        Some(&row.effective_session_name()),
                    );
                }
                self.patch(
                    id,
                    AccountPatch {
                        expires_at: Some(None),
                        ..Default::default()
                    },
                )
            }
        }
    }

    /// "Sign out of everything": `aws logout --all` (every `aws login` profile on this machine),
    /// the per-profile cache files as a fallback, and all IAM Identity Center tokens.
    pub async fn sign_out_all(&self) -> Vec<String> {
        let mut errors = Vec::new();
        self.cancel_all_sign_ins().await;
        let rows = match self.db(db::list_accounts) {
            Ok(r) => r,
            Err(e) => return vec![e],
        };
        let st = self.cli.detect(false).await;
        if st.installed && st.supported == Some(true) {
            if let Err(e) = self.cli.logout_all().await {
                errors.push(e);
            }
        }
        for r in rows.iter().filter(|r| r.auth_type == AuthType::Login) {
            if let Ok(Some(session)) = self.files.get_login_session(&r.profile_name) {
                self.files.delete_login_cache_file(&session);
                if self.files.login_cache_exists(&session) {
                    errors.push(format!(
                        "Could not remove cached credentials for {}",
                        r.profile_name
                    ));
                }
            }
        }
        for r in rows.iter().filter(|r| r.auth_type == AuthType::Sso) {
            if let Err(e) = self.sign_out(&r.id).await {
                errors.push(format!("{}: {e}", r.profile_name));
            }
        }
        errors
    }

    /// `aws logout --profile P`, then delete the cache file directly in case the CLI is gone.
    async fn logout_login_profile(&self, profile: &str) -> Res<()> {
        let session = self.files.get_login_session(profile)?;
        let cli_result = self.cli.logout(profile).await;
        if let Some(s) = &session {
            self.files.delete_login_cache_file(s);
        }
        match (cli_result, session) {
            (Err(e), Some(s)) if self.files.login_cache_exists(&s) => Err(e),
            _ => Ok(()),
        }
    }

    // -----------------------------------------------------------------------------------------
    // IAM Identity Center accounts
    // -----------------------------------------------------------------------------------------

    pub fn create_sso_account(&self, input: SsoInput) -> Res<String> {
        self.secrets.assert_available()?;
        assert_profile_name(&input.profile_name)?;
        validate_sso_input(&input)?;
        if self
            .db(|c| db::get_by_profile_name(c, &input.profile_name))?
            .is_some()
        {
            return Err(format!("Profile \"{}\" already exists", input.profile_name));
        }
        let id = uuid::Uuid::new_v4().to_string();
        let t = now_iso();
        let logo_path = input
            .logo_path
            .as_deref()
            .filter(|p| !p.is_empty())
            .and_then(|p| self.copy_logo_to_store(p, &input.profile_name).ok());
        let row = AccountRow {
            id: id.clone(),
            name: input
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&input.profile_name)
                .to_string(),
            auth_type: AuthType::Sso,
            aws_account_id: input.sso_account_id.clone(),
            profile_name: input.profile_name.clone(),
            role_name: input.sso_role_name.clone(),
            region: input.region.clone(),
            output: normalize_output(&input.output),
            start_url: input.sso_start_url.clone(),
            sso_region: input.sso_region.clone(),
            sso_session_name: input
                .sso_session_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or_else(|| format!("{}-session", input.profile_name), str::to_string),
            secret_key: uuid::Uuid::new_v4().to_string(),
            expires_at: None,
            logo_path,
            created_at: t.clone(),
            updated_at: t,
        };
        self.save_sso_secret(&row, &SsoSecret::default())?;
        self.db(|c| db::insert_account(c, &row))?;
        self.materialize(&row, None)?;
        Ok(id)
    }

    pub fn update_sso_account(&self, id: &str, input: SsoInput) -> Res<()> {
        self.secrets.assert_available()?;
        let row = self
            .row(id)?
            .filter(|r| r.auth_type == AuthType::Sso)
            .ok_or("SSO account not found")?;
        validate_sso_input(&input)?;
        let logo_path = self.next_logo(input.logo_path.as_deref(), &row);
        let session = input
            .sso_session_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map_or_else(|| row.effective_session_name(), str::to_string);
        let name = match input.display_name.as_deref() {
            Some(d) if !d.trim().is_empty() => d.trim().to_string(),
            Some(_) => row.profile_name.clone(),
            None => row.name.clone(),
        };
        self.patch(
            id,
            AccountPatch {
                name: Some(name),
                aws_account_id: Some(input.sso_account_id),
                role_name: Some(input.sso_role_name),
                region: Some(input.region),
                output: Some(normalize_output(&input.output)),
                start_url: Some(input.sso_start_url),
                sso_region: Some(input.sso_region),
                sso_session_name: Some(session),
                logo_path: Some(logo_path),
                ..Default::default()
            },
        )?;
        let row = self.row(id)?.ok_or("Account not found")?;
        let secret = self.sso_secret(&row)?;
        self.materialize(&row, secret.as_ref())
    }

    pub async fn delete_account(&self, id: &str) -> Res<()> {
        let Some(row) = self.row(id)? else {
            return Ok(());
        };
        match row.auth_type {
            AuthType::Login => {
                self.cancel_aws_sign_in(id).await;
                let _ = self.logout_login_profile(&row.profile_name).await;
            }
            AuthType::Sso if !row.start_url.is_empty() => {
                self.files
                    .delete_sso_login_cache(&row.start_url, Some(&row.effective_session_name()));
            }
            AuthType::Iam => {
                self.scrub_legacy_keys(&row);
            }
            AuthType::Sso => {}
        }
        self.files.delete_profile(&row.profile_name)?;
        self.remove_stored_logo(&row.profile_name);
        self.clear_active_if(id)?;
        self.db(|c| db::delete_account(c, id))?;
        self.delete_secret(&row.secret_key)
    }

    // -----------------------------------------------------------------------------------------
    // Legacy access-key migration
    // -----------------------------------------------------------------------------------------

    /// The key id for a legacy profile, read from the AWS files (the Electron-encrypted copy in
    /// the database cannot be decrypted outside Electron).
    fn legacy_key_id_on_disk(&self, profile: &str) -> Option<String> {
        let p = self.files.paths();
        let cred = fs::read_to_string(&p.credentials).ok()?;
        let doc = crate::ini::IniDoc::parse(&cred);
        doc.section(profile)
            .and_then(|s| s.get_nonempty("aws_access_key_id"))
            .map(str::to_string)
    }

    pub fn list_legacy_key_accounts(&self) -> Res<Vec<LegacyKeyAccount>> {
        let active = self.active_account_id()?;
        let rows = self.db(db::list_accounts)?;
        Ok(rows
            .into_iter()
            .filter(|r| r.auth_type == AuthType::Iam)
            .map(|r| LegacyKeyAccount {
                access_key_id_masked: self
                    .legacy_key_id_on_disk(&r.profile_name)
                    .map(|k| mask_access_key_id(&k)),
                keys_on_disk: self
                    .files
                    .profile_has_static_keys(&r.profile_name)
                    .unwrap_or(false),
                is_active: active.as_deref() == Some(r.id.as_str()),
                id: r.id,
                name: r.name,
                profile_name: r.profile_name,
                region: r.region,
            })
            .collect())
    }

    /// Removes a legacy account's access keys from the AWS files (and their `.bak` copies). The
    /// keys are found by profile name and by matching key id.
    fn scrub_legacy_keys(&self, row: &AccountRow) -> Vec<String> {
        let key_id = self.legacy_key_id_on_disk(&row.profile_name);
        self.files
            .scrub_access_key(&row.profile_name, key_id.as_deref(), None)
    }

    /// "Remove keys from this computer": scrub the keys from the AWS files (and any `[default]`
    /// holding the same key id, plus `.bak`/`.tmp` leftovers), delete the stored secret and the
    /// account row. The key stays valid in AWS until it is deactivated in IAM.
    pub fn remove_legacy_keys(&self, id: &str) -> Res<Vec<String>> {
        let row = self
            .row(id)?
            .filter(|r| r.auth_type == AuthType::Iam)
            .ok_or("Legacy access-key account not found")?;
        let changed = self.scrub_legacy_keys(&row);
        self.files.delete_profile(&row.profile_name)?;
        self.remove_stored_logo(&row.profile_name);
        self.clear_active_if(id)?;
        self.db(|c| db::delete_account(c, id))?;
        self.delete_secret(&row.secret_key)?;
        Ok(changed)
    }

    /// "Convert to AWS sign-in": removes the keys like `remove_legacy_keys`, then turns the same
    /// row (same profile name, display name and logo) into a `login` account. The caller then
    /// runs `aws_sign_in` for it.
    pub fn convert_legacy_to_login(&self, id: &str, region: &str) -> Res<Vec<String>> {
        assert_region(region)?;
        let row = self
            .row(id)?
            .filter(|r| r.auth_type == AuthType::Iam)
            .ok_or("Legacy access-key account not found")?;
        let changed = self.scrub_legacy_keys(&row);
        let placeholder = format!("login:{}", uuid::Uuid::new_v4());
        self.db(|c| db::convert_to_login(c, id, region, &placeholder))?;
        self.delete_secret(&row.secret_key)?;
        self.clear_active_if(id)?;
        self.files
            .upsert_login_profile_config(&row.profile_name, region, &row.output)?;
        Ok(changed)
    }

    // -----------------------------------------------------------------------------------------
    // Switching and verification
    // -----------------------------------------------------------------------------------------

    async fn refresh_sso(&self, row: &AccountRow, s: &SsoSecret) -> Result<SsoSecret, AwsError> {
        let (Some(refresh), Some(client_id), Some(client_secret)) =
            (&s.refresh_token, &s.oidc_client_id, &s.oidc_client_secret)
        else {
            return Err(AwsError {
                name: "NoRefreshToken".into(),
                message: "SSO session expired. Use SSO Login again.".into(),
            });
        };
        let tokens = self
            .sso
            .refresh_access_token(
                &row.effective_sso_region(),
                client_id,
                client_secret,
                refresh,
            )
            .await?;
        let next = SsoSecret {
            access_token: Some(tokens.access_token),
            access_token_expires_at: Some(tokens.expires_at.clone()),
            refresh_token: tokens.refresh_token.or_else(|| s.refresh_token.clone()),
            ..s.clone()
        };
        self.save_sso_secret(row, &next).map_err(AwsError::from)?;
        self.materialize(row, Some(&next)).map_err(AwsError::from)?;
        self.patch(
            &row.id,
            AccountPatch {
                expires_at: Some(Some(tokens.expires_at)),
                ..Default::default()
            },
        )
        .map_err(AwsError::from)?;
        Ok(next)
    }

    /// Makes sure the stored SSO access token is present and fresh enough, refreshing it with
    /// the refresh token (no browser) when possible. `Err` = the user must use SSO Login.
    async fn ensure_sso_session_usable(&self, row: &AccountRow) -> Result<SsoSecret, String> {
        let s = self
            .sso_secret(row)?
            .filter(|s| s.access_token.is_some())
            .ok_or("Sign in with SSO Login before using this profile.")?;
        let exp = s
            .access_token_expires_at
            .clone()
            .or_else(|| row.expires_at.clone())
            .and_then(|e| parse_iso_ms(&e));
        let needs_refresh = exp.is_some_and(|e| now_ms() >= e - SSO_ACCESS_REFRESH_SKEW_MS);
        if !needs_refresh {
            return Ok(s);
        }
        self.refresh_sso(row, &s)
            .await
            .map_err(|_| "SSO session expired. Use SSO Login again.".to_string())
    }

    pub async fn switch_account(&self, id: &str) -> SwitchResult {
        let fail = |msg: String| SwitchResult {
            error: Some(msg),
            ..Default::default()
        };
        let row = match self.row(id) {
            Ok(Some(r)) => r,
            Ok(None) => return fail("Account not found".into()),
            Err(e) => return fail(e),
        };
        match row.auth_type {
            AuthType::Iam => fail(LEGACY_ERROR.into()),
            AuthType::Login => {
                if !self.is_login_signed_in(&row.profile_name) {
                    let label = if row.name.is_empty() {
                        &row.profile_name
                    } else {
                        &row.name
                    };
                    return SwitchResult {
                        error: Some(format!(
                            "You are signed out of \"{label}\". Sign in to use it."
                        )),
                        requires_aws_login: true,
                        ..Default::default()
                    };
                }
                let activated = self
                    .files
                    .set_default_from_profile(&row.profile_name)
                    .and_then(|()| self.db(|c| db::set_active_account_id(c, Some(id))));
                if let Err(e) = activated {
                    return fail(e);
                }
                match self.cli.get_caller_identity(&row.profile_name).await {
                    Ok(identity) => SwitchResult {
                        verified: true,
                        identity: Some(identity),
                        ..Default::default()
                    },
                    Err(_) => SwitchResult::default(),
                }
            }
            AuthType::Sso => {
                let secret = match self.ensure_sso_session_usable(&row).await {
                    Ok(s) => s,
                    Err(message) => {
                        return SwitchResult {
                            error: Some(message),
                            requires_sso_login: true,
                            ..Default::default()
                        }
                    }
                };
                let activated = self
                    .materialize(&row, Some(&secret))
                    .and_then(|()| self.files.set_default_from_profile(&row.profile_name))
                    .and_then(|()| self.db(|c| db::set_active_account_id(c, Some(id))));
                if let Err(e) = activated {
                    return fail(e);
                }
                match self.verify_account_identity(id).await {
                    Ok(identity) => SwitchResult {
                        verified: true,
                        identity: Some(identity),
                        ..Default::default()
                    },
                    Err(_) => SwitchResult::default(),
                }
            }
        }
    }

    pub async fn verify_account_identity(&self, id: &str) -> Res<CallerIdentity> {
        let row = self.row(id)?.ok_or("Account not found")?;
        match row.auth_type {
            AuthType::Iam => Err(LEGACY_ERROR.into()),
            AuthType::Login => self.cli.get_caller_identity(&row.profile_name).await,
            AuthType::Sso => {
                let s = self.sso_secret(&row)?.unwrap_or_default();
                let token = s
                    .access_token
                    .clone()
                    .ok_or("Not logged in via SSO; use SSO Login.")?;
                let role = if row.role_name.is_empty() {
                    row.profile_name.clone()
                } else {
                    row.role_name.clone()
                };
                if row.aws_account_id.is_empty() {
                    return Err("SSO account id and role name are required.".into());
                }
                let call = |token: String| {
                    let role = role.clone();
                    let row = row.clone();
                    async move {
                        self.sso
                            .caller_identity(
                                &row.effective_sso_region(),
                                &row.region,
                                &row.aws_account_id,
                                &role,
                                &token,
                            )
                            .await
                    }
                };
                match call(token).await {
                    Ok(identity) => Ok(identity),
                    Err(e) if e.is("UnauthorizedException") && s.refresh_token.is_some() => {
                        let next = self
                            .refresh_sso(&row, &s)
                            .await
                            .map_err(|e| e.to_string())?;
                        call(next.access_token.unwrap_or_default())
                            .await
                            .map_err(|e| e.to_string())
                    }
                    Err(e) => Err(e.to_string()),
                }
            }
        }
    }

    /// IAM Identity Center device flow. Retries once with a fresh OIDC client registration if the
    /// stored one was rejected. Returns whether the access-token expiry stayed the same.
    pub async fn sso_login(&self, id: &str, hooks: &SsoLoginHooks) -> Res<bool> {
        match self.sso_login_once(id, hooks).await {
            Ok(v) => Ok(v),
            Err(e) if e.is("InvalidClientException") => {
                let row = self
                    .row(id)?
                    .filter(|r| r.auth_type == AuthType::Sso)
                    .ok_or_else(|| e.to_string())?;
                let existing = self.sso_secret(&row)?.unwrap_or_default();
                let cleared = SsoSecret {
                    oidc_client_id: None,
                    oidc_client_secret: None,
                    oidc_registration_expires_at: None,
                    ..existing
                };
                self.save_sso_secret(&row, &cleared)?;
                self.sso_login_once(id, hooks)
                    .await
                    .map_err(|e| e.to_string())
            }
            Err(e) => Err(e.to_string()),
        }
    }

    async fn sso_login_once(&self, id: &str, hooks: &SsoLoginHooks) -> Result<bool, AwsError> {
        self.secrets.assert_available()?;
        let row = self
            .row(id)?
            .filter(|r| r.auth_type == AuthType::Sso)
            .ok_or_else(|| AwsError::from("SSO account not found".to_string()))?;
        if row.start_url.is_empty() || row.sso_region.is_empty() {
            return Err("SSO start URL and region are required".to_string().into());
        }
        let existing = self.sso_secret(&row)?.unwrap_or_default();
        let prior_expiry = existing
            .access_token_expires_at
            .as_deref()
            .and_then(parse_iso_ms)
            .unwrap_or(0);
        let region = row.effective_sso_region();
        let usable = existing.oidc_client_id.is_some()
            && existing.oidc_client_secret.is_some()
            && !is_oidc_registration_expired(existing.oidc_registration_expires_at.as_deref());
        let mut secret = existing.clone();
        if !usable {
            let reg = self.sso.register_client(&region).await?;
            secret.oidc_client_id = Some(reg.client_id);
            secret.oidc_client_secret = Some(reg.client_secret);
            if reg.registration_expires_at.is_some() {
                secret.oidc_registration_expires_at = reg.registration_expires_at;
            }
        }
        self.save_sso_secret(&row, &secret)?;
        let client_id = secret.oidc_client_id.clone().unwrap_or_default();
        let client_secret = secret.oidc_client_secret.clone().unwrap_or_default();

        let auth = self
            .sso
            .start_device_authorization(&region, &client_id, &client_secret, &row.start_url)
            .await?;
        (hooks.on_started)(&DeviceAuthorizationStarted {
            user_code: auth.user_code.clone(),
            verification_uri: auth.verification_uri.clone(),
            verification_uri_complete: auth.verification_uri_complete.clone(),
            expires_in: auth.expires_in,
        });
        if let Some(url) = auth
            .verification_uri_complete
            .as_ref()
            .or(auth.verification_uri.as_ref())
        {
            (hooks.open_url)(url);
        }
        let tokens = self
            .sso
            .poll_device_token(&region, &client_id, &client_secret, &auth)
            .await?;
        let expires_at = if parse_iso_ms(&tokens.expires_at).is_some() {
            tokens.expires_at.clone()
        } else {
            iso_from_ms(now_ms() + 3_600_000)
        };
        let new_expiry = parse_iso_ms(&expires_at).unwrap_or(0);
        let unchanged = prior_expiry > 0 && (new_expiry - prior_expiry).abs() <= 60_000;
        secret.access_token = Some(tokens.access_token);
        secret.access_token_expires_at = Some(expires_at.clone());
        if tokens.refresh_token.is_some() {
            secret.refresh_token = tokens.refresh_token;
        }
        self.save_sso_secret(&row, &secret)?;
        self.patch(
            id,
            AccountPatch {
                expires_at: Some(Some(expires_at)),
                ..Default::default()
            },
        )?;
        let row = self
            .row(id)?
            .ok_or_else(|| AwsError::from("Account not found".to_string()))?;
        self.materialize(&row, Some(&secret))?;
        if self.is_active(id)? {
            self.files.set_default_from_profile(&row.profile_name)?;
        }
        Ok(unchanged)
    }
}

impl From<String> for AwsError {
    fn from(message: String) -> Self {
        AwsError {
            name: "Error".into(),
            message,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aws_cli::{ProcessControl, RunOptions, RunResult, Runner, Running};
    use crate::aws_files::AwsEnv;
    use crate::secrets::tests::memory_store;

    /// A CLI that is "installed" but whose commands always fail (no network or AWS access).
    struct OfflineRunner;
    struct NoControl;
    impl ProcessControl for NoControl {
        fn write_stdin(&self, _: &str) {}
        fn kill(&self) {}
    }
    impl Runner for OfflineRunner {
        fn run(&self, _: &str, args: &[String], _: RunOptions) -> Running {
            let (tx, rx) = tokio::sync::oneshot::channel();
            let r = if args.first().map(String::as_str) == Some("--version") {
                RunResult {
                    code: Some(0),
                    stdout: "aws-cli/2.32.0 x".into(),
                    ..Default::default()
                }
            } else {
                RunResult {
                    code: Some(255),
                    stderr: "offline".into(),
                    ..Default::default()
                }
            };
            let _ = tx.send(r);
            Running {
                result: rx,
                control: Arc::new(NoControl),
            }
        }
    }

    fn service() -> (tempfile::TempDir, AccountService) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join(".aws")).unwrap();
        let files = AwsFiles::new(AwsEnv {
            home: dir.path().to_path_buf(),
            vars: HashMap::new(),
        });
        let cli = AwsCli::new(
            Arc::new(OfflineRunner),
            vec!["aws".into()],
            vec![],
            Box::new(|_: &Path| true),
        );
        let svc = AccountService::new(
            db::open_in_memory(),
            files,
            cli,
            memory_store(),
            dir.path().join("logos"),
        );
        (dir, svc)
    }

    fn login_input(profile: &str) -> LoginInput {
        LoginInput {
            profile_name: profile.into(),
            region: "eu-west-1".into(),
            output: "json".into(),
            ..Default::default()
        }
    }

    #[test]
    fn creates_login_accounts_and_writes_only_config() {
        let (dir, svc) = service();
        let id = svc.create_login_account(login_input("dev")).unwrap();
        assert!(svc
            .create_login_account(login_input("dev"))
            .unwrap_err()
            .contains("already exists"));
        assert!(svc.create_login_account(login_input("default")).is_err());
        assert!(svc.create_login_account(login_input("--debug")).is_err());
        let list = svc.list_summaries().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].signed_in, Some(false));
        let conf = fs::read_to_string(dir.path().join(".aws/config")).unwrap();
        assert!(conf.contains("[profile dev]"));
        assert!(conf.contains("region = eu-west-1"));
        let json = serde_json::to_value(&list[0]).unwrap();
        assert_eq!(json["authType"], "login");
        assert_eq!(json["id"], id);
    }

    #[tokio::test]
    async fn switching_a_signed_out_login_profile_asks_for_sign_in() {
        let (_dir, svc) = service();
        let id = svc.create_login_account(login_input("dev")).unwrap();
        let r = svc.switch_account(&id).await;
        assert!(r.requires_aws_login);
        assert!(svc.active_account_id().unwrap().is_none());
    }

    #[tokio::test]
    async fn switching_a_signed_in_login_profile_sets_default() {
        let (dir, svc) = service();
        let id = svc.create_login_account(login_input("dev")).unwrap();
        let session = "arn:aws:iam::123456789012:user/alice";
        svc.files.set_login_session("dev", Some(session)).unwrap();
        let cache = svc.files.login_cache_file_path(session);
        fs::create_dir_all(cache.parent().unwrap()).unwrap();
        fs::write(&cache, "{}").unwrap();
        let r = svc.switch_account(&id).await;
        assert!(r.error.is_none(), "{:?}", r.error);
        assert_eq!(
            svc.active_account_id().unwrap().as_deref(),
            Some(id.as_str())
        );
        let conf = fs::read_to_string(dir.path().join(".aws/config")).unwrap();
        assert!(conf.contains(&format!("[default]\nlogin_session = {session}")));
        // Signed in according to the cache file (estimated from its time stamps).
        assert_eq!(svc.list_summaries().unwrap()[0].signed_in, Some(true));
    }

    #[test]
    fn validates_sso_fields() {
        let (_dir, svc) = service();
        let good = SsoInput {
            profile_name: "sso".into(),
            sso_start_url: "https://d-1.awsapps.com/start".into(),
            sso_account_id: "123456789012".into(),
            sso_role_name: "AdministratorAccess".into(),
            sso_region: "us-east-1".into(),
            region: "eu-west-1".into(),
            output: "json".into(),
            ..Default::default()
        };
        let id = svc.create_sso_account(good.clone()).unwrap();
        let summary = &svc.list_summaries().unwrap()[0];
        assert_eq!(summary.sso_session_name.as_deref(), Some("sso-session"));
        assert_eq!(summary.expires_at, None);
        for bad in [
            SsoInput {
                sso_region: "us-east-1\n[default]".into(),
                ..good.clone()
            },
            SsoInput {
                sso_account_id: "12345".into(),
                ..good.clone()
            },
            SsoInput {
                sso_start_url: "http://x".into(),
                ..good.clone()
            },
            SsoInput {
                sso_role_name: "a b".into(),
                ..good.clone()
            },
        ] {
            assert!(svc.update_sso_account(&id, bad).is_err());
        }
    }

    #[test]
    fn legacy_accounts_are_read_only_and_can_be_removed_or_converted() {
        let (dir, svc) = service();
        let aws = dir.path().join(".aws");
        fs::write(
            aws.join("credentials"),
            "[prod]\naws_access_key_id = AKIAIOSFODNN7EXAMPLE\naws_secret_access_key = SECRETSECRET\n[old]\naws_access_key_id = AKIAOLDOLDOLDOLD0000\naws_secret_access_key = OLDSECRET\n",
        )
        .unwrap();
        let mut legacy = db::AccountRow {
            id: "L1".into(),
            name: "Prod".into(),
            auth_type: AuthType::Iam,
            aws_account_id: String::new(),
            profile_name: "prod".into(),
            role_name: String::new(),
            region: "us-east-1".into(),
            output: "json".into(),
            start_url: String::new(),
            sso_region: String::new(),
            sso_session_name: String::new(),
            secret_key: "legacy-1".into(),
            expires_at: None,
            logo_path: None,
            created_at: now_iso(),
            updated_at: now_iso(),
        };
        svc.db(|c| db::insert_account(c, &legacy)).unwrap();
        legacy.id = "L2".into();
        legacy.profile_name = "old".into();
        legacy.secret_key = "legacy-2".into();
        svc.db(|c| db::insert_account(c, &legacy)).unwrap();
        // An Electron safeStorage blob: unreadable here.
        svc.db(|c| db::save_secret_blob(c, "legacy-1", "djEw-electron-blob"))
            .unwrap();

        let list = svc.list_legacy_key_accounts().unwrap();
        assert_eq!(list.len(), 2);
        let prod = list.iter().find(|l| l.profile_name == "prod").unwrap();
        assert_eq!(prod.access_key_id_masked.as_deref(), Some("AKIA…MPLE"));
        assert!(prod.keys_on_disk);
        assert!(svc.update_login_account("L1", login_input("prod")).is_err());

        let changed = svc.remove_legacy_keys("L1").unwrap();
        assert!(!changed.is_empty());
        assert!(svc
            .db(|c| db::get_secret_blob(c, "legacy-1"))
            .unwrap()
            .is_none());
        let cred = fs::read_to_string(aws.join("credentials")).unwrap();
        assert!(!cred.contains("AKIAIOSFODNN7EXAMPLE"));
        assert!(cred.contains("AKIAOLD"));

        svc.convert_legacy_to_login("L2", "eu-west-1").unwrap();
        let row = svc.row("L2").unwrap().unwrap();
        assert_eq!(row.auth_type, AuthType::Login);
        assert!(!fs::read_to_string(aws.join("credentials"))
            .unwrap_or_default()
            .contains("OLDSECRET"));
        assert!(fs::read_to_string(aws.join("config"))
            .unwrap()
            .contains("[profile old]"));
    }
}
