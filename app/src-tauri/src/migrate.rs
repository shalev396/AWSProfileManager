//! First-run import of the Electron (1.x) app data.
//!
//! 1.x kept its data in Electron's `userData` folder (`AWS Profile Manager` under the OS config
//! directory); 2.x uses its own folder named after the bundle identifier. On the first start
//! with no database, the 1.x database, logos and preferences are **copied**; the 1.x files are
//! never changed or deleted.
//!
//! In the copy:
//! - all `secrets` rows are dropped. They are Electron `safeStorage` blobs that only Electron
//!   can decrypt, so IAM Identity Center profiles show as signed out ("Sign in again") and legacy
//!   access-key profiles stay legacy (convert or remove only);
//! - `logo_path` values that pointed into the 1.x logo folder point into the new one;
//! - the 1.x "Don't show this again" flag for the security notice is not carried over
//!   (`db::open` removes it), so the notice shows again.
//!
//! AWS sign-in profiles need nothing: their state is `~/.aws/config` and the AWS CLI's login
//! cache, which both versions share.

use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::params;

use crate::db;
use crate::Res;

pub const DB_FILE: &str = "app-data.sqlite";
const LOGOS_DIR: &str = "logos";
const PREFERENCES_FILE: &str = "app-preferences.json";
/// Folder name of the 1.x data (Electron `userData` = `<config dir>/<productName>`).
pub const ELECTRON_DATA_DIR_NAME: &str = "AWS Profile Manager";

#[derive(Debug, PartialEq, Eq)]
pub enum ImportOutcome {
    /// 2.x data already exists.
    AlreadyInitialized,
    /// No 1.x data found.
    NothingToImport,
    Imported {
        accounts: i64,
    },
}

fn copy_if_exists(from: &Path, to: &Path) -> Res<bool> {
    if !from.is_file() {
        return Ok(false);
    }
    fs::copy(from, to).map_err(|e| format!("Could not copy {}: {e}", from.display()))?;
    Ok(true)
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// Copies the 1.x data from `electron_dir` into `data_dir` if `data_dir` has no database yet.
pub fn import_electron_data(electron_dir: &Path, data_dir: &Path) -> Res<ImportOutcome> {
    let target = data_dir.join(DB_FILE);
    if target.exists() {
        return Ok(ImportOutcome::AlreadyInitialized);
    }
    let source = electron_dir.join(DB_FILE);
    if !source.is_file() || same_dir(electron_dir, data_dir) {
        return Ok(ImportOutcome::NothingToImport);
    }
    fs::create_dir_all(data_dir)
        .map_err(|e| format!("Could not create {}: {e}", data_dir.display()))?;

    // Work on a temporary copy and rename it into place only when everything succeeded, so an
    // interrupted import is simply retried on the next start.
    let staging = data_dir.join(format!("{DB_FILE}.import"));
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(with_suffix(&staging, suffix));
    }
    copy_if_exists(&source, &staging)?;
    // A 1.x app that is still running (or crashed) may have recent changes only in the WAL.
    copy_if_exists(
        &with_suffix(&source, "-wal"),
        &with_suffix(&staging, "-wal"),
    )?;

    let old_logos = electron_dir.join(LOGOS_DIR);
    let new_logos = data_dir.join(LOGOS_DIR);
    let accounts = {
        let conn = db::open(&staging)?;
        let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM secrets", [])
            .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE accounts SET expires_at = NULL WHERE auth_type = 'sso'",
            [],
        )
        .map_err(|e| e.to_string())?;
        let rows: Vec<(String, String)> = {
            let mut stmt = tx
                .prepare("SELECT id, logo_path FROM accounts WHERE logo_path IS NOT NULL")
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| e.to_string())?;
            mapped.filter_map(Result::ok).collect()
        };
        for (id, logo) in rows {
            let path = Path::new(&logo);
            if let Ok(rel) = path.strip_prefix(&old_logos) {
                let moved = new_logos.join(rel).display().to_string();
                tx.execute(
                    "UPDATE accounts SET logo_path = ?1 WHERE id = ?2",
                    params![moved, id],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        let count: i64 = tx
            .query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
        db::compact(&conn);
        count
    };

    if old_logos.is_dir() {
        fs::create_dir_all(&new_logos).map_err(|e| e.to_string())?;
        for entry in fs::read_dir(&old_logos)
            .map_err(|e| e.to_string())?
            .flatten()
        {
            if entry.file_type().is_ok_and(|t| t.is_file()) {
                let _ = fs::copy(entry.path(), new_logos.join(entry.file_name()));
            }
        }
    }
    let _ = copy_if_exists(
        &electron_dir.join(PREFERENCES_FILE),
        &data_dir.join(PREFERENCES_FILE),
    );

    fs::rename(&staging, &target).map_err(|e| e.to_string())?;
    for suffix in ["-wal", "-shm"] {
        let _ = fs::remove_file(with_suffix(&staging, suffix));
    }
    Ok(ImportOutcome::Imported { accounts })
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{AccountRow, AuthType};
    use crate::time::now_iso;

    fn row(id: &str, auth: AuthType, profile: &str, logo: Option<String>) -> AccountRow {
        let sso = auth == AuthType::Sso;
        AccountRow {
            id: id.into(),
            name: profile.to_uppercase(),
            auth_type: auth,
            aws_account_id: if sso {
                "123456789012".into()
            } else {
                String::new()
            },
            profile_name: profile.into(),
            role_name: if sso { "Admin".into() } else { String::new() },
            region: "eu-west-1".into(),
            output: "json".into(),
            start_url: if sso {
                "https://d-1.awsapps.com/start".into()
            } else {
                String::new()
            },
            sso_region: if sso {
                "us-east-1".into()
            } else {
                String::new()
            },
            sso_session_name: if sso { "s".into() } else { String::new() },
            secret_key: format!("secret-{id}"),
            expires_at: sso.then(|| "2026-12-12T00:00:00.000Z".to_string()),
            logo_path: logo,
            created_at: now_iso(),
            updated_at: now_iso(),
        }
    }

    fn electron_fixture(dir: &Path) {
        fs::create_dir_all(dir.join(LOGOS_DIR)).unwrap();
        fs::write(dir.join(LOGOS_DIR).join("dev.png"), b"png").unwrap();
        let conn = db::open(&dir.join(DB_FILE)).unwrap();
        let logo = dir.join(LOGOS_DIR).join("dev.png").display().to_string();
        db::insert_account(&conn, &row("a1", AuthType::Login, "dev", Some(logo))).unwrap();
        db::insert_account(&conn, &row("a2", AuthType::Sso, "org", None)).unwrap();
        db::insert_account(&conn, &row("a3", AuthType::Iam, "old", None)).unwrap();
        db::save_secret_blob(&conn, "secret-a2", "djEwelectron").unwrap();
        db::save_secret_blob(&conn, "secret-a3", "djEwelectronkey").unwrap();
        db::set_active_account_id(&conn, Some("a1")).unwrap();
        db::set_setting(&conn, "security_notice_dont_show", "1").unwrap();
        db::set_setting(&conn, "sign_out_on_quit", "1").unwrap();
        fs::write(
            dir.join(PREFERENCES_FILE),
            r#"{"openAtLogin":true,"openAtLoginPromptCompleted":true}"#,
        )
        .unwrap();
    }

    fn snapshot(dir: &Path) -> Vec<(String, Vec<u8>)> {
        let mut out = vec![];
        let mut stack = vec![dir.to_path_buf()];
        while let Some(d) = stack.pop() {
            for e in fs::read_dir(d).unwrap().flatten() {
                if e.file_type().unwrap().is_dir() {
                    stack.push(e.path());
                } else {
                    out.push((e.path().display().to_string(), fs::read(e.path()).unwrap()));
                }
            }
        }
        out.sort();
        out
    }

    #[test]
    fn imports_a_copy_and_leaves_the_electron_data_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let old = tmp.path().join("electron");
        let new = tmp.path().join("tauri");
        electron_fixture(&old);
        let before = snapshot(&old);

        let outcome = import_electron_data(&old, &new).unwrap();
        assert_eq!(outcome, ImportOutcome::Imported { accounts: 3 });
        assert_eq!(snapshot(&old), before, "1.x files must not change");

        let conn = db::open(&new.join(DB_FILE)).unwrap();
        let accounts = db::list_accounts(&conn).unwrap();
        assert_eq!(accounts.len(), 3);
        let dev = accounts.iter().find(|a| a.id == "a1").unwrap();
        assert_eq!(dev.name, "DEV");
        assert_eq!(
            dev.logo_path.as_deref(),
            Some(
                new.join(LOGOS_DIR)
                    .join("dev.png")
                    .display()
                    .to_string()
                    .as_str()
            )
        );
        assert!(new.join(LOGOS_DIR).join("dev.png").is_file());
        let sso = accounts.iter().find(|a| a.id == "a2").unwrap();
        assert_eq!(sso.expires_at, None, "SSO profiles must sign in again");
        assert!(db::get_secret_blob(&conn, "secret-a2").unwrap().is_none());
        assert!(db::get_secret_blob(&conn, "secret-a3").unwrap().is_none());
        assert_eq!(
            accounts.iter().find(|a| a.id == "a3").unwrap().auth_type,
            AuthType::Iam
        );
        assert_eq!(
            db::get_active_account_id(&conn).unwrap().as_deref(),
            Some("a1")
        );
        assert!(db::get_bool_setting(&conn, db::SETTING_SIGN_OUT_ON_QUIT));
        assert!(!db::get_bool_setting(
            &conn,
            db::SETTING_SECURITY_NOTICE_DONT_SHOW
        ));
        assert!(db::get_setting(&conn, "security_notice_dont_show")
            .unwrap()
            .is_none());
        assert!(crate::prefs::load(&new).open_at_login_prompt_completed);
        assert!(!new.join(format!("{DB_FILE}.import")).exists());

        // Only once: the next start finds the 2.x database.
        assert_eq!(
            import_electron_data(&old, &new).unwrap(),
            ImportOutcome::AlreadyInitialized
        );
    }

    #[test]
    fn nothing_to_import_without_electron_data() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(
            import_electron_data(&tmp.path().join("none"), &tmp.path().join("new")).unwrap(),
            ImportOutcome::NothingToImport
        );
        assert!(!tmp.path().join("new").join(DB_FILE).exists());
    }
}
