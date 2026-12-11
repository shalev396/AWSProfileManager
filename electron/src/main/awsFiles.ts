/**
 * Reads and writes the shared AWS files (~/.aws/config, ~/.aws/credentials) and caches.
 *
 * SECURITY RULE: this app never writes long-lived access keys. There is no function that adds
 * `aws_access_key_id` / `aws_secret_access_key` / `aws_session_token`, and `writeIniAtomic`
 * refuses any write that would introduce a key value that was not already in that file
 * (it may only keep or remove existing ones). Removing keys also scrubs them from the `.bak`.
 *
 * Pure Node module (no `electron` import) so it can be tested against a temporary HOME.
 */
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createHash } from 'crypto';
import * as ini from 'ini';
import { estimateLoginSession, type LoginSessionEstimate } from './aws/loginSession';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type IniData = Record<string, any>;

export const KEY_FIELDS = ['aws_access_key_id', 'aws_secret_access_key', 'aws_session_token'] as const;

export interface AwsPaths {
  credentials: string;
  config: string;
  dir: string;
}

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p;
}

/**
 * AWS file locations. Honours AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE like the AWS CLI
 * does, so the app and the CLI always read the same files. `dir` stays `~/.aws` (the SSO token
 * cache is always `~/.aws/sso/cache`).
 */
export function getAwsPaths(env: NodeJS.ProcessEnv = process.env): AwsPaths {
  const awsDir = path.join(os.homedir(), '.aws');
  return {
    dir: awsDir,
    credentials: env.AWS_SHARED_CREDENTIALS_FILE
      ? expandHome(env.AWS_SHARED_CREDENTIALS_FILE)
      : path.join(awsDir, 'credentials'),
    config: env.AWS_CONFIG_FILE ? expandHome(env.AWS_CONFIG_FILE) : path.join(awsDir, 'config'),
  };
}

export async function ensureAwsDir(): Promise<void> {
  const { dir, config, credentials } = getAwsPaths();
  try {
    for (const d of new Set([dir, path.dirname(config), path.dirname(credentials)])) {
      await fs.mkdir(d, { recursive: true, mode: 0o700 });
    }
  } catch (error) {
    console.error('Error creating AWS directory:', error);
  }
}

export async function readIni(filePath: string): Promise<IniData> {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    return ini.parse(content);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

function isPlainObject(v: unknown): v is IniData {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Every (section path, key field) -> value in a parsed INI tree (handles `ini`'s dotted nesting). */
export function collectKeyMaterial(data: IniData, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, value] of Object.entries(data)) {
    if (!isPlainObject(value)) {
      continue;
    }
    const sectionPath = prefix ? `${prefix}.${name}` : name;
    for (const f of KEY_FIELDS) {
      const v: unknown = value[f];
      if (typeof v === 'string' && v !== '') {
        out.set(`${sectionPath}\u0000${f}`, v);
      }
    }
    for (const [k, v] of collectKeyMaterial(value, sectionPath)) {
      out.set(k, v);
    }
  }
  return out;
}

export class KeyMaterialWriteError extends Error {
  constructor(filePath: string) {
    super(
      `Refusing to write AWS access keys to ${path.basename(filePath)}: this app no longer stores long-lived keys.`,
    );
    this.name = 'KeyMaterialWriteError';
  }
}

/** Throws unless every key value in `next` already existed at the same place in `previous`. */
export function assertNoNewKeyMaterial(filePath: string, previous: IniData, next: IniData): void {
  const before = collectKeyMaterial(previous);
  for (const [k, v] of collectKeyMaterial(next)) {
    if (before.get(k) !== v) {
      throw new KeyMaterialWriteError(filePath);
    }
  }
}

/** Removes every key field whose value is in `values` (and empty sections left behind). */
function stripKeyValues(data: IniData, values: Set<string>): boolean {
  let changed = false;
  for (const [name, section] of Object.entries(data)) {
    if (!isPlainObject(section)) {
      continue;
    }
    let sectionChanged = false;
    for (const f of KEY_FIELDS) {
      const v: unknown = section[f];
      if (typeof v === 'string' && values.has(v)) {
        delete section[f];
        sectionChanged = true;
      }
    }
    if (stripKeyValues(section, values)) {
      sectionChanged = true;
    }
    if (sectionChanged) {
      changed = true;
      if (Object.keys(section).length === 0) {
        delete data[name];
      }
    }
  }
  return changed;
}

async function writeFileReplace(filePath: string, content: string): Promise<void> {
  const tempPath = `${filePath}.tmp`;
  try {
    await fs.rm(tempPath, { force: true });
    await fs.writeFile(tempPath, content, { mode: 0o600 });
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * Atomic INI write (tmp + rename, mode 0600) with a `.bak` of the previous content.
 * Refuses to introduce key material; if the write removes key values, they are also scrubbed
 * from the `.bak` so the backup never keeps keys the live file no longer has.
 */
export async function writeIniAtomic(filePath: string, data: IniData): Promise<void> {
  const backupPath = `${filePath}.bak`;
  let previousRaw: string | null = null;
  try {
    previousRaw = await fs.readFile(filePath, 'utf-8');
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  const previous: IniData = previousRaw === null ? {} : ini.parse(previousRaw);
  assertNoNewKeyMaterial(filePath, previous, data);

  if (previousRaw !== null) {
    const kept = new Set(collectKeyMaterial(data).values());
    const removed = new Set([...collectKeyMaterial(previous).values()].filter((v) => !kept.has(v)));
    if (removed.size === 0) {
      await fs.writeFile(backupPath, previousRaw, { mode: 0o600 });
    } else {
      stripKeyValues(previous, removed);
      await fs.writeFile(backupPath, ini.stringify(previous), { mode: 0o600 });
    }
  }
  await writeFileReplace(filePath, ini.stringify(data));
}

/** In-place scrub of one file (no new backup is created). Deletes it if nothing is left. */
async function scrubKeyValuesFromFile(filePath: string, values: Set<string>): Promise<boolean> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch {
    return false;
  }
  const data = ini.parse(raw);
  if (!stripKeyValues(data, values)) {
    return false;
  }
  const content = ini.stringify(data);
  if (content.trim() === '') {
    await fs.rm(filePath, { force: true });
  } else {
    await writeFileReplace(filePath, content);
  }
  return true;
}

/** Key values stored for a profile section in credentials/config (and their leftovers). */
async function keyValuesForProfile(profileName: string): Promise<Set<string>> {
  const { credentials, config } = getAwsPaths();
  const values = new Set<string>();
  for (const [file, section] of [
    [credentials, profileName],
    [`${credentials}.bak`, profileName],
    [config, `profile ${profileName}`],
    [`${config}.bak`, `profile ${profileName}`],
  ] as const) {
    const data = await readIni(file).catch(() => ({}) as IniData);
    const s: unknown = data[section];
    if (isPlainObject(s)) {
      for (const f of KEY_FIELDS) {
        const v: unknown = s[f];
        if (typeof v === 'string' && v !== '') {
          values.add(v);
        }
      }
    }
  }
  return values;
}

/**
 * Removes a legacy access key from this computer's AWS files: the profile's own key fields, any
 * other section (e.g. `[default]`) holding the same access key id, and the same values in the
 * `.bak` / `.tmp` leftovers of both files. Returns the files that changed.
 */
export async function scrubAccessKeyFromAwsFiles(params: {
  profileName: string;
  accessKeyId?: string | null;
  secretAccessKey?: string | null;
}): Promise<string[]> {
  const { credentials, config } = getAwsPaths();
  const values = await keyValuesForProfile(params.profileName);
  // A profile's keys are only identifiable by value; also catch sections sharing the key id.
  const ids = new Set<string>();
  if (params.accessKeyId) {
    ids.add(params.accessKeyId);
  }
  for (const v of values) {
    if (/^(AKIA|ASIA)[A-Z0-9]{12,}$/.test(v)) {
      ids.add(v);
    }
  }
  if (params.accessKeyId) {
    values.add(params.accessKeyId);
  }
  if (params.secretAccessKey) {
    values.add(params.secretAccessKey);
  }
  // Secrets paired with a matching key id anywhere (e.g. [default] copied from the profile).
  for (const file of [credentials, `${credentials}.bak`, config, `${config}.bak`]) {
    const data = await readIni(file).catch(() => ({}) as IniData);
    for (const s of Object.values(data)) {
      if (isPlainObject(s) && typeof s.aws_access_key_id === 'string' && ids.has(s.aws_access_key_id)) {
        for (const f of KEY_FIELDS) {
          const v: unknown = s[f];
          if (typeof v === 'string' && v !== '') {
            values.add(v);
          }
        }
      }
    }
  }
  if (values.size === 0) {
    return [];
  }
  const changed: string[] = [];
  for (const file of [
    credentials,
    config,
    `${credentials}.bak`,
    `${config}.bak`,
    `${credentials}.tmp`,
    `${config}.tmp`,
  ]) {
    if (await scrubKeyValuesFromFile(file, values)) {
      changed.push(file);
    }
  }
  return changed;
}

/** True if the credentials file has key fields for this profile. */
export async function profileHasStaticKeys(profileName: string): Promise<boolean> {
  const { credentials, config } = getAwsPaths();
  const cred = await readIni(credentials);
  const conf = await readIni(config);
  const sections: unknown[] = [cred[profileName], conf[`profile ${profileName}`]];
  return sections.some(
    (s) => isPlainObject(s) && KEY_FIELDS.some((f) => typeof s[f] === 'string' && s[f] !== ''),
  );
}

function configSectionName(profileName: string): string {
  return profileName === 'default' ? 'default' : `profile ${profileName}`;
}

export interface SsoProfileParams {
  profileName: string;
  ssoSessionName: string;
  ssoAccountId: string;
  ssoRoleName: string;
  ssoStartUrl: string;
  ssoRegion: string;
  region: string;
  output: string;
}

export async function upsertSsoProfileConfig(params: SsoProfileParams): Promise<void> {
  const { config } = getAwsPaths();
  const data = await readIni(config);

  data[configSectionName(params.profileName)] = {
    sso_session: params.ssoSessionName,
    sso_account_id: params.ssoAccountId,
    sso_role_name: params.ssoRoleName,
    region: params.region,
    output: params.output,
  };

  data[`sso-session ${params.ssoSessionName}`] = {
    sso_start_url: params.ssoStartUrl,
    sso_region: params.ssoRegion,
    sso_registration_scopes: 'sso:account:access',
  };

  await writeIniAtomic(config, data);
}

// ---------------------------------------------------------------------------------------------
// AWS sign-in (`aws login`) profiles
// ---------------------------------------------------------------------------------------------

/** Settings that make `aws login` refuse a profile or would take precedence over login_session. */
const LOGIN_CONFLICTING_KEYS = [
  'sso_session',
  'sso_account_id',
  'sso_role_name',
  'sso_start_url',
  'sso_region',
  'credential_process',
  'role_arn',
  'source_profile',
  'credential_source',
  'web_identity_token_file',
  ...KEY_FIELDS,
];

export async function getLoginSession(profileName: string): Promise<string | null> {
  const { config } = getAwsPaths();
  const data = await readIni(config);
  const section: unknown = data[configSectionName(profileName)];
  if (isPlainObject(section) && typeof section.login_session === 'string' && section.login_session !== '') {
    return section.login_session;
  }
  return null;
}

/**
 * Prepares `[profile P]` for `aws login`: sets region/output, drops settings that conflict with
 * login, and removes the old `login_session` (otherwise the CLI asks an interactive y/n question
 * when signing in as a different principal). Returns the old session so it can be restored if
 * sign-in fails. Refuses when the credentials file still holds static keys for P.
 */
export async function prepareLoginProfileConfig(
  profileName: string,
  region: string,
  output: string,
): Promise<{ previousLoginSession: string | null }> {
  if (await profileHasStaticKeys(profileName)) {
    throw new Error(
      `Profile "${profileName}" still has access keys in your AWS files. Remove them first ` +
        '(Settings → Legacy access keys) or pick another profile name.',
    );
  }
  const { config } = getAwsPaths();
  const data = await readIni(config);
  const name = configSectionName(profileName);
  const existing: IniData = isPlainObject(data[name]) ? data[name] : {};
  const previousLoginSession =
    typeof existing.login_session === 'string' && existing.login_session !== ''
      ? existing.login_session
      : null;
  const next: IniData = {};
  for (const [k, v] of Object.entries(existing)) {
    if (k !== 'login_session' && !LOGIN_CONFLICTING_KEYS.includes(k)) {
      next[k] = v;
    }
  }
  next.region = region;
  next.output = output;
  data[name] = next;
  await writeIniAtomic(config, data);
  return { previousLoginSession };
}

/** Writes region/output for a login profile without touching its login_session. */
export async function upsertLoginProfileConfig(
  profileName: string,
  region: string,
  output: string,
): Promise<void> {
  const { config } = getAwsPaths();
  const data = await readIni(config);
  const name = configSectionName(profileName);
  const existing: IniData = isPlainObject(data[name]) ? data[name] : {};
  data[name] = { ...existing, region, output };
  await writeIniAtomic(config, data);
}

export async function setLoginSession(profileName: string, loginSession: string | null): Promise<void> {
  const { config } = getAwsPaths();
  const data = await readIni(config);
  const name = configSectionName(profileName);
  const existing: IniData = isPlainObject(data[name]) ? data[name] : {};
  if (loginSession === null) {
    delete existing.login_session;
  } else {
    existing.login_session = loginSession;
  }
  data[name] = existing;
  await writeIniAtomic(config, data);
}

/** `AWS_LOGIN_CACHE_DIRECTORY` or `~/.aws/login/cache` (same rules as the AWS CLI). */
export function getLoginCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AWS_LOGIN_CACHE_DIRECTORY;
  if (override) {
    const expanded = override.replace(/%([^%]+)%|\$\{([^}]+)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b, c) => {
      const key = (a ?? b ?? c) as string;
      return env[key] ?? m;
    });
    return expanded.startsWith('~') ? path.join(os.homedir(), expanded.slice(1)) : expanded;
  }
  return path.join(os.homedir(), '.aws', 'login', 'cache');
}

/**
 * The CLI keys its login cache by the *session*, not the profile:
 * `<cache dir>/<sha256(login_session)>.json` (botocore `generate_login_cache_key`).
 */
export function getLoginCacheFilePath(loginSession: string, env: NodeJS.ProcessEnv = process.env): string {
  const hash = createHash('sha256').update(loginSession, 'utf8').digest('hex');
  return path.join(getLoginCacheDir(env), `${hash}.json`);
}

export async function loginCacheExists(loginSession: string): Promise<boolean> {
  try {
    const st = await fs.stat(getLoginCacheFilePath(loginSession));
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Reads the `aws login` cache file for a session and estimates when the session ends
 * (see loginSession.ts for what the CLI stores). `exists` is false when signed out.
 * Never returns any token values.
 */
export async function readLoginSessionInfo(
  loginSession: string,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): Promise<{ exists: boolean; estimate: LoginSessionEstimate | null }> {
  const file = getLoginCacheFilePath(loginSession, env);
  let st;
  try {
    st = await fs.stat(file);
  } catch {
    return { exists: false, estimate: null };
  }
  if (!st.isFile()) {
    return { exists: false, estimate: null };
  }
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf-8'));
  } catch {
    parsed = null;
  }
  return {
    exists: true,
    estimate: estimateLoginSession(parsed, { birthtimeMs: st.birthtimeMs, mtimeMs: st.mtimeMs }, nowMs),
  };
}

/** Fallback for `aws logout` (e.g. CLI uninstalled): delete the cached tokens directly. */
export async function deleteLoginCacheFile(loginSession: string): Promise<boolean> {
  const file = getLoginCacheFilePath(loginSession);
  try {
    await fs.unlink(file);
    return true;
  } catch {
    return false;
  }
}

/** `arn:aws:iam::123456789012:user/alice` -> `123456789012`. */
export function accountIdFromLoginSession(loginSession: string): string | null {
  const m = /^arn:aws[a-z-]*:[a-z]+::(\d{12}):/.exec(loginSession);
  return m?.[1] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Profile inspection and default switching
// ---------------------------------------------------------------------------------------------

export type ProfileAuthType = 'login' | 'sso' | 'access-key' | 'unknown';

export async function getProfileAuthType(profileName: string): Promise<ProfileAuthType> {
  const { config } = getAwsPaths();
  const configData = await readIni(config);
  const section: unknown = configData[configSectionName(profileName)] ?? configData[profileName];
  if (isPlainObject(section) && section.login_session) {
    return 'login';
  }
  if (isPlainObject(section) && (section.sso_session || section.sso_start_url)) {
    return 'sso';
  }
  if (await profileHasStaticKeys(profileName)) {
    return 'access-key';
  }
  return 'unknown';
}

export interface SsoConfigResult {
  ssoSessionName: string;
  ssoAccountId: string;
  ssoRoleName: string;
  ssoStartUrl: string;
  ssoRegion: string;
  region: string;
  output: string;
}

export async function getSsoProfileConfig(profileName: string): Promise<SsoConfigResult | null> {
  const { config } = getAwsPaths();
  const configData = await readIni(config);
  const section = configData[`profile ${profileName}`] || configData[profileName];
  if (!section?.sso_session) {
    return null;
  }
  const ssoSession = configData[`sso-session ${section.sso_session}`] || {};
  return {
    ssoSessionName: section.sso_session,
    ssoAccountId: section.sso_account_id || '',
    ssoRoleName: section.sso_role_name || '',
    ssoStartUrl: ssoSession.sso_start_url || '',
    ssoRegion: ssoSession.sso_region || '',
    region: section.region || '',
    output: section.output || 'json',
  };
}

/**
 * Makes `[default]` use the given profile's short-lived credentials.
 *
 * - AWS sign-in: `[default]` gets the same `login_session` (+ region/output). Because the CLI and
 *   SDKs key the login cache by `sha256(login_session)`, `[default]` reuses the profile's cached
 *   tokens; no second `aws login --profile default` is needed, and `aws logout --profile P`
 *   signs `[default]` out too (same cache file).
 * - IAM Identity Center: `[default]` copies the profile's sso_* settings (same sso-session cache).
 * - Static access keys: refused.
 *
 * In every case `[default]` is removed from ~/.aws/credentials so no stale static key can take
 * precedence over the config file.
 */
export async function setDefaultFromProfile(profileName: string): Promise<void> {
  const { credentials, config } = getAwsPaths();
  const authType = await getProfileAuthType(profileName);
  const configData = await readIni(config);
  const section: IniData | undefined = configData[configSectionName(profileName)] ?? configData[profileName];

  if (authType === 'login' && section) {
    const next: IniData = { login_session: section.login_session };
    if (section.region) {
      next.region = section.region;
    }
    if (section.output) {
      next.output = section.output;
    }
    configData.default = next;
  } else if (authType === 'sso' && section) {
    configData.default = { ...section };
  } else {
    throw new Error(
      `Profile "${profileName}" is not an AWS sign-in or IAM Identity Center profile. ` +
        'Access-key profiles can no longer be made the default.',
    );
  }
  await writeIniAtomic(config, configData);

  const credData = await readIni(credentials);
  if (credData.default) {
    delete credData.default;
    await writeIniAtomic(credentials, credData);
  }
}

export async function listProfiles(): Promise<string[]> {
  const { credentials, config } = getAwsPaths();
  const credData = await readIni(credentials);
  const configData = await readIni(config);

  const profiles = new Set<string>();
  for (const key of Object.keys(credData)) {
    if (key !== 'default') {
      profiles.add(key);
    }
  }
  for (const key of Object.keys(configData)) {
    if (key.startsWith('profile ')) {
      const name = key.slice('profile '.length);
      if (configData[key].sso_session || configData[key].login_session) {
        profiles.add(name);
      }
    }
  }
  return Array.from(profiles);
}

export async function deleteProfile(profileName: string): Promise<void> {
  const { credentials, config } = getAwsPaths();
  const configData = await readIni(config);
  const profileSection = `profile ${profileName}`;
  const section = configData[profileSection] || configData[profileName];

  // If SSO, clean up the sso-session block (only if no other profile references it)
  if (section?.sso_session) {
    const ssoSessionName = section.sso_session;
    const otherReferences = Object.keys(configData).filter((key) => {
      if (key === profileSection || key === profileName) {
        return false;
      }
      return configData[key].sso_session === ssoSessionName;
    });
    if (otherReferences.length === 0) {
      delete configData[`sso-session ${ssoSessionName}`];
    }
  }

  delete configData[profileSection];
  delete configData[profileName];
  await writeIniAtomic(config, configData);

  const credData = await readIni(credentials);
  if (credData[profileName]) {
    delete credData[profileName];
    await writeIniAtomic(credentials, credData);
  }
}

// ---------------------------------------------------------------------------------------------
// IAM Identity Center token cache
// ---------------------------------------------------------------------------------------------

/**
 * CLI/botocore SSO cache filename: `~/.aws/sso/cache/<sha1>.json`.
 * With `sso_session` in config, botocore hashes the **session name**, not the start URL.
 * @see botocore SSOTokenLoader._generate_cache_key
 */
export function getSsoCacheFilePath(startUrl: string, ssoSessionName?: string | null): string {
  const key =
    typeof ssoSessionName === 'string' && ssoSessionName.trim() !== ''
      ? ssoSessionName.trim()
      : startUrl;
  const hash = createHash('sha1').update(key, 'utf8').digest('hex');
  return path.join(getAwsPaths().dir, 'sso', 'cache', `${hash}.json`);
}

export async function ensureSsoCacheDir(): Promise<void> {
  const dir = path.join(getAwsPaths().dir, 'sso', 'cache');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
}

export async function writeSsoLoginCache(params: {
  startUrl: string;
  /** Must match `[sso-session NAME]` — botocore uses this for the cache file name. */
  ssoSessionName: string;
  region: string;
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken?: string;
  expiresAt: string;
  /** Required by AWS CLI/botocore for refresh_token grant; omit if unknown. */
  registrationExpiresAt?: string;
}): Promise<void> {
  await ensureSsoCacheDir();
  const filePath = getSsoCacheFilePath(params.startUrl, params.ssoSessionName);
  const payload: Record<string, string> = {
    startUrl: params.startUrl,
    region: params.region,
    accessToken: params.accessToken,
    expiresAt: params.expiresAt,
    clientId: params.clientId,
    clientSecret: params.clientSecret,
  };
  if (params.refreshToken) {
    payload.refreshToken = params.refreshToken;
  }
  if (params.registrationExpiresAt) {
    payload.registrationExpiresAt = params.registrationExpiresAt;
  }
  await fs.writeFile(filePath, JSON.stringify(payload), { mode: 0o600 });
}

/** Deletes the SSO token cache file this app wrote for a session. */
export async function deleteSsoLoginCache(startUrl: string, ssoSessionName?: string | null): Promise<boolean> {
  try {
    await fs.unlink(getSsoCacheFilePath(startUrl, ssoSessionName));
    return true;
  } catch {
    return false;
  }
}
