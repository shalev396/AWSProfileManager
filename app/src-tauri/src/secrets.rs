//! IAM Identity Center token storage.
//!
//! A random 256-bit key lives in the OS keyring (Windows Credential Manager, macOS Keychain,
//! Secret Service / libsecret on Linux). Token JSON is sealed with XChaCha20-Poly1305 under that
//! key and stored in the existing `secrets` table, bound to its row with the row key as
//! associated data. Storing the tokens themselves in the keyring is not an option on Windows: a
//! Credential Manager entry holds at most 2.5 KB and an access token, refresh token and OIDC
//! client secret together are larger.
//!
//! Rows written by the Electron version are Electron `safeStorage` blobs, which only Electron can
//! decrypt. They are treated as "no stored tokens", so those profiles ask for SSO Login again.
//!
//! RULE: plaintext tokens exist only transiently in the backend. The webview never receives them.

use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use rand::RngCore;
use serde::{Deserialize, Serialize};

use crate::Res;

const KEYRING_SERVICE: &str = "com.shalev396.aws-profile-manager";
const KEYRING_USER: &str = "sso-token-encryption-key";
/// Prefix of blobs written by this version (`k1:` + base64(nonce || ciphertext)).
const BLOB_PREFIX: &str = "k1:";

/// What the app keeps for an IAM Identity Center profile.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SsoSecret {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oidc_client_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oidc_client_secret: Option<String>,
    /// Mirrors the CLI cache `registrationExpiresAt` (OIDC client registration expiry).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oidc_registration_expires_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub access_token_expires_at: Option<String>,
}

/// Where the 256-bit key comes from. The keyring in the app; memory in tests.
pub trait KeySource: Send + Sync {
    fn load_or_create(&self) -> Res<[u8; 32]>;
    fn describe(&self) -> String;
}

pub struct KeyringKeySource;

impl KeySource for KeyringKeySource {
    fn load_or_create(&self) -> Res<[u8; 32]> {
        let entry = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER)
            .map_err(|e| format!("OS keyring unavailable: {e}"))?;
        match entry.get_password() {
            Ok(b64) => {
                let bytes = STANDARD
                    .decode(b64.trim())
                    .map_err(|_| "The stored encryption key is corrupt".to_string())?;
                bytes
                    .try_into()
                    .map_err(|_| "The stored encryption key has the wrong length".to_string())
            }
            Err(keyring::Error::NoEntry) => {
                let mut key = [0u8; 32];
                rand::rngs::OsRng.fill_bytes(&mut key);
                entry.set_password(&STANDARD.encode(key)).map_err(|e| {
                    format!("Could not save the encryption key in the OS keyring: {e}")
                })?;
                Ok(key)
            }
            Err(e) => Err(format!("OS keyring unavailable: {e}")),
        }
    }

    fn describe(&self) -> String {
        let backend = if cfg!(windows) {
            "Windows Credential Manager"
        } else if cfg!(target_os = "macos") {
            "macOS Keychain"
        } else {
            "Secret Service (libsecret / GNOME Keyring / KWallet)"
        };
        format!("keyring backend: {backend}")
    }
}

pub struct SecretStore {
    source: Box<dyn KeySource>,
    key: Mutex<Option<[u8; 32]>>,
}

impl SecretStore {
    pub fn new(source: Box<dyn KeySource>) -> Self {
        Self {
            source,
            key: Mutex::new(None),
        }
    }

    fn key(&self) -> Res<[u8; 32]> {
        let mut guard = self.key.lock().expect("lock");
        if let Some(k) = *guard {
            return Ok(k);
        }
        let k = self.source.load_or_create()?;
        *guard = Some(k);
        Ok(k)
    }

    pub fn is_available(&self) -> bool {
        self.key().is_ok()
    }

    pub fn status(&self) -> (bool, String) {
        match self.key() {
            Ok(_) => (true, self.source.describe()),
            Err(e) => (false, format!("{} ({e})", self.source.describe())),
        }
    }

    pub fn assert_available(&self) -> Res<()> {
        self.key().map(|_| ()).map_err(|_| {
            "OS secure storage is not available. On Linux, install libsecret / ensure a desktop keyring is running."
                .to_string()
        })
    }

    pub fn seal(&self, row_key: &str, secret: &SsoSecret) -> Res<String> {
        let key = self.key()?;
        let cipher = XChaCha20Poly1305::new((&key).into());
        let mut nonce = [0u8; 24];
        rand::rngs::OsRng.fill_bytes(&mut nonce);
        let plaintext = serde_json::to_vec(secret).map_err(|e| e.to_string())?;
        let ct = cipher
            .encrypt(
                XNonce::from_slice(&nonce),
                Payload {
                    msg: &plaintext,
                    aad: row_key.as_bytes(),
                },
            )
            .map_err(|_| "Encryption failed".to_string())?;
        let mut out = nonce.to_vec();
        out.extend_from_slice(&ct);
        Ok(format!("{BLOB_PREFIX}{}", STANDARD.encode(out)))
    }

    /// `None` when the blob is from the Electron version, from another key, or tampered with.
    pub fn open(&self, row_key: &str, blob: &str) -> Res<Option<SsoSecret>> {
        let Some(b64) = blob.strip_prefix(BLOB_PREFIX) else {
            return Ok(None);
        };
        let key = self.key()?;
        let Ok(raw) = STANDARD.decode(b64) else {
            return Ok(None);
        };
        if raw.len() < 24 {
            return Ok(None);
        }
        let (nonce, ct) = raw.split_at(24);
        let cipher = XChaCha20Poly1305::new((&key).into());
        let Ok(plain) = cipher.decrypt(
            XNonce::from_slice(nonce),
            Payload {
                msg: ct,
                aad: row_key.as_bytes(),
            },
        ) else {
            return Ok(None);
        };
        Ok(serde_json::from_slice(&plain).ok())
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub struct MemoryKey(pub Res<[u8; 32]>);

    impl KeySource for MemoryKey {
        fn load_or_create(&self) -> Res<[u8; 32]> {
            self.0.clone()
        }
        fn describe(&self) -> String {
            "memory".into()
        }
    }

    pub fn memory_store() -> SecretStore {
        SecretStore::new(Box::new(MemoryKey(Ok([7u8; 32]))))
    }

    #[test]
    fn seals_and_opens_bound_to_the_row() {
        let store = memory_store();
        let secret = SsoSecret {
            access_token: Some("tok".into()),
            refresh_token: Some("ref".into()),
            ..Default::default()
        };
        let blob = store.seal("row-1", &secret).unwrap();
        assert!(blob.starts_with("k1:"));
        assert!(!blob.contains("tok"));
        assert_eq!(store.open("row-1", &blob).unwrap(), Some(secret));
        // Moved to another row, or tampered with: unreadable.
        assert_eq!(store.open("row-2", &blob).unwrap(), None);
        let mut tampered = blob.clone();
        tampered.replace_range(10..11, if &blob[10..11] == "A" { "B" } else { "A" });
        assert_eq!(store.open("row-1", &tampered).unwrap(), None);
    }

    #[test]
    fn electron_safe_storage_blobs_read_as_missing() {
        let store = memory_store();
        assert_eq!(store.open("row", "djEwXXXXXXXXXXXXXXXX").unwrap(), None);
    }

    #[test]
    fn reports_an_unavailable_keyring() {
        let store = SecretStore::new(Box::new(MemoryKey(Err("no keyring".into()))));
        assert!(!store.is_available());
        assert!(store.assert_available().unwrap_err().contains("libsecret"));
        assert!(store.seal("r", &SsoSecret::default()).is_err());
    }

    #[test]
    fn serializes_with_the_electron_field_names() {
        let s = SsoSecret {
            oidc_client_id: Some("c".into()),
            access_token_expires_at: Some("t".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_string(&s).unwrap(),
            r#"{"oidcClientId":"c","accessTokenExpiresAt":"t"}"#
        );
    }
}
