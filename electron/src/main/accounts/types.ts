/**
 * - `login`: AWS sign-in via `aws login` (CLI >= 2.32). The app stores no AWS secrets; the CLI
 *   keeps short-lived credentials + refresh token in ~/.aws/login/cache.
 * - `sso`: IAM Identity Center device flow (tokens encrypted with safeStorage).
 * - `iam`: LEGACY long-lived access keys. Read-only: cannot be created, edited or activated;
 *   only migrated to `login` or removed.
 */
export type AuthType = 'iam' | 'sso' | 'login';

/** Legacy only: read to locate/remove old keys, never written. */
export interface IamSecretPayload {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string | null;
}

export interface SsoSecretPayload {
  oidcClientId?: string;
  oidcClientSecret?: string;
  /** ISO time; mirrors CLI cache `registrationExpiresAt` (OIDC client registration expiry). */
  oidcRegistrationExpiresAt?: string;
  refreshToken?: string;
  accessToken?: string;
  accessTokenExpiresAt?: string;
}

/** Mirrors DB row: unused SSO columns are empty string for IAM accounts. */
export interface AccountRow {
  id: string;
  name: string;
  authType: AuthType;
  awsAccountId: string;
  profileName: string;
  roleName: string;
  region: string;
  output: string;
  startUrl: string;
  ssoRegion: string;
  ssoSessionName: string;
  secretKey: string;
  expiresAt: string | null;
  logoPath: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Returned to renderer — no secret fields */
export interface AccountSummary {
  id: string;
  name: string;
  authType: AuthType;
  awsAccountId?: string;
  profileName: string;
  roleName?: string;
  region?: string;
  output?: string;
  startUrl?: string;
  ssoRegion?: string;
  ssoSessionName?: string;
  expiresAt?: string | null;
  logoPath?: string;
  /**
   * AWS sign-in: whether the CLI login cache for this profile's session exists and the session
   * has not (by estimate) run out.
   */
  signedIn?: boolean;
  /**
   * When the user has to sign in again in the browser. AWS sign-in: estimated from the last
   * browser sign-in + 12 h (see aws/loginSession.ts). IAM Identity Center: `expiresAt`.
   */
  sessionExpiresAt?: string | null;
  /** True when sessionExpiresAt is an estimate (always the case for AWS sign-in). */
  sessionExpiryEstimated?: boolean;
  /** Where the AWS sign-in time came from: 'id-token' | 'file-created' | 'file-modified'. */
  sessionExpirySource?: string;
  /** AWS sign-in: session length used for the countdown (from IAM, or the 12 h default). */
  sessionDurationSeconds?: number;
  /** AWS sign-in: true when the session length was read from IAM. */
  sessionDurationVerified?: boolean;
  /** AWS sign-in: shown on hover, e.g. why the length could not be verified. */
  sessionDurationDetail?: string;
  /** Legacy access-key account (read-only, cannot be activated). */
  legacy?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ResolvedAccount extends AccountRow {
  /** SSO tokens; always `{}` for AWS sign-in accounts (the app holds no AWS secrets for them). */
  secret: SsoSecretPayload;
}

/** Edit form fields (no secrets). */
export interface AccountEditPublic {
  ssoSessionName?: string;
  ssoAccountId?: string;
  ssoRoleName?: string;
  ssoStartUrl?: string;
  ssoRegion?: string;
  region?: string;
  output?: string;
}
