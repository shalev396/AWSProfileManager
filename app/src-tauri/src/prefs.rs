//! `app-preferences.json` in the app data directory (same file and fields as the Electron app).

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct AppPreferences {
    /// Last user choice; used in development builds, where the OS start-up entry is not touched.
    pub open_at_login: bool,
    /// The first-run "start at login?" question was answered (or skipped in development).
    pub open_at_login_prompt_completed: bool,
}

fn path(data_dir: &Path) -> PathBuf {
    data_dir.join("app-preferences.json")
}

pub fn load(data_dir: &Path) -> AppPreferences {
    fs::read(path(data_dir))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

pub fn update(data_dir: &Path, f: impl FnOnce(&mut AppPreferences)) -> AppPreferences {
    let mut prefs = load(data_dir);
    f(&mut prefs);
    let _ = fs::create_dir_all(data_dir);
    if let Ok(json) = serde_json::to_vec_pretty(&prefs) {
        let _ = fs::write(path(data_dir), json);
    }
    prefs
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_electron_preferences_and_tolerates_garbage() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(load(dir.path()), AppPreferences::default());
        fs::write(
            path(dir.path()),
            r#"{"openAtLogin": true, "openAtLoginPromptCompleted": true}"#,
        )
        .unwrap();
        assert!(load(dir.path()).open_at_login);
        fs::write(path(dir.path()), "{oops").unwrap();
        assert_eq!(load(dir.path()), AppPreferences::default());
        let p = update(dir.path(), |p| p.open_at_login_prompt_completed = true);
        assert!(p.open_at_login_prompt_completed);
        assert!(load(dir.path()).open_at_login_prompt_completed);
    }
}
