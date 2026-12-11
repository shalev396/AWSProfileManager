//! IAM Identity Center (SSO) device authorization and identity checks over plain HTTPS.
//!
//! - SSO-OIDC (`oidc.<region>.amazonaws.com`): RegisterClient, StartDeviceAuthorization and
//!   CreateToken are unsigned JSON APIs.
//! - SSO portal (`portal.sso.<region>.amazonaws.com`): GetRoleCredentials with the bearer token.
//! - STS GetCallerIdentity, signed with SigV4 using those short-lived role credentials. The role
//!   credentials only live in memory for this one request.
//!
//! This replaces `@aws-sdk/client-sso-oidc`, `client-sso` and `client-sts`; the AWS SDK for Rust
//! would add several MB for four calls.

use std::time::Duration;

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use crate::aws_cli::{assert_region, CallerIdentity};
use crate::time::{iso_from_ms, now_ms};

type HmacSha256 = Hmac<Sha256>;

/// When CreateToken omits `expiresIn`.
const DEFAULT_OIDC_ACCESS_TTL_SEC: f64 = 3600.0;
/// Access tokens are short-lived; larger values are treated as Unix expiry seconds.
const MAX_PLAUSIBLE_ACCESS_TTL_SEC: f64 = 86400.0 * 7.0;
const DEVICE_FLOW_TIMEOUT: Duration = Duration::from_secs(300);

/// An AWS API error, named like the SDK's exceptions (`AuthorizationPendingException`, ...).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AwsError {
    pub name: String,
    pub message: String,
}

impl AwsError {
    fn new(name: &str, message: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            message: message.into(),
        }
    }

    pub fn is(&self, name: &str) -> bool {
        self.name == name
    }
}

impl std::fmt::Display for AwsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.message.is_empty() || self.message == "UnknownError" {
            write!(f, "{}", self.name)
        } else {
            write!(f, "{}", self.message)
        }
    }
}

pub type AwsResult<T> = Result<T, AwsError>;

fn dns_suffix(region: &str) -> &'static str {
    if region.starts_with("cn-") {
        "amazonaws.com.cn"
    } else {
        "amazonaws.com"
    }
}

fn checked_region(region: &str) -> AwsResult<&str> {
    assert_region(region).map_err(|m| AwsError::new("InvalidRegion", m))?;
    Ok(region)
}

/// Maps an OAuth-style `error` code to the SDK exception name.
fn exception_name(code: &str) -> String {
    match code {
        "authorization_pending" => "AuthorizationPendingException".into(),
        "slow_down" => "SlowDownException".into(),
        "expired_token" => "ExpiredTokenException".into(),
        "invalid_client" => "InvalidClientException".into(),
        "invalid_grant" => "InvalidGrantException".into(),
        "access_denied" => "AccessDeniedException".into(),
        "invalid_request" => "InvalidRequestException".into(),
        "unauthorized_client" => "UnauthorizedClientException".into(),
        other if !other.is_empty() => other.into(),
        _ => "UnknownError".into(),
    }
}

/// Error from a restJson response: `x-amzn-ErrorType` header, else `__type`, else `error`.
fn parse_json_error(status: u16, header_type: Option<&str>, body: &str) -> AwsError {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let str_field = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let name = header_type
        .map(|t| t.split(':').next().unwrap_or(t).to_string())
        .filter(|t| !t.is_empty())
        .or_else(|| {
            let t = str_field("__type");
            (!t.is_empty()).then(|| t.rsplit('#').next().unwrap_or(&t).to_string())
        })
        .unwrap_or_else(|| {
            let code = str_field("error");
            if code.is_empty() {
                match status {
                    401 => "UnauthorizedException".into(),
                    403 => "ForbiddenException".into(),
                    _ => format!("HTTP {status}"),
                }
            } else {
                exception_name(&code)
            }
        });
    let description = str_field("error_description");
    let message = [str_field("message"), str_field("Message")]
        .into_iter()
        .find(|m| !m.is_empty() && m != "UnknownError");
    let text = match (message, description.is_empty()) {
        (Some(m), _) => m,
        (None, false) => format!("{name}: {description}"),
        (None, true) => String::new(),
    };
    AwsError::new(&name, text)
}

pub struct SsoClient {
    http: reqwest::Client,
}

pub struct Registration {
    pub client_id: String,
    pub client_secret: String,
    pub registration_expires_at: Option<String>,
}

pub struct DeviceAuthorization {
    pub device_code: String,
    pub user_code: String,
    pub verification_uri: Option<String>,
    pub verification_uri_complete: Option<String>,
    pub expires_in: Option<i64>,
    pub interval: Option<u64>,
}

pub struct Tokens {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: String,
}

struct RoleCredentials {
    access_key_id: String,
    secret_access_key: String,
    session_token: Option<String>,
}

fn opt_string(v: &Value, key: &str) -> Option<String> {
    v.get(key)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

impl SsoClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .user_agent(concat!("aws-profile-manager/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(30))
            .https_only(true)
            .build()
            .unwrap_or_default();
        Self { http }
    }

    async fn oidc_post(&self, region: &str, path: &str, body: Value) -> AwsResult<Value> {
        let region = checked_region(region)?;
        let url = format!("https://oidc.{region}.{}/{path}", dns_suffix(region));
        let resp = self.http.post(url).json(&body).send().await.map_err(|e| {
            AwsError::new(
                "NetworkError",
                format!("Could not reach IAM Identity Center: {e}"),
            )
        })?;
        let status = resp.status().as_u16();
        let header_type = resp
            .headers()
            .get("x-amzn-errortype")
            .and_then(|h| h.to_str().ok())
            .map(str::to_string);
        let text = resp.text().await.unwrap_or_default();
        if (200..300).contains(&status) {
            serde_json::from_str(&text).map_err(|_| {
                AwsError::new(
                    "SerializationError",
                    "Unexpected response from IAM Identity Center",
                )
            })
        } else {
            Err(parse_json_error(status, header_type.as_deref(), &text))
        }
    }

    pub async fn register_client(&self, region: &str) -> AwsResult<Registration> {
        let v = self
            .oidc_post(
                region,
                "client/register",
                json!({"clientName": "AWS Profile Manager", "clientType": "public"}),
            )
            .await?;
        let client_id = opt_string(&v, "clientId")
            .ok_or_else(|| AwsError::new("Error", "SSO RegisterClient did not return clientId"))?;
        let registration_expires_at = v
            .get("clientSecretExpiresAt")
            .and_then(Value::as_f64)
            .filter(|s| s.is_finite())
            .map(|s| iso_from_ms((s * 1000.0) as i64));
        Ok(Registration {
            client_id,
            client_secret: opt_string(&v, "clientSecret").unwrap_or_default(),
            registration_expires_at,
        })
    }

    pub async fn start_device_authorization(
        &self,
        region: &str,
        client_id: &str,
        client_secret: &str,
        start_url: &str,
    ) -> AwsResult<DeviceAuthorization> {
        let v = self
            .oidc_post(
                region,
                "device_authorization",
                json!({"clientId": client_id, "clientSecret": client_secret, "startUrl": start_url}),
            )
            .await?;
        let (Some(device_code), Some(user_code)) =
            (opt_string(&v, "deviceCode"), opt_string(&v, "userCode"))
        else {
            return Err(AwsError::new(
                "Error",
                "SSO StartDeviceAuthorization did not return userCode or deviceCode",
            ));
        };
        Ok(DeviceAuthorization {
            device_code,
            user_code,
            verification_uri: opt_string(&v, "verificationUri"),
            verification_uri_complete: opt_string(&v, "verificationUriComplete"),
            expires_in: v.get("expiresIn").and_then(Value::as_i64),
            interval: v.get("interval").and_then(Value::as_u64),
        })
    }

    async fn create_token(&self, region: &str, body: Value) -> AwsResult<(String, Value)> {
        let v = self.oidc_post(region, "token", body).await?;
        let access_token = opt_string(&v, "accessToken")
            .ok_or_else(|| AwsError::new("Error", "SSO token response missing accessToken"))?;
        Ok((access_token, v))
    }

    /// Polls CreateToken until the user approves in the browser (or the flow expires).
    pub async fn poll_device_token(
        &self,
        region: &str,
        client_id: &str,
        client_secret: &str,
        auth: &DeviceAuthorization,
    ) -> AwsResult<Tokens> {
        let interval = Duration::from_secs(auth.interval.unwrap_or(5).max(1));
        let deadline = tokio::time::Instant::now() + DEVICE_FLOW_TIMEOUT;
        while tokio::time::Instant::now() < deadline {
            let body = json!({
                "clientId": client_id,
                "clientSecret": client_secret,
                "deviceCode": auth.device_code,
                "grantType": "urn:ietf:params:oauth:grant-type:device_code",
            });
            match self.create_token(region, body).await {
                Ok((access_token, v)) => {
                    let expires_at = access_token_expiry_iso(&access_token, v.get("expiresIn"));
                    return Ok(Tokens {
                        access_token,
                        refresh_token: opt_string(&v, "refreshToken"),
                        expires_at,
                    });
                }
                Err(e) if e.is("AuthorizationPendingException") => {
                    tokio::time::sleep(interval).await
                }
                Err(e) if e.is("SlowDownException") => {
                    tokio::time::sleep(interval + Duration::from_secs(2)).await;
                }
                Err(e) if e.is("ExpiredTokenException") => {
                    return Err(AwsError::new(
                        "ExpiredTokenException",
                        "Device authorization expired; try SSO Login again.",
                    ))
                }
                Err(e) => return Err(e),
            }
        }
        Err(AwsError::new(
            "TimeoutError",
            "SSO login timed out waiting for browser authorization.",
        ))
    }

    pub async fn refresh_access_token(
        &self,
        region: &str,
        client_id: &str,
        client_secret: &str,
        refresh_token: &str,
    ) -> AwsResult<Tokens> {
        let (access_token, v) = self
            .create_token(
                region,
                json!({
                    "clientId": client_id,
                    "clientSecret": client_secret,
                    "grantType": "refresh_token",
                    "refreshToken": refresh_token,
                }),
            )
            .await
            .map_err(|e| {
                if e.message.contains("missing accessToken") {
                    AwsError::new("Error", "SSO refresh did not return accessToken")
                } else {
                    e
                }
            })?;
        let expires_at = access_token_expiry_iso(&access_token, v.get("expiresIn"));
        Ok(Tokens {
            access_token,
            refresh_token: opt_string(&v, "refreshToken")
                .or_else(|| Some(refresh_token.to_string())),
            expires_at,
        })
    }

    async fn get_role_credentials(
        &self,
        region: &str,
        account_id: &str,
        role_name: &str,
        access_token: &str,
    ) -> AwsResult<RoleCredentials> {
        let region = checked_region(region)?;
        let url = url::Url::parse_with_params(
            &format!(
                "https://portal.sso.{region}.{}/federation/credentials",
                dns_suffix(region)
            ),
            &[("account_id", account_id), ("role_name", role_name)],
        )
        .map_err(|e| AwsError::new("Error", e.to_string()))?;
        let resp = self
            .http
            .get(url)
            .header("x-amz-sso_bearer_token", access_token)
            .send()
            .await
            .map_err(|e| {
                AwsError::new(
                    "NetworkError",
                    format!("Could not reach IAM Identity Center: {e}"),
                )
            })?;
        let status = resp.status().as_u16();
        let header_type = resp
            .headers()
            .get("x-amzn-errortype")
            .and_then(|h| h.to_str().ok())
            .map(str::to_string);
        let text = resp.text().await.unwrap_or_default();
        if !(200..300).contains(&status) {
            return Err(parse_json_error(status, header_type.as_deref(), &text));
        }
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        let rc = v.get("roleCredentials").cloned().unwrap_or(Value::Null);
        match (
            opt_string(&rc, "accessKeyId"),
            opt_string(&rc, "secretAccessKey"),
        ) {
            (Some(access_key_id), Some(secret_access_key)) => Ok(RoleCredentials {
                access_key_id,
                secret_access_key,
                session_token: opt_string(&rc, "sessionToken"),
            }),
            _ => Err(AwsError::new(
                "Error",
                "Failed to get SSO role credentials.",
            )),
        }
    }

    async fn sts_get_caller_identity(
        &self,
        region: &str,
        creds: &RoleCredentials,
    ) -> AwsResult<CallerIdentity> {
        let region = checked_region(region)?;
        let host = format!("sts.{region}.{}", dns_suffix(region));
        let body = "Action=GetCallerIdentity&Version=2011-06-15";
        let now = chrono::Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let signed = sign_v4(&SigV4Request {
            method: "POST",
            host: &host,
            path: "/",
            content_type: "application/x-www-form-urlencoded; charset=utf-8",
            body,
            region,
            service: "sts",
            amz_date: &amz_date,
            access_key_id: &creds.access_key_id,
            secret_access_key: &creds.secret_access_key,
            session_token: creds.session_token.as_deref(),
        });
        let mut req = self
            .http
            .post(format!("https://{host}/"))
            .header(
                "content-type",
                "application/x-www-form-urlencoded; charset=utf-8",
            )
            .header("x-amz-date", &amz_date)
            .header("authorization", signed);
        if let Some(t) = &creds.session_token {
            req = req.header("x-amz-security-token", t);
        }
        let resp =
            req.body(body).send().await.map_err(|e| {
                AwsError::new("NetworkError", format!("Could not reach AWS STS: {e}"))
            })?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        if !(200..300).contains(&status) {
            return Err(AwsError::new(
                xml_tag(&text, "Code").as_deref().unwrap_or("STSError"),
                xml_tag(&text, "Message").unwrap_or_else(|| format!("STS returned HTTP {status}")),
            ));
        }
        match (xml_tag(&text, "Account"), xml_tag(&text, "Arn")) {
            (Some(account), Some(arn)) => Ok(CallerIdentity {
                account,
                arn,
                user_id: xml_tag(&text, "UserId"),
            }),
            _ => Err(AwsError::new("Error", "Unexpected response from AWS STS")),
        }
    }

    /// SSO access token -> role credentials -> STS GetCallerIdentity.
    pub async fn caller_identity(
        &self,
        sso_region: &str,
        region: &str,
        account_id: &str,
        role_name: &str,
        access_token: &str,
    ) -> AwsResult<CallerIdentity> {
        let creds = self
            .get_role_credentials(sso_region, account_id, role_name, access_token)
            .await?;
        self.sts_get_caller_identity(region, &creds).await
    }
}

fn xml_tag(text: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = text.find(&open)? + open.len();
    let end = text[start..].find(&close)? + start;
    let value = text[start..end].trim();
    (!value.is_empty()).then(|| {
        value
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&amp;", "&")
    })
}

struct SigV4Request<'a> {
    method: &'a str,
    host: &'a str,
    path: &'a str,
    content_type: &'a str,
    body: &'a str,
    region: &'a str,
    service: &'a str,
    amz_date: &'a str,
    access_key_id: &'a str,
    secret_access_key: &'a str,
    session_token: Option<&'a str>,
}

fn hmac(key: &[u8], data: &str) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data.as_bytes());
    mac.finalize().into_bytes().to_vec()
}

fn signing_key(secret: &str, date: &str, region: &str, service: &str) -> Vec<u8> {
    let k_date = hmac(format!("AWS4{secret}").as_bytes(), date);
    let k_region = hmac(&k_date, region);
    let k_service = hmac(&k_region, service);
    hmac(&k_service, "aws4_request")
}

/// AWS Signature Version 4 `Authorization` header for a request with no query string.
fn sign_v4(r: &SigV4Request) -> String {
    let date = &r.amz_date[..8];
    let mut headers = vec![
        ("content-type", r.content_type.to_string()),
        ("host", r.host.to_string()),
        ("x-amz-date", r.amz_date.to_string()),
    ];
    if let Some(t) = r.session_token {
        headers.push(("x-amz-security-token", t.to_string()));
    }
    let canonical_headers: String = headers
        .iter()
        .map(|(k, v)| format!("{k}:{}\n", v.trim()))
        .collect();
    let signed_headers = headers
        .iter()
        .map(|(k, _)| *k)
        .collect::<Vec<_>>()
        .join(";");
    let canonical_request = format!(
        "{}\n{}\n\n{canonical_headers}\n{signed_headers}\n{}",
        r.method,
        r.path,
        hex::encode(Sha256::digest(r.body.as_bytes()))
    );
    let scope = format!("{date}/{}/{}/aws4_request", r.region, r.service);
    let string_to_sign = format!(
        "AWS4-HMAC-SHA256\n{}\n{scope}\n{}",
        r.amz_date,
        hex::encode(Sha256::digest(canonical_request.as_bytes()))
    );
    let signature = hex::encode(hmac(
        &signing_key(r.secret_access_key, date, r.region, r.service),
        &string_to_sign,
    ));
    format!(
        "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        r.access_key_id
    )
}

fn parse_expires_in_seconds(raw: Option<&Value>) -> Option<f64> {
    match raw? {
        Value::Number(n) => n.as_f64().filter(|s| s.is_finite() && *s > 0.0),
        Value::String(s) => s
            .trim()
            .parse::<f64>()
            .ok()
            .filter(|s| s.is_finite() && *s > 0.0),
        _ => None,
    }
}

/// JWT `exp` (seconds since epoch) when the access token is a JWT.
fn jwt_exp_iso(access_token: &str) -> Option<String> {
    let part = access_token.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD.decode(part.trim_end_matches('=')).ok()?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    let exp = v.get("exp")?.as_f64().filter(|e| e.is_finite())?;
    Some(iso_from_ms((exp * 1000.0) as i64))
}

/// CreateToken `expiresIn` is the access-token lifetime; very large values are treated as Unix
/// expiry seconds. A JWT `exp` wins when present.
pub fn access_token_expiry_iso(access_token: &str, expires_in: Option<&Value>) -> String {
    if let Some(iso) = jwt_exp_iso(access_token) {
        return iso;
    }
    match parse_expires_in_seconds(expires_in) {
        None => iso_from_ms(now_ms() + (DEFAULT_OIDC_ACCESS_TTL_SEC * 1000.0) as i64),
        Some(sec) if sec > MAX_PLAUSIBLE_ACCESS_TTL_SEC => iso_from_ms((sec * 1000.0) as i64),
        Some(sec) => iso_from_ms(now_ms() + (sec * 1000.0) as i64),
    }
}

/// OIDC client registrations expire (~90 days). Refresh one day early.
pub fn is_oidc_registration_expired(registration_expires_at: Option<&str>) -> bool {
    match registration_expires_at.and_then(crate::time::parse_iso_ms) {
        Some(exp) => now_ms() >= exp - 86_400_000,
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::parse_iso_ms;

    #[test]
    fn derives_the_documented_sigv4_signing_key() {
        // Example from the AWS SigV4 documentation.
        let key = signing_key(
            "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            "20150830",
            "us-east-1",
            "iam",
        );
        assert_eq!(
            hex::encode(key),
            "c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9"
        );
    }

    #[test]
    fn signs_with_the_expected_scope_and_headers() {
        let auth = sign_v4(&SigV4Request {
            method: "POST",
            host: "sts.us-east-1.amazonaws.com",
            path: "/",
            content_type: "application/x-www-form-urlencoded; charset=utf-8",
            body: "Action=GetCallerIdentity&Version=2011-06-15",
            region: "us-east-1",
            service: "sts",
            amz_date: "20261211T200000Z",
            access_key_id: "ASIAEXAMPLE",
            secret_access_key: "secret",
            session_token: Some("token"),
        });
        assert!(auth.starts_with(
            "AWS4-HMAC-SHA256 Credential=ASIAEXAMPLE/20261211/us-east-1/sts/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, Signature="
        ));
        assert_eq!(auth.rsplit('=').next().unwrap().len(), 64);
    }

    #[test]
    fn parses_restjson_errors_like_the_sdk() {
        let e = parse_json_error(
            400,
            None,
            r#"{"error":"authorization_pending","error_description":null}"#,
        );
        assert_eq!(e.name, "AuthorizationPendingException");
        let e = parse_json_error(
            400,
            Some("InvalidClientException:http://internal"),
            r#"{"error":"invalid_client","error_description":"Client expired"}"#,
        );
        assert_eq!(e.name, "InvalidClientException");
        assert_eq!(e.to_string(), "InvalidClientException: Client expired");
        let e = parse_json_error(
            401,
            None,
            r#"{"message":"Session token not found or invalid"}"#,
        );
        assert_eq!(e.name, "UnauthorizedException");
        assert_eq!(e.to_string(), "Session token not found or invalid");
    }

    #[test]
    fn reads_sts_xml() {
        let xml = "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::123456789012:assumed-role/A/b</Arn><UserId>AROA:b</UserId><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>";
        assert_eq!(xml_tag(xml, "Account").as_deref(), Some("123456789012"));
        assert_eq!(xml_tag(xml, "Missing"), None);
    }

    #[test]
    fn computes_access_token_expiry() {
        let jwt = format!("x.{}.y", URL_SAFE_NO_PAD.encode(r#"{"exp":1797019200}"#));
        assert_eq!(
            access_token_expiry_iso(&jwt, Some(&json!(60))),
            "2026-12-11T20:00:00.000Z"
        );
        let in_an_hour =
            parse_iso_ms(&access_token_expiry_iso("opaque", Some(&json!("3600")))).unwrap();
        assert!((in_an_hour - now_ms() - 3_600_000).abs() < 5_000);
        assert_eq!(
            access_token_expiry_iso("opaque", Some(&json!(1_797_019_200))),
            "2026-12-11T20:00:00.000Z"
        );
        let default = parse_iso_ms(&access_token_expiry_iso("opaque", None)).unwrap();
        assert!((default - now_ms() - 3_600_000).abs() < 5_000);
    }

    #[test]
    fn registration_expires_one_day_early() {
        assert!(!is_oidc_registration_expired(None));
        assert!(!is_oidc_registration_expired(Some("garbage")));
        assert!(is_oidc_registration_expired(Some(&iso_from_ms(
            now_ms() + 3_600_000
        ))));
        assert!(!is_oidc_registration_expired(Some(&iso_from_ms(
            now_ms() + 3 * 86_400_000
        ))));
    }

    #[test]
    fn refuses_hostile_regions_in_hostnames() {
        assert!(checked_region("evil.com/x").is_err());
        assert!(checked_region("us-east-1").is_ok());
    }
}
