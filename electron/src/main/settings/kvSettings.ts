import { getDatabase } from '../db/sqlite';

/** Keys in the SQLite `settings` table (besides `activeAccountId`). */
export const SETTING_SECURITY_NOTICE_V2_ACK = 'security_notice_v2_ack';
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

export function getBoolSetting(key: string, fallback = false): boolean {
  const v = getSetting(key);
  return v === null ? fallback : v === '1' || v === 'true';
}

export function setBoolSetting(key: string, value: boolean): void {
  setSetting(key, value ? '1' : '0');
}
