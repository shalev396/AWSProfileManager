//! SQLite storage: same file (`app-data.sqlite`), schema and migrations as the Electron version.
//!
//! `accounts.auth_type`:
//!   - 'login' AWS sign-in (`aws login`): no secret row; `secret_key` is a random placeholder.
//!   - 'sso'   IAM Identity Center: tokens in `secrets` (encrypted, see secrets.rs).
//!   - 'iam'   legacy access keys (read-only; only migrated or removed).

use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::Serialize;

use crate::time::now_iso;
use crate::Res;

pub const SCHEMA_VERSION: i64 = 3;

pub const SETTING_ACTIVE_ACCOUNT: &str = "activeAccountId";
/// The security notice is shown on every launch until the user ticks "Don't show this again".
/// A new key for 2.x, so the notice shows again after the move from Electron even for users who
/// dismissed it there.
pub const SETTING_SECURITY_NOTICE_DONT_SHOW: &str = "security_notice_dont_show_v3";
/// Earlier notice flags (1.x one-time "seen" flag and "Don't show this again"); deleted on start.
const LEGACY_NOTICE_SETTINGS: [&str; 2] = ["security_notice_v2_ack", "security_notice_dont_show"];
/// "Sign out of all profiles when the app quits" (off by default).
pub const SETTING_SIGN_OUT_ON_QUIT: &str = "sign_out_on_quit";
/// "Don't show again" on the switch-to-the-Microsoft-Store recommendation.
pub const SETTING_STORE_RECOMMENDATION_DISMISSED: &str = "store_recommendation_dismissed";

fn accounts_table_sql(table: &str) -> String {
    format!(
        "CREATE TABLE {table} (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  auth_type TEXT NOT NULL CHECK (auth_type IN ('iam', 'sso', 'login')),
  aws_account_id TEXT NOT NULL DEFAULT '',
  profile_name TEXT NOT NULL UNIQUE,
  role_name TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT 'us-east-1',
  output TEXT NOT NULL DEFAULT 'json',
  start_url TEXT NOT NULL DEFAULT '',
  sso_region TEXT NOT NULL DEFAULT '',
  sso_session_name TEXT NOT NULL DEFAULT '',
  secret_key TEXT NOT NULL UNIQUE,
  expires_at TEXT,
  logo_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (
    auth_type <> 'sso' OR (
      length(trim(start_url)) > 0 AND
      length(trim(aws_account_id)) > 0 AND
      length(trim(role_name)) > 0 AND
      length(trim(sso_region)) > 0 AND
      length(trim(sso_session_name)) > 0
    )
  )
);"
    )
}

const ACCOUNT_COLUMNS: &str = "id, name, auth_type, aws_account_id, profile_name, role_name, region, output, \
     start_url, sso_region, sso_session_name, secret_key, expires_at, logo_path, created_at, updated_at";

const OTHER_TABLES_SQL: &str = "
CREATE TABLE IF NOT EXISTS secrets (
  secret_key TEXT PRIMARY KEY NOT NULL,
  ciphertext_base64 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);";

const INDEX_SQL: &str =
    "CREATE INDEX IF NOT EXISTS idx_accounts_profile_name ON accounts(profile_name);";

fn sql_err(e: rusqlite::Error) -> String {
    format!("Database error: {e}")
}

fn table_exists(conn: &Connection, name: &str) -> rusqlite::Result<bool> {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |_| Ok(()),
    )
    .optional()
    .map(|r| r.is_some())
}

fn free_table_name(conn: &Connection, base: &str) -> rusqlite::Result<String> {
    let mut name = base.to_string();
    let mut i = 1;
    while table_exists(conn, &name)? {
        name = format!("{base}_{i}");
        i += 1;
    }
    Ok(name)
}

/// Forward-only, non-destructive migrations in one transaction (all or nothing). Pre-v2 tables
/// are renamed to `legacy_v<N>_<table>`, never dropped.
pub fn run_migrations(conn: &mut Connection) -> rusqlite::Result<()> {
    let current: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if current >= SCHEMA_VERSION {
        return Ok(());
    }
    let tx = conn.transaction()?;
    if current < 2 {
        for t in ["accounts", "secrets", "settings"] {
            if table_exists(&tx, t)? {
                let target = free_table_name(&tx, &format!("legacy_v{current}_{t}"))?;
                tx.execute_batch(&format!("ALTER TABLE {t} RENAME TO {target}"))?;
            }
        }
        tx.execute_batch(&accounts_table_sql("accounts"))?;
        tx.execute_batch(OTHER_TABLES_SQL)?;
        tx.execute_batch(INDEX_SQL)?;
    } else {
        // v2 -> v3: allow auth_type 'login'. SQLite cannot alter a CHECK constraint, so rebuild.
        tx.execute_batch(OTHER_TABLES_SQL)?;
        let tmp = free_table_name(&tx, "accounts_v3")?;
        tx.execute_batch(&accounts_table_sql(&tmp))?;
        tx.execute_batch(&format!(
            "INSERT INTO {tmp} ({ACCOUNT_COLUMNS}) SELECT {ACCOUNT_COLUMNS} FROM accounts"
        ))?;
        let before: i64 = tx.query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get(0))?;
        let after: i64 = tx.query_row(&format!("SELECT COUNT(*) FROM {tmp}"), [], |r| r.get(0))?;
        if before != after {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_ABORT),
                Some(format!(
                    "accounts migration copied {after} of {before} rows; aborting"
                )),
            ));
        }
        tx.execute_batch(&format!(
            "DROP TABLE accounts; ALTER TABLE {tmp} RENAME TO accounts;"
        ))?;
        tx.execute_batch(INDEX_SQL)?;
    }
    tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    tx.commit()
}

pub fn open(path: &Path) -> Res<Connection> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    }
    let mut conn = Connection::open(path).map_err(sql_err)?;
    configure(&mut conn)?;
    Ok(conn)
}

fn configure(conn: &mut Connection) -> Res<()> {
    // WAL; overwrite deleted content (e.g. removed key ciphertext) instead of leaving free pages.
    conn.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON;",
    )
    .map_err(sql_err)?;
    run_migrations(conn).map_err(sql_err)?;
    for key in LEGACY_NOTICE_SETTINGS {
        delete_setting(conn, key)?;
    }
    Ok(())
}

#[cfg(test)]
pub fn open_in_memory() -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    configure(&mut conn).unwrap();
    conn
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum AuthType {
    Iam,
    Sso,
    Login,
}

impl AuthType {
    fn as_str(self) -> &'static str {
        match self {
            AuthType::Iam => "iam",
            AuthType::Sso => "sso",
            AuthType::Login => "login",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "sso" => AuthType::Sso,
            "login" => AuthType::Login,
            _ => AuthType::Iam,
        }
    }
}

/// Mirrors a DB row; unused SSO columns are empty strings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountRow {
    pub id: String,
    pub name: String,
    pub auth_type: AuthType,
    pub aws_account_id: String,
    pub profile_name: String,
    pub role_name: String,
    pub region: String,
    pub output: String,
    pub start_url: String,
    pub sso_region: String,
    pub sso_session_name: String,
    pub secret_key: String,
    pub expires_at: Option<String>,
    pub logo_path: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

impl AccountRow {
    fn from_row(r: &Row) -> rusqlite::Result<Self> {
        let s = |i: usize| -> rusqlite::Result<String> {
            Ok(r.get::<_, Option<String>>(i)?.unwrap_or_default())
        };
        let region = s(6)?;
        let output = s(7)?;
        Ok(Self {
            id: s(0)?,
            name: s(1)?,
            auth_type: AuthType::parse(&s(2)?),
            aws_account_id: s(3)?,
            profile_name: s(4)?,
            role_name: s(5)?,
            region: if region.is_empty() {
                "us-east-1".into()
            } else {
                region
            },
            output: if output.is_empty() {
                "json".into()
            } else {
                output
            },
            start_url: s(8)?,
            sso_region: s(9)?,
            sso_session_name: s(10)?,
            secret_key: s(11)?,
            expires_at: r.get(12)?,
            logo_path: r.get(13)?,
            created_at: s(14)?,
            updated_at: s(15)?,
        })
    }

    /// Defaults used throughout: `sso_region` falls back to `region`, then us-east-1.
    pub fn effective_sso_region(&self) -> String {
        [&self.sso_region, &self.region]
            .into_iter()
            .find(|s| !s.is_empty())
            .cloned()
            .unwrap_or_else(|| "us-east-1".into())
    }

    pub fn effective_session_name(&self) -> String {
        if self.sso_session_name.is_empty() {
            format!("{}-session", self.profile_name)
        } else {
            self.sso_session_name.clone()
        }
    }
}

/// Partial update; `None` = leave unchanged.
#[derive(Debug, Default)]
pub struct AccountPatch {
    pub name: Option<String>,
    pub aws_account_id: Option<String>,
    pub role_name: Option<String>,
    pub region: Option<String>,
    pub output: Option<String>,
    pub start_url: Option<String>,
    pub sso_region: Option<String>,
    pub sso_session_name: Option<String>,
    pub expires_at: Option<Option<String>>,
    pub logo_path: Option<Option<String>>,
}

pub fn list_accounts(conn: &Connection) -> Res<Vec<AccountRow>> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {ACCOUNT_COLUMNS} FROM accounts ORDER BY name COLLATE NOCASE"
        ))
        .map_err(sql_err)?;
    let rows = stmt
        .query_map([], AccountRow::from_row)
        .map_err(sql_err)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(sql_err)?;
    Ok(rows)
}

pub fn get_by_id(conn: &Connection, id: &str) -> Res<Option<AccountRow>> {
    conn.query_row(
        &format!("SELECT {ACCOUNT_COLUMNS} FROM accounts WHERE id = ?1"),
        [id],
        AccountRow::from_row,
    )
    .optional()
    .map_err(sql_err)
}

pub fn get_by_profile_name(conn: &Connection, profile: &str) -> Res<Option<AccountRow>> {
    conn.query_row(
        &format!("SELECT {ACCOUNT_COLUMNS} FROM accounts WHERE profile_name = ?1"),
        [profile],
        AccountRow::from_row,
    )
    .optional()
    .map_err(sql_err)
}

pub fn insert_account(conn: &Connection, r: &AccountRow) -> Res<()> {
    conn.execute(
        &format!("INSERT INTO accounts ({ACCOUNT_COLUMNS}) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)"),
        params![
            r.id,
            r.name,
            r.auth_type.as_str(),
            r.aws_account_id,
            r.profile_name,
            r.role_name,
            r.region,
            r.output,
            r.start_url,
            r.sso_region,
            r.sso_session_name,
            r.secret_key,
            r.expires_at,
            r.logo_path,
            r.created_at,
            r.updated_at
        ],
    )
    .map_err(sql_err)?;
    Ok(())
}

pub fn update_account(conn: &Connection, id: &str, patch: AccountPatch) -> Res<()> {
    let mut fields: Vec<&str> = Vec::new();
    let mut values: Vec<Option<String>> = Vec::new();
    let mut text = |col: &'static str, v: Option<String>| {
        if let Some(v) = v {
            fields.push(col);
            values.push(Some(v));
        }
    };
    text("name", patch.name);
    text("aws_account_id", patch.aws_account_id);
    text("role_name", patch.role_name);
    text("region", patch.region);
    text("output", patch.output);
    text("start_url", patch.start_url);
    text("sso_region", patch.sso_region);
    text("sso_session_name", patch.sso_session_name);
    if let Some(v) = patch.expires_at {
        fields.push("expires_at");
        values.push(v);
    }
    if let Some(v) = patch.logo_path {
        fields.push("logo_path");
        values.push(v);
    }
    if fields.is_empty() {
        return Ok(());
    }
    fields.push("updated_at");
    values.push(Some(now_iso()));
    let set = fields
        .iter()
        .enumerate()
        .map(|(i, f)| format!("{f} = ?{}", i + 1))
        .collect::<Vec<_>>()
        .join(", ");
    values.push(Some(id.to_string()));
    let sql = format!("UPDATE accounts SET {set} WHERE id = ?{}", values.len());
    conn.execute(&sql, rusqlite::params_from_iter(values))
        .map_err(sql_err)?;
    Ok(())
}

/// Legacy migration: turn an access-key row into an AWS sign-in row in place (keeps id, name,
/// logo). The caller deletes the old secret; the new secret_key is only a placeholder.
pub fn convert_to_login(
    conn: &Connection,
    id: &str,
    region: &str,
    new_secret_key: &str,
) -> Res<()> {
    conn.execute(
        "UPDATE accounts SET auth_type = 'login', region = ?1, secret_key = ?2, aws_account_id = '',
           expires_at = NULL, updated_at = ?3 WHERE id = ?4 AND auth_type = 'iam'",
        params![region, new_secret_key, now_iso(), id],
    )
    .map_err(sql_err)?;
    Ok(())
}

pub fn delete_account(conn: &Connection, id: &str) -> Res<()> {
    conn.execute("DELETE FROM accounts WHERE id = ?1", [id])
        .map_err(sql_err)?;
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> Res<Option<String>> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [key], |r| {
        r.get(0)
    })
    .optional()
    .map_err(sql_err)
}

pub fn set_setting(conn: &Connection, key: &str, value: &str) -> Res<()> {
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        [key, value],
    )
    .map_err(sql_err)?;
    Ok(())
}

pub fn delete_setting(conn: &Connection, key: &str) -> Res<()> {
    conn.execute("DELETE FROM settings WHERE key = ?1", [key])
        .map_err(sql_err)?;
    Ok(())
}

pub fn get_bool_setting(conn: &Connection, key: &str) -> bool {
    matches!(
        get_setting(conn, key).ok().flatten().as_deref(),
        Some("1" | "true")
    )
}

pub fn set_bool_setting(conn: &Connection, key: &str, value: bool) -> Res<()> {
    set_setting(conn, key, if value { "1" } else { "0" })
}

pub fn get_active_account_id(conn: &Connection) -> Res<Option<String>> {
    get_setting(conn, SETTING_ACTIVE_ACCOUNT)
}

pub fn set_active_account_id(conn: &Connection, id: Option<&str>) -> Res<()> {
    match id {
        Some(id) => set_setting(conn, SETTING_ACTIVE_ACCOUNT, id),
        None => delete_setting(conn, SETTING_ACTIVE_ACCOUNT),
    }
}

pub fn get_secret_blob(conn: &Connection, secret_key: &str) -> Res<Option<String>> {
    conn.query_row(
        "SELECT ciphertext_base64 FROM secrets WHERE secret_key = ?1",
        [secret_key],
        |r| r.get(0),
    )
    .optional()
    .map_err(sql_err)
}

pub fn save_secret_blob(conn: &Connection, secret_key: &str, blob: &str) -> Res<()> {
    let t = now_iso();
    conn.execute(
        "INSERT INTO secrets (secret_key, ciphertext_base64, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)
         ON CONFLICT(secret_key) DO UPDATE SET ciphertext_base64 = excluded.ciphertext_base64, updated_at = excluded.updated_at",
        params![secret_key, blob, t],
    )
    .map_err(sql_err)?;
    Ok(())
}

pub fn delete_secret(conn: &Connection, secret_key: &str) -> Res<()> {
    conn.execute("DELETE FROM secrets WHERE secret_key = ?1", [secret_key])
        .map_err(sql_err)?;
    Ok(())
}

/// After deleting secrets: fold the WAL back into the main file and truncate it so deleted
/// ciphertext does not linger in the `-wal` file (secure_delete zeroes freed pages).
pub fn compact(conn: &Connection) {
    let _ = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()));
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn row(id: &str, profile: &str, auth: AuthType) -> AccountRow {
        AccountRow {
            id: id.into(),
            name: profile.into(),
            auth_type: auth,
            aws_account_id: String::new(),
            profile_name: profile.into(),
            role_name: String::new(),
            region: "us-east-1".into(),
            output: "json".into(),
            start_url: String::new(),
            sso_region: String::new(),
            sso_session_name: String::new(),
            secret_key: format!("sk-{id}"),
            expires_at: None,
            logo_path: None,
            created_at: now_iso(),
            updated_at: now_iso(),
        }
    }

    #[test]
    fn migrates_v2_to_v3_keeping_rows() {
        let mut conn = Connection::open_in_memory().unwrap();
        // A v2 database: same columns, CHECK without 'login'.
        conn.execute_batch(
            &accounts_table_sql("accounts").replace("('iam', 'sso', 'login')", "('iam', 'sso')"),
        )
        .unwrap();
        conn.execute_batch(OTHER_TABLES_SQL).unwrap();
        conn.execute_batch("PRAGMA user_version = 2").unwrap();
        insert_account(&conn, &row("1", "legacy", AuthType::Iam)).unwrap();
        run_migrations(&mut conn).unwrap();
        let v: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(v, 3);
        assert_eq!(list_accounts(&conn).unwrap().len(), 1);
        insert_account(&conn, &row("2", "dev", AuthType::Login)).unwrap();
    }

    #[test]
    fn keeps_pre_v2_tables_aside() {
        let mut conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("CREATE TABLE accounts (x TEXT); INSERT INTO accounts VALUES ('old');")
            .unwrap();
        run_migrations(&mut conn).unwrap();
        assert!(table_exists(&conn, "legacy_v0_accounts").unwrap());
        assert!(list_accounts(&conn).unwrap().is_empty());
    }

    #[test]
    fn crud_settings_and_secrets() {
        let conn = open_in_memory();
        insert_account(&conn, &row("b", "beta", AuthType::Login)).unwrap();
        insert_account(&conn, &row("a", "Alpha", AuthType::Login)).unwrap();
        let names: Vec<String> = list_accounts(&conn)
            .unwrap()
            .into_iter()
            .map(|r| r.name)
            .collect();
        assert_eq!(names, vec!["Alpha", "beta"]);
        update_account(
            &conn,
            "a",
            AccountPatch {
                region: Some("eu-west-1".into()),
                logo_path: Some(None),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(get_by_id(&conn, "a").unwrap().unwrap().region, "eu-west-1");
        assert!(get_by_profile_name(&conn, "beta").unwrap().is_some());
        set_active_account_id(&conn, Some("a")).unwrap();
        assert_eq!(get_active_account_id(&conn).unwrap().as_deref(), Some("a"));
        set_active_account_id(&conn, None).unwrap();
        assert_eq!(get_active_account_id(&conn).unwrap(), None);
        assert!(!get_bool_setting(&conn, SETTING_SIGN_OUT_ON_QUIT));
        set_bool_setting(&conn, SETTING_SIGN_OUT_ON_QUIT, true).unwrap();
        assert!(get_bool_setting(&conn, SETTING_SIGN_OUT_ON_QUIT));
        save_secret_blob(&conn, "k", "v1").unwrap();
        save_secret_blob(&conn, "k", "v2").unwrap();
        assert_eq!(get_secret_blob(&conn, "k").unwrap().as_deref(), Some("v2"));
        delete_secret(&conn, "k").unwrap();
        assert_eq!(get_secret_blob(&conn, "k").unwrap(), None);
        delete_account(&conn, "a").unwrap();
        assert!(get_by_id(&conn, "a").unwrap().is_none());
    }

    #[test]
    fn converts_legacy_rows_to_login() {
        let conn = open_in_memory();
        insert_account(&conn, &row("1", "prod", AuthType::Iam)).unwrap();
        convert_to_login(&conn, "1", "eu-west-1", "login:x").unwrap();
        let r = get_by_id(&conn, "1").unwrap().unwrap();
        assert_eq!(r.auth_type, AuthType::Login);
        assert_eq!(r.region, "eu-west-1");
        assert_eq!(r.secret_key, "login:x");
    }
}
