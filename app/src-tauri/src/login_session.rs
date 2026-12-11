//! How long an `aws login` session lasts before the user must sign in again in the browser.
//!
//! Findings from the aws-cli v2 source (awscli/customizations/login/utils.py and
//! awscli/botocore/credentials.py `LoginCredentialFetcher`):
//! - The cache file `<login cache dir>/<sha256(login_session)>.json` holds
//!   `accessToken.{accessKeyId, secretAccessKey, sessionToken, accountId, expiresAt}`, `tokenType`,
//!   `clientId`, `refreshToken`, `idToken`, `dpopKey` (and `signInRegion` in newer versions).
//! - `accessToken.expiresAt` is only the 15-minute expiry of the current AWS credentials. On
//!   refresh the CLI overwrites `accessToken` and `refreshToken` and leaves `idToken` alone.
//! - There is **no** field for when the refresh token / session ends. The service answers
//!   `TOKEN_EXPIRED` once the session is over, which AWS documents as "up to 12 hours".
//!
//! So the re-authentication time is always an **estimate**: the last browser sign-in plus
//! 12 hours. The sign-in time comes from, in order of preference:
//! 1. the `idToken` JWT (`auth_time`, else `iat`), which refreshes do not rewrite;
//! 2. the cache file's creation time (the CLI rewrites the file in place);
//! 3. the file's modification time, if the filesystem has no creation time.

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde_json::{Map, Value};

use crate::time::{iso_from_ms, parse_iso_ms};

pub const LOGIN_SESSION_DURATION_MS: i64 = 12 * 60 * 60 * 1000;
/// 2020-01-01T00:00:00Z: anything older is not a plausible sign-in time.
const MIN_PLAUSIBLE_MS: i64 = 1_577_836_800_000;
const CLOCK_SKEW_MS: i64 = 5 * 60 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInTimeSource {
    IdToken,
    FileCreated,
    FileModified,
}

impl SignInTimeSource {
    pub fn as_str(self) -> &'static str {
        match self {
            SignInTimeSource::IdToken => "id-token",
            SignInTimeSource::FileCreated => "file-created",
            SignInTimeSource::FileModified => "file-modified",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoginSessionEstimate {
    /// When the browser sign-in happened (best guess).
    pub signed_in_at: String,
    /// signed_in_at + session duration: when `aws login` is needed again.
    pub session_expires_at: String,
    pub source: SignInTimeSource,
    /// 15-minute expiry of the current AWS credentials, if present.
    pub access_token_expires_at: Option<String>,
}

/// Decodes a JWT payload without verifying it (only used to read the sign-in time).
pub fn decode_jwt_payload(token: &Value) -> Option<Map<String, Value>> {
    let part = token.as_str()?.split('.').nth(1)?;
    if part.is_empty() {
        return None;
    }
    let normalized: String = part
        .chars()
        .filter(|c| *c != '=')
        .map(|c| match c {
            '+' => '-',
            '/' => '_',
            other => other,
        })
        .collect();
    let bytes = URL_SAFE_NO_PAD.decode(normalized).ok()?;
    match serde_json::from_slice::<Value>(&bytes).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

fn plausible_epoch_seconds(v: Option<&Value>, now_ms: i64) -> Option<i64> {
    let secs = v?.as_f64()?;
    if !secs.is_finite() || secs <= 0.0 {
        return None;
    }
    let ms = (secs * 1000.0) as i64;
    if ms > now_ms + CLOCK_SKEW_MS || ms < MIN_PLAUSIBLE_MS {
        return None;
    }
    Some(ms)
}

/// `birth_ms` / `mtime_ms` are the cache file's creation and modification times.
pub fn estimate_login_session(
    cache: &Value,
    birth_ms: Option<i64>,
    mtime_ms: Option<i64>,
    now_ms: i64,
) -> Option<LoginSessionEstimate> {
    let mut signed_in: Option<(i64, SignInTimeSource)> = None;
    if let Some(payload) = cache.get("idToken").and_then(decode_jwt_payload) {
        signed_in = plausible_epoch_seconds(payload.get("auth_time"), now_ms)
            .or_else(|| plausible_epoch_seconds(payload.get("iat"), now_ms))
            .map(|ms| (ms, SignInTimeSource::IdToken));
    }
    if signed_in.is_none() {
        signed_in = birth_ms
            .filter(|ms| *ms > 0)
            .map(|ms| (ms, SignInTimeSource::FileCreated));
    }
    if signed_in.is_none() {
        signed_in = mtime_ms
            .filter(|ms| *ms > 0)
            .map(|ms| (ms, SignInTimeSource::FileModified));
    }
    let (ms, source) = signed_in?;
    let access_token_expires_at = cache
        .get("accessToken")
        .and_then(|a| a.get("expiresAt"))
        .and_then(Value::as_str)
        .and_then(parse_iso_ms)
        .map(iso_from_ms);
    Some(LoginSessionEstimate {
        signed_in_at: iso_from_ms(ms),
        session_expires_at: iso_from_ms(ms + LOGIN_SESSION_DURATION_MS),
        source,
        access_token_expires_at,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub const NOW: i64 = 1_797_019_200_000; // 2026-12-11T20:00:00Z
    pub const SESSION: &str = "arn:aws:iam::123456789012:user/alice";

    pub fn jwt(payload: Value) -> String {
        let b64 = |v: &Value| URL_SAFE_NO_PAD.encode(v.to_string());
        format!("{}.{}.sig", b64(&json!({"alg": "none"})), b64(&payload))
    }

    /// Same shape the AWS CLI writes (values are fake).
    pub fn cache_file(id_token: &str, access_expires_at: &str) -> Value {
        json!({
            "accessToken": {
                "accessKeyId": "ASIAFAKE",
                "secretAccessKey": "fake",
                "sessionToken": "fake",
                "accountId": "123456789012",
                "expiresAt": access_expires_at
            },
            "tokenType": "aws_sigv4",
            "clientId": "arn:aws:signin:::devtools/same-device",
            "refreshToken": "fake",
            "idToken": id_token,
            "dpopKey": "fake"
        })
    }

    #[test]
    fn uses_id_token_sign_in_time_plus_12h_not_access_token_expiry() {
        let sign_in = NOW - 3 * 3_600_000;
        let est = estimate_login_session(
            &cache_file(
                &jwt(json!({"sub": SESSION, "iat": sign_in / 1000})),
                "2026-12-11T20:10:00Z",
            ),
            Some(NOW - 60_000),
            Some(NOW - 60_000),
            NOW,
        )
        .unwrap();
        assert_eq!(est.source, SignInTimeSource::IdToken);
        assert_eq!(est.signed_in_at, iso_from_ms(sign_in));
        assert_eq!(
            est.session_expires_at,
            iso_from_ms(sign_in + LOGIN_SESSION_DURATION_MS)
        );
        assert_eq!(
            est.access_token_expires_at.as_deref(),
            Some("2026-12-11T20:10:00.000Z")
        );
    }

    #[test]
    fn prefers_auth_time_over_iat() {
        let est = estimate_login_session(
            &json!({"idToken": jwt(json!({"auth_time": (NOW - 7_200_000) / 1000, "iat": (NOW - 60_000) / 1000}))}),
            None,
            None,
            NOW,
        )
        .unwrap();
        assert_eq!(est.signed_in_at, iso_from_ms(NOW - 7_200_000));
    }

    #[test]
    fn falls_back_to_file_creation_then_modification_time() {
        let born = NOW - 9 * 3_600_000;
        let a =
            estimate_login_session(&json!({"idToken": "not-a-jwt"}), Some(born), Some(NOW), NOW)
                .unwrap();
        assert_eq!(a.source, SignInTimeSource::FileCreated);
        assert_eq!(
            a.session_expires_at,
            iso_from_ms(born + LOGIN_SESSION_DURATION_MS)
        );
        let b = estimate_login_session(&Value::Null, Some(0), Some(born), NOW).unwrap();
        assert_eq!(b.source, SignInTimeSource::FileModified);
        assert_eq!(estimate_login_session(&Value::Null, None, None, NOW), None);
    }

    #[test]
    fn ignores_implausible_id_token_times() {
        let future = estimate_login_session(
            &json!({"idToken": jwt(json!({"iat": (NOW + 3_600_000) / 1000}))}),
            Some(NOW - 1000),
            None,
            NOW,
        )
        .unwrap();
        assert_eq!(future.source, SignInTimeSource::FileCreated);
        let ancient = estimate_login_session(
            &json!({"idToken": jwt(json!({"iat": 1000}))}),
            None,
            Some(NOW - 1000),
            NOW,
        )
        .unwrap();
        assert_eq!(ancient.source, SignInTimeSource::FileModified);
        assert_eq!(decode_jwt_payload(&json!("a.b")), None);
        assert_eq!(decode_jwt_payload(&json!(42)), None);
    }

    #[test]
    fn decodes_standard_and_url_safe_base64() {
        let token = jwt(json!({"iat": 1_700_000_000}));
        assert_eq!(
            decode_jwt_payload(&json!(token)).unwrap()["iat"],
            json!(1_700_000_000)
        );
    }
}
