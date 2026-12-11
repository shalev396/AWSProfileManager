export type AuthType = "iam" | "sso" | "login";

/** Payload from main when IAM Identity Center device authorization starts (before browser opens). */
export interface SsoDeviceAuthorizationEvent {
  accountId: string;
  userCode: string;
  verificationUri?: string;
  verificationUriComplete?: string;
  expiresIn?: number;
}

export interface Account {
  id: string;
  name: string;
  profileName: string;
  authType: AuthType;
  region?: string;
  output?: string;
  logoPath?: string;
  startUrl?: string;
  awsAccountId?: string;
  roleName?: string;
  ssoRegion?: string;
  ssoSessionName?: string;
  expiresAt?: string | null;
  /** AWS sign-in: CLI login cache present for this profile's session. */
  signedIn?: boolean;
  /** When a browser sign-in is needed again (AWS sign-in: estimated). */
  sessionExpiresAt?: string | null;
  /** True when sessionExpiresAt is an estimate. */
  sessionExpiryEstimated?: boolean;
  sessionExpirySource?: string;
  /** Session length used for the countdown (from IAM, or the 12 h default). */
  sessionDurationSeconds?: number;
  /** True when the session length was read from IAM. */
  sessionDurationVerified?: boolean;
  /** Shown on hover: where the length came from, or why it could not be verified. */
  sessionDurationDetail?: string;
  /** Legacy access-key account (read-only). */
  legacy?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AccountFormData {
  id?: string;
  profileName: string;
  authType: AuthType;
  ssoStartUrl?: string;
  ssoAccountId?: string;
  ssoRoleName?: string;
  ssoRegion?: string;
  ssoSessionName?: string;
  region: string;
  output: string;
  logoPath?: string;
  displayName?: string;
}

/** Sent by main when `aws login` prints its sign-in URL (remote mode needs it shown). */
export interface AwsLoginUrlEvent {
  accountId: string;
  url: string;
  /** Whether main will open it (allowlisted AWS sign-in host). */
  openable: boolean;
}

export type { LegacyKeyAccountPayload as LegacyKeyAccount, AwsCliStatusPayload as AwsCliStatus } from "../preload/index";
