/**
 * How long an `aws login` session lasts before the user must sign in again in the browser.
 *
 * Findings from the aws-cli v2 source (awscli/customizations/login/utils.py and
 * awscli/botocore/credentials.py `LoginCredentialFetcher`):
 * - The cache file `<login cache dir>/<sha256(login_session)>.json` holds
 *   `accessToken.{accessKeyId, secretAccessKey, sessionToken, accountId, expiresAt}`, `tokenType`,
 *   `clientId`, `refreshToken`, `idToken`, `dpopKey` (and `signInRegion` in newer versions).
 * - `accessToken.expiresAt` is only the 15-minute expiry of the current AWS credentials. On
 *   refresh the CLI overwrites `accessToken` and `refreshToken` and leaves `idToken` alone.
 * - There is **no** field for when the refresh token / session ends. The service just answers
 *   `TOKEN_EXPIRED` (LoginRefreshTokenExpired) once the session is over, which AWS documents as
 *   "up to 12 hours".
 *
 * So the re-authentication time is always an **estimate**: the time of the last browser sign-in
 * plus 12 hours. The sign-in time comes from, in order of preference:
 * 1. the `idToken` JWT (`auth_time`, else `iat`). It is issued at browser sign-in and is not
 *    rewritten by refreshes, so it stays correct even if `aws login` reused an existing file;
 * 2. the cache file's creation time (botocore's JSONFileCache opens with O_WRONLY|O_CREAT and
 *    rewrites in place, so refreshes do not change it; `aws logout` deletes the file);
 * 3. the file's modification time, if the filesystem has no creation time (some Linux setups).
 */

export const LOGIN_SESSION_DURATION_MS = 12 * 60 * 60 * 1000;

export type LoginSignInTimeSource = 'id-token' | 'file-created' | 'file-modified';

export interface LoginSessionEstimate {
  /** When the browser sign-in happened (best guess). */
  signedInAt: string;
  /** signedInAt + session duration: when `aws login` will be needed again. */
  sessionExpiresAt: string;
  source: LoginSignInTimeSource;
  /** Always true: the CLI cache does not store the session end. */
  estimated: true;
  /** 15-minute expiry of the current AWS credentials, if present. */
  accessTokenExpiresAt?: string;
}

/** Decodes a JWT payload without verifying it (only used to read the sign-in time). */
export function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') {
    return null;
  }
  const part = token.split('.')[1];
  if (!part) {
    return null;
  }
  try {
    const json = Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const v: unknown = JSON.parse(json);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function plausibleEpochSeconds(v: unknown, nowMs: number): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
    return null;
  }
  const ms = v * 1000;
  // Not in the future (5 min clock skew) and not absurdly old.
  if (ms > nowMs + 5 * 60 * 1000 || ms < Date.UTC(2020, 0, 1)) {
    return null;
  }
  return ms;
}

export function estimateLoginSession(
  cache: unknown,
  file: { birthtimeMs?: number; mtimeMs?: number },
  nowMs: number = Date.now(),
  durationMs: number = LOGIN_SESSION_DURATION_MS,
): LoginSessionEstimate | null {
  const obj = cache !== null && typeof cache === 'object' ? (cache as Record<string, unknown>) : {};
  let signedInMs: number | null = null;
  let source: LoginSignInTimeSource = 'id-token';

  const payload = decodeJwtPayload(obj.idToken);
  if (payload) {
    signedInMs = plausibleEpochSeconds(payload.auth_time, nowMs) ?? plausibleEpochSeconds(payload.iat, nowMs);
  }
  if (signedInMs === null && file.birthtimeMs !== undefined && file.birthtimeMs > 0) {
    signedInMs = file.birthtimeMs;
    source = 'file-created';
  }
  if (signedInMs === null && file.mtimeMs !== undefined && file.mtimeMs > 0) {
    signedInMs = file.mtimeMs;
    source = 'file-modified';
  }
  if (signedInMs === null) {
    return null;
  }

  const out: LoginSessionEstimate = {
    signedInAt: new Date(signedInMs).toISOString(),
    sessionExpiresAt: new Date(signedInMs + durationMs).toISOString(),
    source,
    estimated: true,
  };
  const at = obj.accessToken;
  if (at !== null && typeof at === 'object') {
    const exp = (at as Record<string, unknown>).expiresAt;
    if (typeof exp === 'string' && !Number.isNaN(Date.parse(exp))) {
      out.accessTokenExpiresAt = new Date(Date.parse(exp)).toISOString();
    }
  }
  return out;
}
