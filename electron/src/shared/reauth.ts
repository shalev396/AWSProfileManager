/**
 * "Time until re-authentication" for a signed-in profile, shared by the account cards and the
 * tray menu. Pure (no DOM / Node APIs).
 */

/** Below this the countdown is shown with a warning style. */
export const REAUTH_WARN_MS = 30 * 60 * 1000;

export type ReauthState = "ok" | "warn" | "expired" | "unknown";

export interface ReauthStatus {
  state: ReauthState;
  /** Milliseconds left (0 when expired, null when unknown). */
  remainingMs: number | null;
  /** e.g. "9h 41m", "~9h 41m" when estimated, "" when expired/unknown. */
  countdown: string;
  /** e.g. "Signed in · re-authenticate in 9h 41m" or "Signed out – Sign in". */
  label: string;
}

/** 9h 41m / 41m / under 1m. Rounds down so the countdown never overstates the time left. */
export function formatDurationShort(ms: number): string {
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 1) {
    return "under 1m";
  }
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) {
    return `${m}m`;
  }
  if (h >= 48) {
    return `${Math.floor(h / 24)}d ${h % 24}h`;
  }
  return `${h}h ${m}m`;
}

export function getReauthStatus(
  expiresAt: string | null | undefined,
  nowMs: number,
  opts: { estimated?: boolean } = {},
): ReauthStatus {
  const t = expiresAt ? Date.parse(expiresAt) : Number.NaN;
  if (Number.isNaN(t)) {
    return { state: "unknown", remainingMs: null, countdown: "", label: "Signed in" };
  }
  const remainingMs = t - nowMs;
  if (remainingMs <= 0) {
    return { state: "expired", remainingMs: 0, countdown: "", label: "Signed out – Sign in" };
  }
  const countdown = `${opts.estimated ? "~" : ""}${formatDurationShort(remainingMs)}`;
  return {
    state: remainingMs < REAUTH_WARN_MS ? "warn" : "ok",
    remainingMs,
    countdown,
    label: `Signed in · re-authenticate in ${countdown}`,
  };
}
