import { formatSessionLength } from '../../shared/reauth';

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
 * So the sign-in time is read from the cache, and the session length from IAM (see "Verified
 * session length" below; 12 hours when it cannot be read). The sign-in time comes from, in order of preference:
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

// ---------------------------------------------------------------------------------------------
// Verified session length
//
// The sign-in session length is an IAM setting per user or role: 12 hours by default,
// configurable from 1 hour to 90 days (`MaxSigninSessionDuration`, AWS Sign-In user guide,
// "Sign-in session management"). It applies to sessions started after it was set. The app reads
// it once per browser sign-in and saves the result, so the countdown runs to an exact time. The
// lookup needs iam:GetLoginProfile (IAM user) or iam:GetRole (role); when it fails the AWS
// default of 12 hours is used and the card says it could not be verified.
// ---------------------------------------------------------------------------------------------

export const DEFAULT_SIGNIN_SESSION_SECONDS = 12 * 60 * 60;
export const MIN_SIGNIN_SESSION_SECONDS = 3600;
export const MAX_SIGNIN_SESSION_SECONDS = 90 * 24 * 60 * 60;
/** A failed check is retried after this long (it may have been a network error). */
export const FAILED_CHECK_RETRY_MS = 30 * 60 * 1000;

export type CallerPrincipal =
  | { kind: 'user' }
  | { kind: 'role'; roleName: string }
  | { kind: 'root' }
  | { kind: 'other' };

/** What `aws sts get-caller-identity` returned as Arn, reduced to what the lookup needs. */
export function principalFromArn(arn: string): CallerPrincipal {
  const m = /^arn:aws[a-z-]*:(iam|sts)::\d{12}:(.+)$/.exec(arn);
  const service = m?.[1];
  const resource = m?.[2];
  if (!service || !resource) {
    return { kind: 'other' };
  }
  if (resource === 'root') {
    return { kind: 'root' };
  }
  if (service === 'iam' && resource.startsWith('user/')) {
    return { kind: 'user' };
  }
  const roleName = /^assumed-role\/([^/]+)\//.exec(resource)?.[1];
  if (service === 'sts' && roleName) {
    return { kind: 'role', roleName };
  }
  return { kind: 'other' };
}

/**
 * Reads `MaxSigninSessionDuration` from `{ LoginProfile: {...} }` or `{ Role: {...} }`.
 * Returns undefined when it is not set (the AWS default applies), null when the output is
 * not what was expected.
 */
export function readMaxSigninSessionDuration(
  output: unknown,
  key: 'LoginProfile' | 'Role',
): number | undefined | null {
  if (output === null || typeof output !== 'object') {
    return null;
  }
  const inner = (output as Record<string, unknown>)[key];
  if (inner === null || typeof inner !== 'object') {
    return null;
  }
  const v = (inner as Record<string, unknown>).MaxSigninSessionDuration;
  if (v === undefined || v === null) {
    return undefined;
  }
  if (
    typeof v !== 'number' ||
    !Number.isInteger(v) ||
    v < MIN_SIGNIN_SESSION_SECONDS ||
    v > MAX_SIGNIN_SESSION_SECONDS
  ) {
    return null;
  }
  return v;
}

/** Saved once per browser sign-in (keyed by login_session, matched on signedInAt). */
export interface SessionDurationCheck {
  /** The sign-in this check belongs to; a new `aws login` gives a new signedInAt. */
  signedInAt: string;
  durationSeconds: number;
  /** True when the length was read from IAM (or IAM confirmed none is set). */
  verified: boolean;
  checkedAt: string;
  /** Shown when hovering the countdown. */
  detail: string;
}

export interface SessionDurationLookup {
  getCallerIdentity(profile: string): Promise<{ arn: string }>;
  getOwnLoginProfile(profile: string): Promise<unknown>;
  getRole(profile: string, roleName: string): Promise<unknown>;
}

function shortError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/AccessDenied|not authorized/i.test(msg)) {
    return 'this profile is not allowed to read it';
  }
  const first = msg.split('\n').find((l) => l.trim() !== '') ?? 'unknown error';
  const line = first.replace(/^aws:\s*\[ERROR\]:\s*/i, '').trim();
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

/** Reads the session length for the signed-in profile. Never throws. */
export async function checkSigninSessionDuration(
  cli: SessionDurationLookup,
  profile: string,
  signedInAt: string,
  nowMs: number = Date.now(),
): Promise<SessionDurationCheck> {
  const checkedAt = new Date(nowMs).toISOString();
  const fallback = (why: string): SessionDurationCheck => ({
    signedInAt,
    durationSeconds: DEFAULT_SIGNIN_SESSION_SECONDS,
    verified: false,
    checkedAt,
    detail: `Couldn't verify the session length (${why}). Using the AWS default of 12 hours.`,
  });
  const verified = (seconds: number | undefined, owner: string): SessionDurationCheck => ({
    signedInAt,
    durationSeconds: seconds ?? DEFAULT_SIGNIN_SESSION_SECONDS,
    verified: true,
    checkedAt,
    detail:
      seconds === undefined
        ? `Verified: ${owner} has no custom session length, so the AWS default of 12 hours applies.`
        : `Verified: ${owner} sets the session length to ${formatSessionLength(seconds)}.`,
  });

  try {
    const { arn } = await cli.getCallerIdentity(profile);
    const principal = principalFromArn(arn);
    if (principal.kind === 'user') {
      const v = readMaxSigninSessionDuration(await cli.getOwnLoginProfile(profile), 'LoginProfile');
      return v === null ? fallback('unexpected IAM response') : verified(v, 'your IAM user');
    }
    if (principal.kind === 'role') {
      const v = readMaxSigninSessionDuration(await cli.getRole(profile, principal.roleName), 'Role');
      return v === null ? fallback('unexpected IAM response') : verified(v, `the IAM role ${principal.roleName}`);
    }
    if (principal.kind === 'root') {
      return fallback('the root user has no configurable session length');
    }
    return fallback('unrecognised identity');
  } catch (e) {
    return fallback(shortError(e));
  }
}

/** Whether a saved check can be used for this sign-in, or a new one is due. */
export function isCheckCurrent(
  check: SessionDurationCheck | null,
  signedInAt: string,
  nowMs: number = Date.now(),
): boolean {
  if (!check || check.signedInAt !== signedInAt) {
    return false;
  }
  return check.verified || nowMs - Date.parse(check.checkedAt) < FAILED_CHECK_RETRY_MS;
}

export function parseSessionDurationCheck(raw: string | null): SessionDurationCheck | null {
  if (!raw) {
    return null;
  }
  try {
    const v = JSON.parse(raw) as Partial<SessionDurationCheck>;
    if (
      typeof v.signedInAt === 'string' &&
      typeof v.durationSeconds === 'number' &&
      v.durationSeconds >= MIN_SIGNIN_SESSION_SECONDS &&
      v.durationSeconds <= MAX_SIGNIN_SESSION_SECONDS &&
      typeof v.verified === 'boolean' &&
      typeof v.checkedAt === 'string' &&
      typeof v.detail === 'string'
    ) {
      return v as SessionDurationCheck;
    }
  } catch {
    // fall through
  }
  return null;
}
