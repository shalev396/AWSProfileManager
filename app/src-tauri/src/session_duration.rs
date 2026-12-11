//! Verified sign-in session length.
//!
//! The session length is an IAM setting per user or role: 12 hours by default, configurable from
//! 1 hour to 90 days (`MaxSigninSessionDuration`, AWS Sign-In user guide, "Sign-in session
//! management"). The app reads it once per browser sign-in and saves the result, so the countdown
//! runs to a fixed time. The lookup needs `iam:GetLoginProfile` (IAM user) or `iam:GetRole`
//! (role); when it fails, the AWS default of 12 hours is used and the card says it could not be
//! verified.

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::reauth::format_session_length;
use crate::time::{iso_from_ms, parse_iso_ms};
use crate::Res;

pub const DEFAULT_SIGNIN_SESSION_SECONDS: i64 = 12 * 60 * 60;
pub const MIN_SIGNIN_SESSION_SECONDS: i64 = 3600;
pub const MAX_SIGNIN_SESSION_SECONDS: i64 = 90 * 24 * 60 * 60;
/// A failed check is retried after this long (it may have been a network error).
pub const FAILED_CHECK_RETRY_MS: i64 = 30 * 60 * 1000;

/// Settings key for the saved check of one `login_session` (same key as the Electron version).
pub fn session_check_key(login_session: &str) -> String {
    format!("signin_session_check:{login_session}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Principal {
    User,
    Role(String),
    Root,
    Other,
}

fn is_aws_partition(p: &str) -> bool {
    p.strip_prefix("aws")
        .is_some_and(|rest| rest.chars().all(|c| c.is_ascii_lowercase() || c == '-'))
}

/// What `aws sts get-caller-identity` returned as Arn, reduced to what the lookup needs.
pub fn principal_from_arn(arn: &str) -> Principal {
    let parts: Vec<&str> = arn.splitn(6, ':').collect();
    let [prefix, partition, service, region, account, resource] = parts.as_slice() else {
        return Principal::Other;
    };
    let well_formed = *prefix == "arn"
        && is_aws_partition(partition)
        && (*service == "iam" || *service == "sts")
        && region.is_empty()
        && account.len() == 12
        && account.chars().all(|c| c.is_ascii_digit())
        && !resource.is_empty();
    if !well_formed {
        return Principal::Other;
    }
    if *resource == "root" {
        return Principal::Root;
    }
    if *service == "iam" && resource.starts_with("user/") {
        return Principal::User;
    }
    if *service == "sts" {
        if let Some((name, _)) = resource
            .strip_prefix("assumed-role/")
            .and_then(|r| r.split_once('/'))
        {
            if !name.is_empty() {
                return Principal::Role(name.to_string());
            }
        }
    }
    Principal::Other
}

/// Reads `MaxSigninSessionDuration` from `{ LoginProfile: {...} }` or `{ Role: {...} }`.
/// `Ok(None)`: not set (the AWS default applies). `Err(())`: not the expected output.
#[allow(clippy::result_unit_err)]
pub fn read_max_signin_session_duration(output: &Value, key: &str) -> Result<Option<i64>, ()> {
    let inner = output.get(key).filter(|v| v.is_object()).ok_or(())?;
    let v = match inner.get("MaxSigninSessionDuration") {
        None | Some(Value::Null) => return Ok(None),
        Some(v) => v,
    };
    let secs = v
        .as_i64()
        .or_else(|| v.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64))
        .ok_or(())?;
    if (MIN_SIGNIN_SESSION_SECONDS..=MAX_SIGNIN_SESSION_SECONDS).contains(&secs) {
        Ok(Some(secs))
    } else {
        Err(())
    }
}

/// Saved once per browser sign-in (keyed by login_session, matched on `signed_in_at`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDurationCheck {
    /// The sign-in this check belongs to; a new `aws login` gives a new value.
    pub signed_in_at: String,
    pub duration_seconds: i64,
    /// True when the length was read from IAM (or IAM confirmed none is set).
    pub verified: bool,
    pub checked_at: String,
    /// Shown when hovering the countdown.
    pub detail: String,
}

pub trait SessionDurationLookup {
    fn caller_arn(&self, profile: &str) -> impl Future<Output = Res<String>> + Send;
    fn own_login_profile(&self, profile: &str) -> impl Future<Output = Res<Value>> + Send;
    fn role(&self, profile: &str, role_name: &str) -> impl Future<Output = Res<Value>> + Send;
}

fn short_error(msg: &str) -> String {
    let lower = msg.to_ascii_lowercase();
    if lower.contains("accessdenied") || lower.contains("not authorized") {
        return "this profile is not allowed to read it".into();
    }
    let first = msg
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("unknown error");
    let mut line = first.trim_start();
    if line.to_ascii_lowercase().starts_with("aws:") {
        let rest = line[4..].trim_start();
        if rest.to_ascii_lowercase().starts_with("[error]:") {
            line = rest[8..].trim_start();
        }
    }
    let line = line.trim();
    if line.chars().count() > 160 {
        format!("{}...", line.chars().take(157).collect::<String>())
    } else {
        line.to_string()
    }
}

/// Reads the session length for the signed-in profile. Never fails: falls back to 12 hours.
pub async fn check_signin_session_duration(
    cli: &impl SessionDurationLookup,
    profile: &str,
    signed_in_at: &str,
    now_ms: i64,
) -> SessionDurationCheck {
    let checked_at = iso_from_ms(now_ms);
    let fallback = |why: &str| SessionDurationCheck {
        signed_in_at: signed_in_at.to_string(),
        duration_seconds: DEFAULT_SIGNIN_SESSION_SECONDS,
        verified: false,
        checked_at: checked_at.clone(),
        detail: format!(
            "Couldn't verify the session length ({why}). Using the AWS default of 12 hours."
        ),
    };
    let verified = |seconds: Option<i64>, owner: &str| {
        SessionDurationCheck {
        signed_in_at: signed_in_at.to_string(),
        duration_seconds: seconds.unwrap_or(DEFAULT_SIGNIN_SESSION_SECONDS),
        verified: true,
        checked_at: checked_at.clone(),
        detail: match seconds {
            None => format!(
                "Verified: {owner} has no custom session length, so the AWS default of 12 hours applies."
            ),
            Some(s) => format!(
                "Verified: {owner} sets the session length to {}.",
                format_session_length(s)
            ),
        },
    }
    };
    let arn = match cli.caller_arn(profile).await {
        Ok(a) => a,
        Err(e) => return fallback(&short_error(&e)),
    };
    let (output, key, owner) = match principal_from_arn(&arn) {
        Principal::User => (
            cli.own_login_profile(profile).await,
            "LoginProfile",
            "your IAM user".to_string(),
        ),
        Principal::Role(name) => (
            cli.role(profile, &name).await,
            "Role",
            format!("the IAM role {name}"),
        ),
        Principal::Root => return fallback("the root user has no configurable session length"),
        Principal::Other => return fallback("unrecognised identity"),
    };
    match output {
        Err(e) => fallback(&short_error(&e)),
        Ok(v) => match read_max_signin_session_duration(&v, key) {
            Ok(secs) => verified(secs, &owner),
            Err(()) => fallback("unexpected IAM response"),
        },
    }
}

/// Whether a saved check can be used for this sign-in, or a new one is due.
pub fn is_check_current(
    check: Option<&SessionDurationCheck>,
    signed_in_at: &str,
    now_ms: i64,
) -> bool {
    let Some(c) = check.filter(|c| c.signed_in_at == signed_in_at) else {
        return false;
    };
    c.verified || parse_iso_ms(&c.checked_at).is_some_and(|t| now_ms - t < FAILED_CHECK_RETRY_MS)
}

pub fn parse_session_duration_check(raw: Option<&str>) -> Option<SessionDurationCheck> {
    let c: SessionDurationCheck = serde_json::from_str(raw?).ok()?;
    (MIN_SIGNIN_SESSION_SECONDS..=MAX_SIGNIN_SESSION_SECONDS)
        .contains(&c.duration_seconds)
        .then_some(c)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;

    const NOW: i64 = 1_797_019_200_000;
    const SIGNED_IN: &str = "2026-12-11T18:00:00.000Z";

    struct Fake {
        arn: Res<String>,
        login_profile: Res<Value>,
        role: Res<Value>,
        calls: Mutex<Vec<String>>,
    }

    impl Fake {
        fn new(arn: &str) -> Self {
            Fake {
                arn: Ok(arn.into()),
                login_profile: Ok(json!({"LoginProfile": {"UserName": "alice"}})),
                role: Ok(json!({"Role": {"RoleName": "Dev"}})),
                calls: Mutex::new(vec![]),
            }
        }
    }

    impl SessionDurationLookup for Fake {
        async fn caller_arn(&self, _: &str) -> Res<String> {
            self.calls.lock().unwrap().push("sts".into());
            self.arn.clone()
        }
        async fn own_login_profile(&self, _: &str) -> Res<Value> {
            self.calls.lock().unwrap().push("get-login-profile".into());
            self.login_profile.clone()
        }
        async fn role(&self, _: &str, name: &str) -> Res<Value> {
            self.calls.lock().unwrap().push(format!("get-role {name}"));
            self.role.clone()
        }
    }

    #[test]
    fn parses_principals() {
        assert_eq!(
            principal_from_arn("arn:aws:iam::123456789012:user/alice"),
            Principal::User
        );
        assert_eq!(
            principal_from_arn("arn:aws:iam::123456789012:user/path/bob"),
            Principal::User
        );
        assert_eq!(
            principal_from_arn("arn:aws:sts::123456789012:assumed-role/Dev/alice@example.com"),
            Principal::Role("Dev".into())
        );
        assert_eq!(
            principal_from_arn("arn:aws-cn:sts::123456789012:assumed-role/Ops/s"),
            Principal::Role("Ops".into())
        );
        assert_eq!(
            principal_from_arn("arn:aws:iam::123456789012:root"),
            Principal::Root
        );
        assert_eq!(
            principal_from_arn("arn:aws:sts::123456789012:federated-user/x"),
            Principal::Other
        );
        assert_eq!(
            principal_from_arn("arn:aws:iam::12345:user/alice"),
            Principal::Other
        );
        assert_eq!(principal_from_arn("not an arn"), Principal::Other);
        assert_eq!(
            principal_from_arn("arn:aws:sts::123456789012:assumed-role/Dev"),
            Principal::Other
        );
    }

    #[test]
    fn reads_max_session_duration() {
        let lp = |v: Value| json!({"LoginProfile": {"MaxSigninSessionDuration": v}});
        assert_eq!(
            read_max_signin_session_duration(&lp(json!(7200)), "LoginProfile"),
            Ok(Some(7200))
        );
        assert_eq!(
            read_max_signin_session_duration(&json!({"LoginProfile": {}}), "LoginProfile"),
            Ok(None)
        );
        assert_eq!(
            read_max_signin_session_duration(&lp(Value::Null), "LoginProfile"),
            Ok(None)
        );
        assert!(read_max_signin_session_duration(&lp(json!(60)), "LoginProfile").is_err());
        assert!(read_max_signin_session_duration(&lp(json!(91 * 86400)), "LoginProfile").is_err());
        assert!(read_max_signin_session_duration(&lp(json!("7200")), "LoginProfile").is_err());
        assert!(read_max_signin_session_duration(&lp(json!(7200.5)), "LoginProfile").is_err());
        assert!(read_max_signin_session_duration(&json!({"Role": {}}), "LoginProfile").is_err());
        assert!(read_max_signin_session_duration(&json!(null), "Role").is_err());
    }

    #[tokio::test]
    async fn verifies_user_and_role_session_lengths() {
        let mut user = Fake::new("arn:aws:iam::123456789012:user/alice");
        user.login_profile = Ok(json!({"LoginProfile": {"MaxSigninSessionDuration": 4 * 3600}}));
        let c = check_signin_session_duration(&user, "dev", SIGNED_IN, NOW).await;
        assert!(c.verified);
        assert_eq!(c.duration_seconds, 4 * 3600);
        assert_eq!(
            c.detail,
            "Verified: your IAM user sets the session length to 4 hours."
        );
        assert_eq!(c.signed_in_at, SIGNED_IN);
        assert_eq!(*user.calls.lock().unwrap(), ["sts", "get-login-profile"]);

        let role = Fake::new("arn:aws:sts::123456789012:assumed-role/Dev/alice");
        let c = check_signin_session_duration(&role, "dev", SIGNED_IN, NOW).await;
        assert!(c.verified);
        assert_eq!(c.duration_seconds, DEFAULT_SIGNIN_SESSION_SECONDS);
        assert!(c
            .detail
            .contains("the IAM role Dev has no custom session length"));
        assert_eq!(*role.calls.lock().unwrap(), ["sts", "get-role Dev"]);
    }

    #[tokio::test]
    async fn falls_back_to_twelve_hours() {
        let mut denied = Fake::new("arn:aws:iam::123456789012:user/alice");
        denied.login_profile =
            Err("An error occurred (AccessDenied) when calling GetLoginProfile".into());
        let c = check_signin_session_duration(&denied, "dev", SIGNED_IN, NOW).await;
        assert!(!c.verified);
        assert_eq!(c.duration_seconds, DEFAULT_SIGNIN_SESSION_SECONDS);
        assert_eq!(
            c.detail,
            "Couldn't verify the session length (this profile is not allowed to read it). Using the AWS default of 12 hours."
        );

        let mut offline = Fake::new("");
        offline.arn = Err("\naws: [ERROR]: Could not connect to the endpoint URL\nmore".into());
        let c = check_signin_session_duration(&offline, "dev", SIGNED_IN, NOW).await;
        assert!(c.detail.contains("(Could not connect to the endpoint URL)"));
        assert_eq!(*offline.calls.lock().unwrap(), ["sts"]);

        let root = Fake::new("arn:aws:iam::123456789012:root");
        let c = check_signin_session_duration(&root, "dev", SIGNED_IN, NOW).await;
        assert!(c.detail.contains("root user"));

        let mut odd = Fake::new("arn:aws:iam::123456789012:user/alice");
        odd.login_profile = Ok(json!({"Something": 1}));
        let c = check_signin_session_duration(&odd, "dev", SIGNED_IN, NOW).await;
        assert!(c.detail.contains("unexpected IAM response"));

        let long = "x".repeat(300);
        assert_eq!(short_error(&long).chars().count(), 160);
    }

    #[test]
    fn decides_when_a_new_check_is_due() {
        let check = |verified: bool, checked_ms: i64| SessionDurationCheck {
            signed_in_at: SIGNED_IN.into(),
            duration_seconds: DEFAULT_SIGNIN_SESSION_SECONDS,
            verified,
            checked_at: iso_from_ms(checked_ms),
            detail: String::new(),
        };
        assert!(!is_check_current(None, SIGNED_IN, NOW));
        assert!(is_check_current(
            Some(&check(true, NOW - 86_400_000)),
            SIGNED_IN,
            NOW
        ));
        assert!(!is_check_current(
            Some(&check(true, NOW)),
            "2026-12-11T19:00:00.000Z",
            NOW
        ));
        assert!(is_check_current(
            Some(&check(false, NOW - 10 * 60_000)),
            SIGNED_IN,
            NOW
        ));
        assert!(!is_check_current(
            Some(&check(false, NOW - FAILED_CHECK_RETRY_MS)),
            SIGNED_IN,
            NOW
        ));
    }

    #[test]
    fn parses_saved_checks_including_electron_ones() {
        let raw = r#"{"signedInAt":"2026-12-11T18:00:00.000Z","durationSeconds":7200,"verified":true,"checkedAt":"2026-12-11T18:01:00.000Z","detail":"Verified"}"#;
        let c = parse_session_duration_check(Some(raw)).unwrap();
        assert_eq!(c.duration_seconds, 7200);
        assert_eq!(serde_json::to_string(&c).unwrap(), raw);
        assert!(parse_session_duration_check(Some(&raw.replace("7200", "10"))).is_none());
        assert!(parse_session_duration_check(Some("{")).is_none());
        assert!(parse_session_duration_check(Some(r#"{"signedInAt":"x"}"#)).is_none());
        assert!(parse_session_duration_check(None).is_none());
        assert_eq!(session_check_key("arn:x"), "signin_session_check:arn:x");
    }
}
