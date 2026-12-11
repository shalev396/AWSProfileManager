import type Database from 'better-sqlite3';

export const SCHEMA_VERSION = 3;

/**
 * `accounts` table (v3). `auth_type`:
 *   - 'login' AWS sign-in (`aws login`): no secret row; `secret_key` is a random placeholder.
 *   - 'sso'   IAM Identity Center: must satisfy the CHECK below.
 *   - 'iam'   legacy access keys (read-only; only migrated or removed).
 */
function accountsTableSql(tableName: string): string {
  return `
CREATE TABLE ${tableName} (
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
);`;
}

const ACCOUNT_COLUMNS = [
  'id',
  'name',
  'auth_type',
  'aws_account_id',
  'profile_name',
  'role_name',
  'region',
  'output',
  'start_url',
  'sso_region',
  'sso_session_name',
  'secret_key',
  'expires_at',
  'logo_path',
  'created_at',
  'updated_at',
].join(', ');

const OTHER_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS secrets (
  secret_key TEXT PRIMARY KEY NOT NULL,
  ciphertext_base64 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
`;

const INDEX_SQL = 'CREATE INDEX IF NOT EXISTS idx_accounts_profile_name ON accounts(profile_name);';

function tableExists(db: Database.Database, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
  );
}

function freeTableName(db: Database.Database, base: string): string {
  let name = base;
  let i = 1;
  while (tableExists(db, name)) {
    name = `${base}_${i++}`;
  }
  return name;
}

/**
 * Forward-only, non-destructive migrations, each in a transaction (all or nothing).
 *
 * History: v2 was introduced by *dropping* every table when `user_version < 2`. That must never
 * happen again, so pre-v2 tables are now renamed to `legacy_v<N>_<table>` instead of dropped.
 */
export function runMigrations(database: Database.Database): void {
  const current = database.pragma('user_version', { simple: true }) as number;
  if (current >= SCHEMA_VERSION) {
    return;
  }

  const migrate = database.transaction(() => {
    if (current < 2) {
      // Fresh install, or a pre-release layout we cannot read: keep any old data aside.
      for (const t of ['accounts', 'secrets', 'settings']) {
        if (tableExists(database, t)) {
          const target = freeTableName(database, `legacy_v${current}_${t}`);
          database.exec(`ALTER TABLE ${t} RENAME TO ${target}`);
        }
      }
      database.exec(accountsTableSql('accounts'));
      database.exec(OTHER_TABLES_SQL);
      database.exec(INDEX_SQL);
    } else {
      // v2 -> v3: allow auth_type 'login'. SQLite cannot alter a CHECK constraint, so rebuild
      // the table (create new, copy every row, swap). secrets/settings are untouched.
      database.exec(OTHER_TABLES_SQL);
      const tmp = freeTableName(database, 'accounts_v3');
      database.exec(accountsTableSql(tmp));
      database.exec(`INSERT INTO ${tmp} (${ACCOUNT_COLUMNS}) SELECT ${ACCOUNT_COLUMNS} FROM accounts`);
      const before = (database.prepare('SELECT COUNT(*) AS c FROM accounts').get() as { c: number }).c;
      const after = (database.prepare(`SELECT COUNT(*) AS c FROM ${tmp}`).get() as { c: number }).c;
      if (before !== after) {
        throw new Error(`accounts migration copied ${after} of ${before} rows; aborting`);
      }
      database.exec('DROP TABLE accounts');
      database.exec(`ALTER TABLE ${tmp} RENAME TO accounts`);
      database.exec(INDEX_SQL);
    }
    database.pragma(`user_version = ${SCHEMA_VERSION}`);
  });
  migrate();
}
