//! Security policies: which URLs may be opened in the OS browser and which files may be used as
//! profile logos.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use url::Url;

/// Exact hosts that may be opened in the OS browser.
const EXACT_HOSTS: [&str; 5] = [
    "docs.aws.amazon.com",
    "aws.amazon.com",
    "console.aws.amazon.com",
    "signin.aws.amazon.com",
    "awsprofilemanager.shalev396.com",
];

/// Host suffixes (subdomains), e.g. `us-east-1.console.aws.amazon.com`, `us-east-1.signin.aws`.
const HOST_SUFFIXES: [&str; 4] = [
    ".console.aws.amazon.com",
    ".signin.aws.amazon.com",
    ".signin.aws",
    ".awsapps.com",
];

const GITHUB_REPO_PATH: &str = "/shalev396/awsprofilemanager";

/// Allowlist for URLs handed to the OS browser. Anything else (other hosts, non-https schemes,
/// credentials or ports in the URL) is refused.
pub fn is_allowed_external_url(raw: &str) -> bool {
    let Ok(u) = Url::parse(raw) else {
        return false;
    };
    if u.scheme() != "https"
        || !u.username().is_empty()
        || u.password().is_some()
        || u.port().is_some()
    {
        return false;
    }
    let Some(host) = u.host_str().map(str::to_ascii_lowercase) else {
        return false;
    };
    if EXACT_HOSTS.contains(&host.as_str()) || HOST_SUFFIXES.iter().any(|s| host.ends_with(s)) {
        return true;
    }
    if is_sso_device_host(&host) {
        return true;
    }
    if host == "github.com" {
        let p = u.path().to_ascii_lowercase();
        return p == GITHUB_REPO_PATH || p.starts_with(&format!("{GITHUB_REPO_PATH}/"));
    }
    false
}

/// IAM Identity Center device verification page: `device.sso.<region>.amazonaws.com[.cn]`.
fn is_sso_device_host(host: &str) -> bool {
    let region = host.strip_prefix("device.sso.").and_then(|h| {
        h.strip_suffix(".amazonaws.com")
            .or_else(|| h.strip_suffix(".amazonaws.com.cn"))
    });
    region.is_some_and(crate::aws_cli::is_valid_region)
}

/// Is `url` the app's own page? Used to block in-webview navigation anywhere else.
pub fn is_app_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => {
            let host = url.host_str().unwrap_or_default();
            host == "tauri.localhost"
                || (cfg!(debug_assertions)
                    && (host == "127.0.0.1" || host == "localhost")
                    && url.port() == Some(1420))
        }
        _ => false,
    }
}

pub const LOGO_EXTENSIONS: [(&str, &str); 5] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
];

pub const MAX_LOGO_BYTES: u64 = 5 * 1024 * 1024;

fn normalize(p: &Path) -> PathBuf {
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    if cfg!(windows) {
        PathBuf::from(abs.to_string_lossy().to_lowercase())
    } else {
        abs
    }
}

/// True when `file` is strictly inside `dir` (both should already be canonical).
pub fn is_inside_dir(file: &Path, dir: &Path) -> bool {
    file != dir && file.starts_with(dir)
}

pub fn logo_mime(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    LOGO_EXTENSIONS
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, m)| *m)
}

/// Paths returned by the native picker during this run (backend memory only).
#[derive(Default)]
pub struct PickedImages(Mutex<HashSet<PathBuf>>);

impl PickedImages {
    pub fn remember(&self, path: &Path) {
        self.0.lock().expect("lock").insert(normalize(path));
    }

    pub fn has(&self, path: &Path) -> bool {
        self.0.lock().expect("lock").contains(&normalize(path))
    }
}

/// Validates a webview-supplied logo path. A path is accepted only if it was just picked in the
/// native file dialog or is inside the app's logo store, has an image extension and is at most
/// 5 MB. Symlinks are resolved before the containment check, so a link inside the logo store
/// cannot point elsewhere. Returns the real path and MIME type.
pub fn check_logo_path(
    candidate: &str,
    logos_dir: &Path,
    picked: &PickedImages,
) -> Result<(PathBuf, &'static str), String> {
    if candidate.trim().is_empty() {
        return Err("No logo path".into());
    }
    let path = Path::new(candidate);
    let mime = logo_mime(path).ok_or("Unsupported image type")?;
    let real = fs::canonicalize(path).map_err(|_| "Logo file not found".to_string())?;
    let real_logos = fs::canonicalize(logos_dir).unwrap_or_else(|_| logos_dir.to_path_buf());
    if !(picked.has(path) || is_inside_dir(&real, &real_logos)) {
        return Err("Logo must be chosen with the Browse button".into());
    }
    let meta = fs::metadata(&real).map_err(|_| "Logo file not found".to_string())?;
    if !meta.is_file() {
        return Err("Logo is not a file".into());
    }
    if meta.len() > MAX_LOGO_BYTES {
        return Err("Logo file is larger than 5 MB".into());
    }
    Ok((real, mime))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_listed_https_urls() {
        for ok in [
            "https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html",
            "https://console.aws.amazon.com/iam/home#/security_credentials",
            "https://us-east-1.signin.aws/v1/authorize?x=1",
            "https://us-east-1.signin.aws.amazon.com/v1/authorize?x=1",
            "https://d-123.awsapps.com/start/#/device",
            "https://github.com/shalev396/AWSProfileManager/issues",
            "https://awsprofilemanager.shalev396.com",
            "https://device.sso.eu-west-1.amazonaws.com/?user_code=ABCD-EFGH",
        ] {
            assert!(is_allowed_external_url(ok), "{ok}");
        }
        for bad in [
            "http://docs.aws.amazon.com/",
            "https://evil.com/",
            "https://docs.aws.amazon.com.evil.com/",
            "https://user:pw@console.aws.amazon.com/",
            "https://console.aws.amazon.com:8443/",
            "https://github.com/someone/else",
            "https://github.com/shalev396/AWSProfileManagerX",
            "https://device.sso.evil.com.amazonaws.com/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
        ] {
            assert!(!is_allowed_external_url(bad), "{bad}");
        }
    }

    #[test]
    fn recognises_the_app_origin() {
        assert!(is_app_url(
            &Url::parse("tauri://localhost/index.html").unwrap()
        ));
        assert!(is_app_url(&Url::parse("http://tauri.localhost/").unwrap()));
        assert!(!is_app_url(&Url::parse("https://evil.com/").unwrap()));
        assert!(!is_app_url(&Url::parse("tauri://evil/").unwrap()));
    }

    #[test]
    fn logo_policy() {
        let dir = tempfile::tempdir().unwrap();
        let logos = dir.path().join("logos");
        fs::create_dir_all(&logos).unwrap();
        let stored = logos.join("dev.png");
        fs::write(&stored, b"png").unwrap();
        let outside = dir.path().join("pic.png");
        fs::write(&outside, b"png").unwrap();
        let text = dir.path().join("notes.txt");
        fs::write(&text, b"x").unwrap();
        let picked = PickedImages::default();

        assert!(check_logo_path(stored.to_str().unwrap(), &logos, &picked).is_ok());
        assert!(check_logo_path(outside.to_str().unwrap(), &logos, &picked)
            .unwrap_err()
            .contains("Browse"));
        picked.remember(&outside);
        let (_, mime) = check_logo_path(outside.to_str().unwrap(), &logos, &picked).unwrap();
        assert_eq!(mime, "image/png");
        assert!(check_logo_path(text.to_str().unwrap(), &logos, &picked)
            .unwrap_err()
            .contains("type"));
        assert!(check_logo_path("", &logos, &picked).is_err());

        let big = dir.path().join("big.png");
        fs::write(&big, vec![0u8; (MAX_LOGO_BYTES + 1) as usize]).unwrap();
        picked.remember(&big);
        assert!(check_logo_path(big.to_str().unwrap(), &logos, &picked)
            .unwrap_err()
            .contains("5 MB"));

        #[cfg(unix)]
        {
            let link = logos.join("link.png");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            let fresh = PickedImages::default();
            assert!(check_logo_path(link.to_str().unwrap(), &logos, &fresh).is_err());
        }
    }
}
