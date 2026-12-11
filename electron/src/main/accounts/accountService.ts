import { randomUUID } from 'crypto';
import { shell } from 'electron';
import * as awsFiles from '../awsFiles';
import {
  ensureOidcRegistration,
  pollSsoDeviceAuthorization,
  refreshSsoAccessToken,
  getCallerIdentityForResolvedAccount,
  type SsoDeviceAuthorizationStarted,
} from '../aws/awsMainProcess';
import { formatAwsSdkError, isInvalidClientError } from '../aws/awsErrors';
import {
  assertProfileName,
  assertRegion,
  getAwsCli,
  type AwsCliStatus,
  type CallerIdentity,
  type LoginHandle,
} from '../aws/awsCli';
import {
  DEFAULT_SIGNIN_SESSION_SECONDS,
  checkSigninSessionDuration,
  isCheckCurrent,
  parseSessionDurationCheck,
} from '../aws/loginSession';
import { getSecretService, isEncryptionAvailable } from '../security/secretService';
import { getSetting, setSetting } from '../settings/kvSettings';
import { getAccountRepository } from './accountRepository';
import type { AccountRow, AccountSummary, ResolvedAccount, SsoSecretPayload } from './types';
import { copyLogoToStore, removeStoredLogo } from './logos';

export interface CreateSsoInput {
  profileName: string;
  displayName?: string;
  ssoStartUrl: string;
  ssoAccountId: string;
  ssoRoleName: string;
  ssoRegion: string;
  ssoSessionName?: string;
  region: string;
  output: string;
  logoPath?: string;
}

export interface UpdateSsoInput {
  displayName?: string;
  ssoStartUrl: string;
  ssoAccountId: string;
  ssoRoleName: string;
  ssoRegion: string;
  ssoSessionName?: string;
  region: string;
  output: string;
  logoPath?: string;
}

export interface CreateLoginInput {
  profileName: string;
  displayName?: string;
  region: string;
  output: string;
  logoPath?: string;
}

export interface UpdateLoginInput {
  displayName?: string;
  region: string;
  output: string;
  logoPath?: string;
}

export interface LegacyKeyAccount {
  id: string;
  name: string;
  profileName: string;
  region: string;
  /** e.g. `AKIA…WXYZ` so the user can find the key in the IAM console; null if unreadable. */
  accessKeyIdMasked: string | null;
  /** Whether ~/.aws/credentials or config still holds static keys for this profile. */
  keysOnDisk: boolean;
  isActive: boolean;
}

function maskAccessKeyId(id: string): string {
  return id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : '…';
}

export interface SwitchResult {
  verified: boolean;
  identity?: CallerIdentity;
  error?: string;
  requiresSsoLogin?: boolean;
  requiresAwsLogin?: boolean;
}

const OUTPUT_FORMATS = new Set(['json', 'text', 'table', 'yaml', 'yaml-stream']);

function normalizeOutput(output: string | undefined): string {
  return output && OUTPUT_FORMATS.has(output) ? output : 'json';
}

const LEGACY_ERROR =
  'This profile uses long-lived access keys, which are no longer supported. ' +
  'Convert it to AWS sign-in or remove the keys (Settings → Legacy access keys).';

function nowIso(): string {
  return new Date().toISOString();
}

function parseSsoSecret(json: string): SsoSecretPayload {
  if (!json || json === '{}') {
    return {};
  }
  return JSON.parse(json) as SsoSecretPayload;
}

function isUnauthorized(e: unknown): boolean {
  return (e as { name?: string }).name === 'UnauthorizedException';
}

interface SignInEntry {
  handle: LoginHandle | null;
  cancelled: boolean;
  /** Resolves when awsSignIn has fully finished (including restore/cleanup). */
  finished: Promise<void>;
}

/** Refresh OIDC access token this many seconds before its expiry. */
const SSO_ACCESS_REFRESH_SKEW_MS = 60_000;

/** Settings key for the saved session-length check of one login_session. */
function sessionCheckKey(loginSession: string): string {
  return `signin_session_check:${loginSession}`;
}

export class AccountService {
  /** In-flight `aws login` processes, by account id. */
  private readonly loginsInFlight = new Map<string, SignInEntry>();
  private readonly durationChecksInFlight = new Set<string>();
  private readonly sessionInfoListeners: (() => void)[] = [];

  private secret() {
    return getSecretService();
  }

  private repo() {
    return getAccountRepository();
  }

  private cli() {
    return getAwsCli();
  }

  assertEncryption(): void {
    if (!isEncryptionAvailable()) {
      throw new Error(
        'OS secure storage is not available. On Linux, install libsecret / ensure a desktop keyring is running.',
      );
    }
  }

  /**
   * List accounts for the UI. For SSO, OIDC access-token expiry in the encrypted secret
   * (`accessTokenExpiresAt`) is the source of truth; `accounts.expires_at` can lag if older
   * code paths only updated one side — prefer the secret so the card matches right after SSO Login.
   * For AWS sign-in, `signedIn` is whether the CLI's login cache file exists (cheap fs check).
   */
  async listSummaries(): Promise<AccountSummary[]> {
    const summaries = this.repo().listAccounts();
    const out: AccountSummary[] = [];
    for (const summary of summaries) {
      if (summary.authType === 'iam') {
        out.push({ ...summary, legacy: true });
        continue;
      }
      if (summary.authType === 'login') {
        out.push({ ...summary, ...(await this.getLoginSessionStatus(summary.profileName)) });
        continue;
      }
      const row = this.repo().getById(summary.id);
      const raw = row && isEncryptionAvailable() ? this.secret().getSecret(row.secretKey) : null;
      if (!row || !raw) {
        out.push(summary);
        continue;
      }
      const s = parseSsoSecret(raw);
      const secretExp = s.accessTokenExpiresAt;
      if (secretExp != null && secretExp !== '' && !Number.isNaN(Date.parse(secretExp))) {
        if (row.expiresAt !== secretExp) {
          this.repo().updateAccount(summary.id, { expiresAt: secretExp });
        }
        out.push({ ...summary, expiresAt: secretExp });
        continue;
      }
      out.push(summary);
    }
    return out;
  }

  /**
   * Signed-in state plus the estimated time until `aws login` is needed again. A cache file
   * whose estimated session end has passed counts as signed out (its refresh token is expired).
   */
  private async getLoginSessionStatus(
    profileName: string,
  ): Promise<
    Pick<
      AccountSummary,
      | 'signedIn'
      | 'sessionExpiresAt'
      | 'sessionExpiryEstimated'
      | 'sessionExpirySource'
      | 'sessionDurationSeconds'
      | 'sessionDurationVerified'
      | 'sessionDurationDetail'
    >
  > {
    const session = await awsFiles.getLoginSession(profileName);
    if (session === null) {
      return { signedIn: false, sessionExpiresAt: null };
    }
    const { exists, estimate } = await awsFiles.readLoginSessionInfo(session);
    if (!exists) {
      return { signedIn: false, sessionExpiresAt: null };
    }
    if (!estimate) {
      return { signedIn: true, sessionExpiresAt: null };
    }
    const stored = parseSessionDurationCheck(getSetting(sessionCheckKey(session)));
    const check = stored?.signedInAt === estimate.signedInAt ? stored : null;
    const durationSeconds = check?.durationSeconds ?? DEFAULT_SIGNIN_SESSION_SECONDS;
    const expiresMs = Date.parse(estimate.signedInAt) + durationSeconds * 1000;
    const signedIn = expiresMs > Date.now();
    if (signedIn && !isCheckCurrent(stored, estimate.signedInAt)) {
      this.scheduleSessionDurationCheck(profileName, session, estimate.signedInAt);
    }
    return {
      signedIn,
      sessionExpiresAt: new Date(expiresMs).toISOString(),
      // Exact only when the length was read from IAM and the sign-in time from the token.
      sessionExpiryEstimated: !(check?.verified === true && estimate.source === 'id-token'),
      sessionExpirySource: estimate.source,
      sessionDurationSeconds: durationSeconds,
      sessionDurationVerified: check?.verified === true,
      sessionDurationDetail:
        check?.detail ?? 'Checking the session length set in IAM. Using the AWS default of 12 hours until then.',
    };
  }

  /**
   * Reads the session length from IAM in the background (once per browser sign-in; failures are
   * retried after 30 minutes), saves it, and tells the UI to refresh.
   */
  private scheduleSessionDurationCheck(profileName: string, session: string, signedInAt: string): void {
    const key = `${session}|${signedInAt}`;
    if (this.durationChecksInFlight.has(key)) {
      return;
    }
    this.durationChecksInFlight.add(key);
    void checkSigninSessionDuration(this.cli(), profileName, signedInAt)
      .then((check) => {
        setSetting(sessionCheckKey(session), JSON.stringify(check));
        for (const listener of this.sessionInfoListeners) {
          listener();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        this.durationChecksInFlight.delete(key);
      });
  }

  /** Called when a background session check finished (the UI and tray should refresh). */
  onSessionInfoChanged(listener: () => void): void {
    this.sessionInfoListeners.push(listener);
  }

  private async isLoginSignedIn(profileName: string): Promise<boolean> {
    const session = await awsFiles.getLoginSession(profileName);
    return session !== null && (await awsFiles.loginCacheExists(session));
  }

  getActiveAccountId(): string | null {
    return this.repo().getActiveAccountId();
  }

  getById(id: string): AccountRow | null {
    return this.repo().getById(id);
  }

  getResolvedById(id: string): ResolvedAccount {
    const row = this.repo().getById(id);
    if (!row) {
      throw new Error('Account not found');
    }
    if (row.authType === 'iam') {
      throw new Error(LEGACY_ERROR);
    }
    if (row.authType === 'login') {
      return { ...row, secret: {} };
    }
    const raw = this.secret().getSecret(row.secretKey);
    if (raw === null) {
      throw new Error('Missing encrypted secret for account');
    }
    return { ...row, secret: parseSsoSecret(raw) };
  }

  getPublicEditFields(id: string): { summary: AccountSummary } {
    const row = this.repo().getById(id);
    if (!row) {
      throw new Error('Account not found');
    }
    const summary: AccountSummary = {
      id: row.id,
      name: row.name,
      authType: row.authType,
      profileName: row.profileName,
      region: row.region,
      output: row.output,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      ...(row.awsAccountId ? { awsAccountId: row.awsAccountId } : {}),
      ...(row.roleName ? { roleName: row.roleName } : {}),
      ...(row.startUrl ? { startUrl: row.startUrl } : {}),
      ...(row.ssoRegion ? { ssoRegion: row.ssoRegion } : {}),
      ...(row.ssoSessionName ? { ssoSessionName: row.ssoSessionName } : {}),
      ...(row.expiresAt != null ? { expiresAt: row.expiresAt } : {}),
      ...(row.logoPath != null ? { logoPath: row.logoPath } : {}),
      ...(row.authType === 'iam' ? { legacy: true } : {}),
    };
    return { summary };
  }

  private saveSsoSecret(row: AccountRow, payload: SsoSecretPayload): void {
    this.secret().saveSecret(row.secretKey, JSON.stringify(payload));
  }

  private async persistSsoRefreshAfterOidc(
    id: string,
    row: AccountRow,
    prev: SsoSecretPayload,
    refreshed: { accessToken: string; refreshToken?: string; expiresAt: string },
  ): Promise<void> {
    const next: SsoSecretPayload = {
      ...prev,
      accessToken: refreshed.accessToken,
      accessTokenExpiresAt: refreshed.expiresAt,
      ...(refreshed.refreshToken !== undefined
        ? { refreshToken: refreshed.refreshToken }
        : {}),
    };
    this.saveSsoSecret(row, next);
    const ssoRegion = row.ssoRegion || row.region || 'us-east-1';
    if (row.startUrl) {
      const sessionName = row.ssoSessionName || `${row.profileName}-session`;
      await awsFiles.writeSsoLoginCache({
        startUrl: row.startUrl,
        ssoSessionName: sessionName,
        region: ssoRegion,
        clientId: next.oidcClientId!,
        clientSecret: next.oidcClientSecret!,
        accessToken: next.accessToken!,
        expiresAt: next.accessTokenExpiresAt!,
        ...(next.refreshToken !== undefined ? { refreshToken: next.refreshToken } : {}),
        ...(next.oidcRegistrationExpiresAt !== undefined
          ? { registrationExpiresAt: next.oidcRegistrationExpiresAt }
          : {}),
      });
    }
    this.repo().updateAccount(id, { expiresAt: refreshed.expiresAt });
  }

  /**
   * Ensures SSO OIDC access token is present and fresh enough for AWS SSO API calls.
   * Uses refresh_token without browser when possible.
   */
  private async ensureSsoOidcSessionUsable(
    id: string,
  ): Promise<{ ok: true } | { ok: false; requiresSsoLogin: true; message: string }> {
    const row = this.repo().getById(id);
    if (row?.authType !== 'sso') {
      return { ok: true };
    }
    const raw = this.secret().getSecret(row.secretKey);
    if (raw === null) {
      return {
        ok: false,
        requiresSsoLogin: true,
        message: 'Sign in with SSO Login before using this profile.',
      };
    }
    const s = parseSsoSecret(raw);
    if (!s.accessToken) {
      return {
        ok: false,
        requiresSsoLogin: true,
        message: 'Sign in with SSO Login before using this profile.',
      };
    }
    const expIso = s.accessTokenExpiresAt || row.expiresAt || undefined;
    const needsRefresh =
      expIso !== undefined &&
      Date.now() >= new Date(expIso).getTime() - SSO_ACCESS_REFRESH_SKEW_MS;
    if (!needsRefresh) {
      return { ok: true };
    }
    if (!s.refreshToken || !s.oidcClientId || s.oidcClientSecret === undefined) {
      return {
        ok: false,
        requiresSsoLogin: true,
        message: 'SSO session expired. Use SSO Login again.',
      };
    }
    const ssoRegion = row.ssoRegion || row.region || 'us-east-1';
    try {
      const refreshed = await refreshSsoAccessToken({
        ssoRegion,
        clientId: s.oidcClientId,
        clientSecret: s.oidcClientSecret,
        refreshToken: s.refreshToken,
      });
      await this.persistSsoRefreshAfterOidc(id, row, s, refreshed);
      return { ok: true };
    } catch {
      return {
        ok: false,
        requiresSsoLogin: true,
        message: 'SSO session expired. Use SSO Login again.',
      };
    }
  }


  /**
   * Writes the profile's non-secret config to ~/.aws/config. Never writes access keys:
   * legacy `iam` accounts are intentionally not materialized.
   */
  private async materializeToAwsFiles(resolved: ResolvedAccount): Promise<void> {
    const row = resolved;
    if (row.authType === 'login') {
      await awsFiles.upsertLoginProfileConfig(row.profileName, row.region || 'us-east-1', row.output || 'json');
      return;
    }
    if (row.authType !== 'sso') {
      return;
    }
    const s = resolved.secret;
    const sessionName = row.ssoSessionName || `${row.profileName}-session`;
    await awsFiles.upsertSsoProfileConfig({
      profileName: row.profileName,
      ssoSessionName: sessionName,
      ssoAccountId: row.awsAccountId,
      ssoRoleName: row.roleName || row.profileName,
      ssoStartUrl: row.startUrl,
      ssoRegion: row.ssoRegion || row.region || 'us-east-1',
      region: row.region || 'us-east-1',
      output: row.output || 'json',
    });
    if (
      s.accessToken &&
      s.oidcClientId &&
      s.oidcClientSecret !== undefined &&
      row.startUrl &&
      (row.ssoRegion || row.region)
    ) {
      await awsFiles.writeSsoLoginCache({
        startUrl: row.startUrl,
        ssoSessionName: sessionName,
        region: row.ssoRegion || row.region || 'us-east-1',
        clientId: s.oidcClientId,
        clientSecret: s.oidcClientSecret,
        accessToken: s.accessToken,
        expiresAt: s.accessTokenExpiresAt || new Date(Date.now() + 3600_000).toISOString(),
        ...(s.refreshToken !== undefined ? { refreshToken: s.refreshToken } : {}),
        ...(s.oidcRegistrationExpiresAt !== undefined
          ? { registrationExpiresAt: s.oidcRegistrationExpiresAt }
          : {}),
      });
    }
  }

  // -------------------------------------------------------------------------------------------
  // AWS sign-in (`aws login`) accounts
  // -------------------------------------------------------------------------------------------

  async getAwsCliStatus(force = false): Promise<AwsCliStatus> {
    return this.cli().detect(force);
  }

  /** Creates an AWS sign-in account. Stores no AWS secret; sign-in happens via `awsSignIn`. */
  async createLoginAccount(input: CreateLoginInput): Promise<string> {
    assertProfileName(input.profileName);
    assertRegion(input.region);
    if (input.profileName === 'default') {
      throw new Error('"default" is managed by the app when you activate a profile; pick another name.');
    }
    if (this.repo().getByProfileName(input.profileName)) {
      throw new Error(`Profile "${input.profileName}" already exists`);
    }
    if (await awsFiles.profileHasStaticKeys(input.profileName)) {
      throw new Error(
        `Profile "${input.profileName}" has access keys in your AWS files. Remove them or pick another name.`,
      );
    }
    const id = randomUUID();
    const t = nowIso();
    let logoPath: string | null = null;
    if (input.logoPath) {
      try {
        logoPath = await copyLogoToStore(input.logoPath, input.profileName);
      } catch {
        logoPath = null;
      }
    }
    const row: AccountRow = {
      id,
      name: input.displayName?.trim() || input.profileName,
      authType: 'login',
      awsAccountId: '',
      profileName: input.profileName,
      roleName: '',
      region: input.region,
      output: normalizeOutput(input.output),
      startUrl: '',
      ssoRegion: '',
      ssoSessionName: '',
      // Placeholder only (column is NOT NULL UNIQUE); no secrets row is ever written for login.
      secretKey: `login:${randomUUID()}`,
      expiresAt: null,
      logoPath,
      createdAt: t,
      updatedAt: t,
    };
    this.repo().insertAccount(row);
    await this.materializeToAwsFiles(this.getResolvedById(id));
    return id;
  }

  async updateLoginAccount(id: string, input: UpdateLoginInput): Promise<void> {
    const row = this.repo().getById(id);
    if (row?.authType !== 'login') {
      throw new Error('AWS sign-in account not found');
    }
    assertRegion(input.region);
    let logoPath: string | null = row.logoPath;
    if (input.logoPath !== undefined) {
      if (input.logoPath) {
        try {
          logoPath = await copyLogoToStore(input.logoPath, row.profileName);
        } catch {
          logoPath = row.logoPath;
        }
      } else {
        await removeStoredLogo(row.profileName);
        logoPath = null;
      }
    }
    this.repo().updateAccount(id, {
      name: input.displayName !== undefined ? input.displayName.trim() || row.profileName : row.name,
      region: input.region,
      output: normalizeOutput(input.output),
      logoPath,
    });
    await this.materializeToAwsFiles(this.getResolvedById(id));
    if (this.repo().getActiveAccountId() === id && (await awsFiles.getLoginSession(row.profileName))) {
      await awsFiles.setDefaultFromProfile(row.profileName);
    }
  }

  /**
   * Runs `aws login --profile P --region R [--remote]`. The CLI opens the browser (or, in remote
   * mode, prints a URL and waits for the pasted code) and writes `login_session` to
   * ~/.aws/config plus short-lived credentials to its own cache. Nothing secret passes through
   * the app.
   */
  async awsSignIn(
    id: string,
    opts: { remote: boolean; onUrl?: (url: string) => void },
  ): Promise<{ identity?: CallerIdentity }> {
    const row = this.repo().getById(id);
    if (row?.authType !== 'login') {
      throw new Error('AWS sign-in account not found');
    }
    if (this.loginsInFlight.has(id)) {
      throw new Error('Sign-in is already in progress for this profile.');
    }
    let markFinished: () => void = () => undefined;
    const entry: SignInEntry = {
      handle: null,
      cancelled: false,
      finished: new Promise<void>((resolve) => {
        markFinished = resolve;
      }),
    };
    this.loginsInFlight.set(id, entry);
    try {
      return await this.runAwsSignIn(row, entry, opts);
    } finally {
      this.loginsInFlight.delete(id);
      markFinished();
    }
  }

  private async runAwsSignIn(
    row: AccountRow,
    entry: SignInEntry,
    opts: { remote: boolean; onUrl?: (url: string) => void },
  ): Promise<{ identity?: CallerIdentity }> {
    const id = row.id;
    const region = row.region || 'us-east-1';
    const { previousLoginSession } = await awsFiles.prepareLoginProfileConfig(
      row.profileName,
      region,
      row.output || 'json',
    );
    const restorePrevious = async () => {
      if (previousLoginSession && !(await awsFiles.getLoginSession(row.profileName))) {
        await awsFiles.setLoginSession(row.profileName, previousLoginSession);
      }
    };
    try {
      if (entry.cancelled) {
        throw new Error('Sign-in cancelled.');
      }
      entry.handle = await this.cli().login({
        profile: row.profileName,
        region,
        remote: opts.remote,
        ...(opts.onUrl ? { onUrl: opts.onUrl } : {}),
      });
      if (entry.cancelled) {
        entry.handle.cancel();
      }
      await entry.handle.done;
    } catch (e) {
      await restorePrevious();
      throw e;
    }

    const session = await awsFiles.getLoginSession(row.profileName);
    if (!session) {
      throw new Error('aws login finished but did not record a login_session for this profile.');
    }
    // The CLI does not save --region when it has no terminal; make sure the profile keeps it.
    await awsFiles.upsertLoginProfileConfig(row.profileName, region, row.output || 'json');
    const accountId = awsFiles.accountIdFromLoginSession(session);
    if (accountId) {
      this.repo().updateAccount(id, { awsAccountId: accountId });
    }
    if (this.repo().getActiveAccountId() === id) {
      await awsFiles.setDefaultFromProfile(row.profileName);
    }
    try {
      return { identity: await this.cli().getCallerIdentity(row.profileName) };
    } catch {
      return {};
    }
  }

  /** Remote sign-in: forward the code the user pasted to the waiting `aws login --remote`. */
  submitAwsLoginCode(id: string, code: string): void {
    const handle = this.loginsInFlight.get(id)?.handle;
    if (!handle) {
      throw new Error('No sign-in is waiting for a code.');
    }
    handle.submitCode(code);
  }

  /** Stops a running `aws login` and waits until its cleanup has finished. */
  async cancelAwsSignIn(id: string): Promise<void> {
    const entry = this.loginsInFlight.get(id);
    if (!entry) {
      return;
    }
    entry.cancelled = true;
    entry.handle?.cancel();
    await entry.finished;
  }

  async cancelAllSignIns(): Promise<void> {
    await Promise.all([...this.loginsInFlight.keys()].map((id) => this.cancelAwsSignIn(id)));
  }

  // -------------------------------------------------------------------------------------------
  // Sign-out
  // -------------------------------------------------------------------------------------------

  /**
   * Signs one profile out so nothing usable is left on disk for it:
   * - AWS sign-in: `aws logout --profile P` (+ direct cache-file delete as fallback). Because the
   *   cache is keyed by login_session, a [default] copied from this profile is signed out too.
   * - IAM Identity Center: delete the app's encrypted tokens and the ~/.aws/sso/cache file it wrote.
   */
  async signOut(id: string): Promise<void> {
    const row = this.repo().getById(id);
    if (!row) {
      throw new Error('Account not found');
    }
    if (row.authType === 'iam') {
      throw new Error(LEGACY_ERROR);
    }
    if (row.authType === 'login') {
      await this.cancelAwsSignIn(id);
      await this.logoutLoginProfile(row.profileName);
      return;
    }
    this.secret().deleteSecret(row.secretKey);
    this.secret().compact();
    if (row.startUrl) {
      await awsFiles.deleteSsoLoginCache(row.startUrl, row.ssoSessionName || `${row.profileName}-session`);
    }
    this.repo().updateAccount(id, { expiresAt: null });
  }

  /**
   * "Sign out of everything": `aws logout --all` (every `aws login` profile on this machine),
   * the per-profile cache files as a fallback, and all IAM Identity Center tokens.
   */
  async signOutAll(): Promise<{ errors: string[] }> {
    const errors: string[] = [];
    await this.cancelAllSignIns();
    const rows = this.repo()
      .listAccounts()
      .map((s) => this.repo().getById(s.id))
      .filter((r): r is AccountRow => r !== null);
    const loginRows = rows.filter((r) => r.authType === 'login');
    try {
      const st = await this.cli().detect();
      if (st.installed && st.supported) {
        await this.cli().logoutAll();
      }
    } catch (e) {
      errors.push((e as Error).message);
    }
    for (const r of loginRows) {
      const session = await awsFiles.getLoginSession(r.profileName);
      if (session) {
        await awsFiles.deleteLoginCacheFile(session);
        if (await awsFiles.loginCacheExists(session)) {
          errors.push(`Could not remove cached credentials for ${r.profileName}`);
        }
      }
    }
    for (const r of rows.filter((x) => x.authType === 'sso')) {
      try {
        await this.signOut(r.id);
      } catch (e) {
        errors.push(`${r.profileName}: ${(e as Error).message}`);
      }
    }
    return { errors };
  }

  /** `aws logout --profile P`, then delete the cache file directly in case the CLI is gone. */
  private async logoutLoginProfile(profileName: string): Promise<void> {
    const session = await awsFiles.getLoginSession(profileName);
    let cliError: unknown = null;
    try {
      await this.cli().logout(profileName);
    } catch (e) {
      cliError = e;
    }
    if (session) {
      await awsFiles.deleteLoginCacheFile(session);
    }
    if (cliError && session && (await awsFiles.loginCacheExists(session))) {
      throw cliError;
    }
  }

  async createSsoAccount(input: CreateSsoInput): Promise<string> {
    this.assertEncryption();
    if (this.repo().getByProfileName(input.profileName)) {
      throw new Error(`Profile "${input.profileName}" already exists`);
    }
    const id = randomUUID();
    const secretKey = randomUUID();
    const t = nowIso();
    const display = input.displayName?.trim() || input.profileName;
    const sessionName = input.ssoSessionName?.trim() || `${input.profileName}-session`;

    this.secret().saveSecret(secretKey, JSON.stringify({} satisfies SsoSecretPayload));

    let logoPath: string | null = null;
    if (input.logoPath) {
      try {
        logoPath = await copyLogoToStore(input.logoPath, input.profileName);
      } catch {
        logoPath = null;
      }
    }

    const row: AccountRow = {
      id,
      name: display,
      authType: 'sso',
      awsAccountId: input.ssoAccountId,
      profileName: input.profileName,
      roleName: input.ssoRoleName,
      region: input.region || 'us-east-1',
      output: input.output || 'json',
      startUrl: input.ssoStartUrl,
      ssoRegion: input.ssoRegion || input.region || 'us-east-1',
      ssoSessionName: sessionName,
      secretKey,
      expiresAt: null,
      logoPath,
      createdAt: t,
      updatedAt: t,
    };
    this.repo().insertAccount(row);

    const resolved = this.getResolvedById(id);
    await this.materializeToAwsFiles(resolved);
    return id;
  }

  async updateSsoAccount(id: string, input: UpdateSsoInput): Promise<void> {
    this.assertEncryption();
    const row = this.repo().getById(id);
    if (row?.authType !== 'sso') {
      throw new Error('SSO account not found');
    }

    let logoPath: string | null = row.logoPath;
    if (input.logoPath !== undefined) {
      if (input.logoPath) {
        try {
          logoPath = await copyLogoToStore(input.logoPath, row.profileName);
        } catch {
          logoPath = row.logoPath;
        }
      } else {
        await removeStoredLogo(row.profileName);
        logoPath = null;
      }
    }

    const sessionName = input.ssoSessionName?.trim() || row.ssoSessionName || `${row.profileName}-session`;

    const nextName =
      input.displayName !== undefined
        ? input.displayName.trim() || row.profileName
        : row.name;
    this.repo().updateAccount(id, {
      name: nextName,
      awsAccountId: input.ssoAccountId,
      roleName: input.ssoRoleName,
      region: input.region,
      output: input.output,
      startUrl: input.ssoStartUrl,
      ssoRegion: input.ssoRegion || input.region,
      ssoSessionName: sessionName,
      logoPath,
    });

    const resolved = this.getResolvedById(id);
    await this.materializeToAwsFiles(resolved);
  }

  async deleteAccount(id: string): Promise<void> {
    const row = this.repo().getById(id);
    if (!row) {
      return;
    }
    if (row.authType === 'login') {
      await this.cancelAwsSignIn(id);
      await this.logoutLoginProfile(row.profileName).catch(() => undefined);
    } else if (row.authType === 'sso' && row.startUrl) {
      await awsFiles.deleteSsoLoginCache(row.startUrl, row.ssoSessionName || `${row.profileName}-session`);
    } else if (row.authType === 'iam') {
      await this.scrubLegacyKeys(row);
    }
    await awsFiles.deleteProfile(row.profileName);
    await removeStoredLogo(row.profileName);
    const sk = row.secretKey;
    if (this.repo().getActiveAccountId() === id) {
      this.repo().setActiveAccountId(null);
    }
    this.repo().deleteAccount(id);
    this.secret().deleteSecret(sk);
    this.secret().compact();
  }

  // -------------------------------------------------------------------------------------------
  // Legacy access-key migration
  // -------------------------------------------------------------------------------------------

  private readLegacyKeyId(row: AccountRow): string | null {
    try {
      const raw = isEncryptionAvailable() ? this.secret().getSecret(row.secretKey) : null;
      if (!raw) {
        return null;
      }
      const p = JSON.parse(raw) as { accessKeyId?: unknown };
      return typeof p.accessKeyId === 'string' ? p.accessKeyId : null;
    } catch {
      return null;
    }
  }

  async listLegacyKeyAccounts(): Promise<LegacyKeyAccount[]> {
    const active = this.repo().getActiveAccountId();
    const out: LegacyKeyAccount[] = [];
    for (const s of this.repo().listAccounts()) {
      if (s.authType !== 'iam') {
        continue;
      }
      const row = this.repo().getById(s.id);
      if (!row) {
        continue;
      }
      const keyId = this.readLegacyKeyId(row);
      out.push({
        id: row.id,
        name: row.name,
        profileName: row.profileName,
        region: row.region || 'us-east-1',
        accessKeyIdMasked: keyId ? maskAccessKeyId(keyId) : null,
        keysOnDisk: await awsFiles.profileHasStaticKeys(row.profileName),
        isActive: active === row.id,
      });
    }
    return out;
  }

  /**
   * "Remove keys from this computer": scrub the keys from ~/.aws/credentials and config (and any
   * [default] holding the same key id, plus the .bak/.tmp leftovers), delete the encrypted secret
   * and the account row. The key itself stays valid in AWS until it is deactivated in IAM.
   */
  async removeLegacyKeys(id: string): Promise<{ filesChanged: string[] }> {
    const row = this.repo().getById(id);
    if (row?.authType !== 'iam') {
      throw new Error('Legacy access-key account not found');
    }
    const filesChanged = await this.scrubLegacyKeys(row);
    await awsFiles.deleteProfile(row.profileName);
    await removeStoredLogo(row.profileName);
    if (this.repo().getActiveAccountId() === id) {
      this.repo().setActiveAccountId(null);
    }
    this.repo().deleteAccount(id);
    this.secret().deleteSecret(row.secretKey);
    this.secret().compact();
    return { filesChanged };
  }

  /**
   * "Convert to AWS sign-in": removes the keys exactly like removeLegacyKeys, then turns the same
   * row (same profile name, display name and logo) into a `login` account. The caller then runs
   * awsSignIn for it.
   */
  async convertLegacyToLogin(id: string, region: string): Promise<{ filesChanged: string[] }> {
    assertRegion(region);
    const row = this.repo().getById(id);
    if (row?.authType !== 'iam') {
      throw new Error('Legacy access-key account not found');
    }
    const filesChanged = await this.scrubLegacyKeys(row);
    this.repo().convertToLogin(id, region, `login:${randomUUID()}`);
    this.secret().deleteSecret(row.secretKey);
    this.secret().compact();
    if (this.repo().getActiveAccountId() === id) {
      this.repo().setActiveAccountId(null);
    }
    await awsFiles.upsertLoginProfileConfig(row.profileName, region, row.output || 'json');
    return { filesChanged };
  }

  /** Removes a legacy account's access keys from the AWS files (and their .bak copies). */
  private async scrubLegacyKeys(row: AccountRow): Promise<string[]> {
    let accessKeyId: string | null = null;
    let secretAccessKey: string | null = null;
    try {
      const raw = isEncryptionAvailable() ? this.secret().getSecret(row.secretKey) : null;
      if (raw) {
        const p = JSON.parse(raw) as { accessKeyId?: unknown; secretAccessKey?: unknown };
        accessKeyId = typeof p.accessKeyId === 'string' ? p.accessKeyId : null;
        secretAccessKey = typeof p.secretAccessKey === 'string' ? p.secretAccessKey : null;
      }
    } catch {
      /* fall back to scrubbing by profile name */
    }
    return awsFiles.scrubAccessKeyFromAwsFiles({ profileName: row.profileName, accessKeyId, secretAccessKey });
  }

  async switchAccount(id: string): Promise<SwitchResult> {
    const row = this.repo().getById(id);
    if (!row) {
      return { verified: false, error: 'Account not found' };
    }
    if (row.authType === 'iam') {
      return { verified: false, error: LEGACY_ERROR };
    }
    if (row.authType === 'login') {
      if (!(await this.isLoginSignedIn(row.profileName))) {
        return {
          verified: false,
          error: `You are signed out of "${row.name || row.profileName}". Sign in to use it.`,
          requiresAwsLogin: true,
        };
      }
      try {
        await awsFiles.setDefaultFromProfile(row.profileName);
        this.repo().setActiveAccountId(id);
      } catch (e: unknown) {
        return { verified: false, error: (e as Error).message };
      }
      try {
        return { verified: true, identity: await this.cli().getCallerIdentity(row.profileName) };
      } catch {
        return { verified: false };
      }
    }
    const gate = await this.ensureSsoOidcSessionUsable(id);
    if (!gate.ok) {
      return {
        verified: false,
        error: gate.message,
        requiresSsoLogin: true,
      };
    }
    try {
      const resolved = this.getResolvedById(id);
      await this.materializeToAwsFiles(resolved);
      await awsFiles.setDefaultFromProfile(row.profileName);
      this.repo().setActiveAccountId(id);
      try {
        const identity = await this.verifyAccountIdentity(id);
        return { verified: true, identity };
      } catch {
        return { verified: false };
      }
    } catch (e: unknown) {
      return { verified: false, error: formatAwsSdkError(e) };
    }
  }

  async verifyAccountIdentity(id: string): Promise<CallerIdentity> {
    const row = this.repo().getById(id);
    if (!row) {
      throw new Error('Account not found');
    }
    if (row.authType === 'iam') {
      throw new Error(LEGACY_ERROR);
    }
    if (row.authType === 'login') {
      return this.cli().getCallerIdentity(row.profileName);
    }
    let resolved = this.getResolvedById(id);
    try {
      return await getCallerIdentityForResolvedAccount(resolved);
    } catch (e: unknown) {
      if (!isUnauthorized(e)) {
        throw e;
      }
      const s = resolved.secret;
      if (!s.refreshToken || !s.oidcClientId || s.oidcClientSecret === undefined) {
        throw e;
      }
      const ssoRegion = row.ssoRegion || row.region || 'us-east-1';
      const refreshed = await refreshSsoAccessToken({
        ssoRegion,
        clientId: s.oidcClientId,
        clientSecret: s.oidcClientSecret,
        refreshToken: s.refreshToken,
      });
      await this.persistSsoRefreshAfterOidc(id, row, s, refreshed);
      resolved = this.getResolvedById(id);
      return getCallerIdentityForResolvedAccount(resolved);
    }
  }

  async ssoLogin(
    id: string,
    hooks?: {
      onDeviceAuthorizationStarted?: (info: SsoDeviceAuthorizationStarted) => void;
    },
  ): Promise<{ accessExpiryUnchanged: boolean }> {
    try {
      return await this.ssoLoginOnce(id, hooks);
    } catch (e: unknown) {
      if (!isInvalidClientError(e)) {
        throw e;
      }
      const row = this.repo().getById(id);
      if (row?.authType !== 'sso') {
        throw e;
      }
      const raw = this.secret().getSecret(row.secretKey);
      const existing = raw ? parseSsoSecret(raw) : {};
      const cleared: SsoSecretPayload = {
        ...existing,
        oidcClientId: undefined,
        oidcClientSecret: undefined,
        oidcRegistrationExpiresAt: undefined,
      };
      this.saveSsoSecret(row, cleared);
      return this.ssoLoginOnce(id, hooks);
    }
  }

  private async ssoLoginOnce(
    id: string,
    hooks?: {
      onDeviceAuthorizationStarted?: (info: SsoDeviceAuthorizationStarted) => void;
    },
  ): Promise<{ accessExpiryUnchanged: boolean }> {
    this.assertEncryption();
    const row = this.repo().getById(id);
    if (row?.authType !== 'sso') {
      throw new Error('SSO account not found');
    }
    if (!row.startUrl || !row.ssoRegion) {
      throw new Error('SSO start URL and region are required');
    }
    const raw = this.secret().getSecret(row.secretKey);
    const existing = raw ? parseSsoSecret(raw) : {};
    const priorExpiryMs =
      existing.accessTokenExpiresAt != null &&
      existing.accessTokenExpiresAt !== '' &&
      !Number.isNaN(Date.parse(existing.accessTokenExpiresAt))
        ? Date.parse(existing.accessTokenExpiresAt)
        : 0;
    const ssoRegion = row.ssoRegion || row.region || 'us-east-1';
    const { clientId, clientSecret, registrationExpiresAt } = await ensureOidcRegistration(
      ssoRegion,
      {
        ...(existing.oidcClientId !== undefined ? { oidcClientId: existing.oidcClientId } : {}),
        ...(existing.oidcClientSecret !== undefined
          ? { oidcClientSecret: existing.oidcClientSecret }
          : {}),
        ...(existing.oidcRegistrationExpiresAt !== undefined
          ? { oidcRegistrationExpiresAt: existing.oidcRegistrationExpiresAt }
          : {}),
      },
    );

    let secretPayload: SsoSecretPayload = {
      ...existing,
      oidcClientId: clientId,
      oidcClientSecret: clientSecret,
    };
    if (registrationExpiresAt !== undefined) {
      secretPayload = { ...secretPayload, oidcRegistrationExpiresAt: registrationExpiresAt };
    }
    this.saveSsoSecret(row, secretPayload);

    const tokens = await pollSsoDeviceAuthorization({
      ssoRegion,
      clientId,
      clientSecret,
      startUrl: row.startUrl,
      openUrl: (url) => {
        void shell.openExternal(url);
      },
      ...(hooks?.onDeviceAuthorizationStarted !== undefined
        ? { onDeviceAuthorizationStarted: hooks.onDeviceAuthorizationStarted }
        : {}),
    });

    const expiresAtIso =
      tokens.expiresAt && !Number.isNaN(Date.parse(tokens.expiresAt))
        ? tokens.expiresAt
        : new Date(Date.now() + 3600_000).toISOString();

    const newExpiryMs = Date.parse(expiresAtIso);
    const accessExpiryUnchanged =
      priorExpiryMs > 0 && Math.abs(newExpiryMs - priorExpiryMs) <= 60_000;

    secretPayload = {
      ...secretPayload,
      accessToken: tokens.accessToken,
      accessTokenExpiresAt: expiresAtIso,
      ...(tokens.refreshToken !== undefined ? { refreshToken: tokens.refreshToken } : {}),
    };
    this.saveSsoSecret(row, secretPayload);
    this.repo().updateAccount(id, { expiresAt: expiresAtIso });

    const resolved = this.getResolvedById(id);
    await this.materializeToAwsFiles(resolved);
    if (this.repo().getActiveAccountId() === id) {
      await awsFiles.setDefaultFromProfile(row.profileName);
    }

    return { accessExpiryUnchanged };
  }
}

let serviceSingleton: AccountService | null = null;

export function getAccountService(): AccountService {
  if (!serviceSingleton) {
    serviceSingleton = new AccountService();
  }
  return serviceSingleton;
}
