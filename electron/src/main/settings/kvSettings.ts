import { getDatabase } from '../db/sqlite';

/** Keys in the SQLite `settings` table (besides `activeAccountId`). */
/**
 * The security notice is shown on every launch until the user ticks "Don't show this again";
 * only that choice is stored.
 */
export const SETTING_SECURITY_NOTICE_DONT_SHOW = 'security_notice_dont_show';
/** Old one-time "seen" flag (replaced by SETTING_SECURITY_NOTICE_DONT_SHOW); deleted on start. */
export const LEGACY_SETTING_SECURITY_NOTICE_V2_ACK = 'security_notice_v2_ack';
/** "Sign out of all profiles when the app quits" (off by default). */
export const SETTING_SIGN_OUT_ON_QUIT = 'sign_out_on_quit';

export function getSetting(key: string): string | null {
  const row = getDatabase().prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  getDatabase()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, value);
}

export function deleteSetting(key: string): void {
  getDatabase().prepare('DELETE FROM settings WHERE key = ?').run(key);
}

/**
 * Earlier builds hid the notice after it was closed once. That flag must not count as
 * "Don't show this again", so it is dropped (idempotent, runs on every start).
 */
export function migrateSecurityNoticeSetting(): void {
  deleteSetting(LEGACY_SETTING_SECURITY_NOTICE_V2_ACK);
}

export function getBoolSetting(key: string, fallback = false): boolean {
  const v = getSetting(key);
  return v === null ? fallback : v === '1' || v === 'true';
}

export function setBoolSetting(key: string, value: boolean): void {
  setSetting(key, value ? '1' : '0');
}
