/**
 * AWS CLI integration for the keyless "AWS sign-in" account type (`aws login`, CLI >= 2.32.0).
 *
 * SECURITY RULES
 * - The CLI is always started with `spawn(file, argsArray, { shell: false })`. Nothing is ever
 *   concatenated into a command line, and every user-controlled value is validated first
 *   (profile names with PROFILE_NAME_RE, regions with REGION_RE).
 * - The process runner is injectable so tests (and future platforms) can replace it.
 * - The app never sees AWS credentials here: `aws login` keeps them in the CLI's own cache
 *   (~/.aws/login/cache), and `sts get-caller-identity` only returns the caller's ARN.
 *
 * Pure Node module (no `electron` import).
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

export const MIN_AWS_CLI_VERSION = '2.32.0';

/**
 * Same character set the app has always enforced for profile names, but it must start with a
 * letter or digit so a name can never be parsed as a CLI option (e.g. `--debug`).
 */
export const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/**
 * AWS region codes: `us-east-1`, `eu-central-2`, `us-gov-west-1`, `cn-north-1`,
 * `us-iso-east-1`, `us-isob-east-1`, `eu-isoe-west-1`, ...
 */
export const REGION_RE = /^[a-z]{2}(-(gov|iso[a-z]?))?-[a-z]+-[0-9]{1,2}$/;

export function isValidProfileName(name: unknown): name is string {
  return typeof name === 'string' && PROFILE_NAME_RE.test(name);
}

export function isValidRegion(region: unknown): region is string {
  return typeof region === 'string' && REGION_RE.test(region);
}

export function assertProfileName(name: unknown): asserts name is string {
  if (!isValidProfileName(name)) {
    throw new Error(
      'Profile name must be 1-64 letters, numbers, hyphens, or underscores, starting with a letter or number',
    );
  }
}

export function assertRegion(region: unknown): asserts region is string {
  if (!isValidRegion(region)) {
    throw new Error('Invalid AWS region (expected something like us-east-1)');
  }
}

// ---------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------

/** Extracts `2.32.1` from `aws-cli/2.32.1 Python/3.13.9 Windows/11 exe/AMD64`. */
export function parseAwsCliVersion(output: string): string | null {
  const m = /aws-cli\/(\d+)\.(\d+)\.(\d+)/.exec(output);
  return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

/** Numeric semver-ish compare: -1 if a < b, 0 if equal, 1 if a > b. Missing parts count as 0. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x < y) {
      return -1;
    }
    if (x > y) {
      return 1;
    }
  }
  return 0;
}

export function isSupportedAwsCliVersion(version: string): boolean {
  return compareVersions(version, MIN_AWS_CLI_VERSION) >= 0;
}

// ---------------------------------------------------------------------------------------------
// Argument builders (validated; always arrays)
// ---------------------------------------------------------------------------------------------

export function buildVersionArgs(): string[] {
  return ['--version'];
}

export interface LoginArgsInput {
  profile: string;
  region: string;
  /** Cross-device flow: CLI prints a URL and reads the authorization code from stdin. */
  remote?: boolean;
  /** Fixed localhost callback port (1024-65535). */
  redirectPort?: number;
}

export function buildLoginArgs(input: LoginArgsInput): string[] {
  assertProfileName(input.profile);
  assertRegion(input.region);
  const args = ['login', '--profile', input.profile, '--region', input.region];
  if (input.remote) {
    args.push('--remote');
  }
  if (input.redirectPort !== undefined) {
    if (!Number.isInteger(input.redirectPort) || input.redirectPort < 1024 || input.redirectPort > 65535) {
      throw new Error('Redirect port must be an integer between 1024 and 65535');
    }
    args.push('--redirect-port', String(input.redirectPort));
  }
  return args;
}

export function buildLogoutArgs(profile: string): string[] {
  assertProfileName(profile);
  return ['logout', '--profile', profile];
}

export function buildLogoutAllArgs(): string[] {
  return ['logout', '--all'];
}

export function buildVerifyArgs(profile: string): string[] {
  assertProfileName(profile);
  return ['sts', 'get-caller-identity', '--profile', profile, '--output', 'json', '--no-cli-pager'];
}

/** IAM role names: [\w+=,.@-]{1,64}. */
export const ROLE_NAME_RE = /^[\w+=,.@-]{1,64}$/;

/** `iam get-login-profile` without --user-name reads the caller's own login profile. */
export function buildGetLoginProfileArgs(profile: string): string[] {
  assertProfileName(profile);
  return ['iam', 'get-login-profile', '--profile', profile, '--output', 'json', '--no-cli-pager'];
}

export function buildGetRoleArgs(profile: string, roleName: string): string[] {
  assertProfileName(profile);
  if (!ROLE_NAME_RE.test(roleName)) {
    throw new Error('Invalid IAM role name.');
  }
  return ['iam', 'get-role', '--role-name', roleName, '--profile', profile, '--output', 'json', '--no-cli-pager'];
}

// ---------------------------------------------------------------------------------------------
// Process runner (injectable)
// ---------------------------------------------------------------------------------------------

export interface RunOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Set when the process could not be started (e.g. ENOENT: CLI not installed). */
  spawnError?: string;
  killed: boolean;
}

export interface RunningProcess {
  readonly result: Promise<RunResult>;
  writeStdin(text: string): void;
  kill(): void;
}

export type ProcessRunner = (file: string, args: readonly string[], opts: RunOptions) => RunningProcess;

/** Default runner: `child_process.spawn` with `shell: false`. */
export const spawnRunner: ProcessRunner = (file, args, opts) => {
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let killed = false;
  const child = spawn(file, [...args], {
    shell: false,
    windowsHide: true,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const result = new Promise<RunResult>((resolve) => {
    let settled = false;
    const finish = (r: RunResult) => {
      if (!settled) {
        settled = true;
        if (timer) {
          clearTimeout(timer);
        }
        resolve(r);
      }
    };
    const timer =
      opts.timeoutMs !== undefined
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, opts.timeoutMs)
        : undefined;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      stdout += d;
      opts.onStdout?.(d);
    });
    child.stderr.on('data', (d: string) => {
      stderr += d;
      opts.onStderr?.(d);
    });
    child.stdin.on('error', () => {
      /* EPIPE if the CLI exits before reading stdin */
    });
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish({ code: null, stdout, stderr, timedOut, killed, spawnError: err.code ?? err.message });
    });
    child.on('close', (code) => {
      finish({ code, stdout, stderr, timedOut, killed });
    });
  });
  return {
    result,
    writeStdin: (text: string) => {
      if (!child.stdin.destroyed) {
        child.stdin.write(text);
      }
    },
    kill: () => {
      killed = true;
      child.kill();
    },
  };
};

/**
 * Environment for CLI children: drop variables that would override the profile we pass
 * (static keys in the environment take precedence for some tools) and disable pagers/prompts.
 */
export function buildChildEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  const drop = new Set([
    'AWS_PROFILE',
    'AWS_DEFAULT_PROFILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_CLI_AUTO_PROMPT',
    'AWS_PAGER',
  ]);
  for (const [k, v] of Object.entries(base)) {
    if (!drop.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  env.AWS_PAGER = '';
  env.AWS_CLI_AUTO_PROMPT = 'off';
  return env;
}

/**
 * Where to look for `aws`. Absolute install locations first (GUI apps on macOS do not inherit the
 * shell PATH; on Windows this avoids picking up an `aws.exe` from the current directory), then
 * the bare name resolved through PATH.
 */
export function defaultAwsCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const out: string[] = [];
  if (platform === 'win32') {
    for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], 'C:\\Program Files']) {
      if (base) {
        out.push(path.win32.join(base, 'Amazon', 'AWSCLIV2', 'aws.exe'));
      }
    }
    // Per-user MSI install ("Install just for me"). Also covers an app that was started before
    // the installer ran and still has the old PATH.
    if (env.LOCALAPPDATA) {
      out.push(path.win32.join(env.LOCALAPPDATA, 'Programs', 'Amazon', 'AWSCLIV2', 'aws.exe'));
    }
  } else if (platform === 'darwin') {
    out.push('/usr/local/bin/aws', '/opt/homebrew/bin/aws');
  } else {
    out.push('/usr/local/bin/aws', '/usr/bin/aws');
  }
  out.push('aws');
  return [...new Set(out)];
}

// ---------------------------------------------------------------------------------------------
// High-level CLI wrapper
// ---------------------------------------------------------------------------------------------

export type AwsCliStatus =
  | { installed: false; minVersion: string }
  | { installed: true; version: string; path: string; supported: boolean; minVersion: string };

export interface CallerIdentity {
  account: string;
  arn: string;
  userId?: string;
}

export interface LoginHandle {
  /** Remote mode: write the authorization code (pasted by the user) to the CLI's stdin. */
  submitCode(code: string): void;
  cancel(): void;
  readonly done: Promise<void>;
}

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const SHORT_TIMEOUT_MS = 60_000;

/** First https URL in CLI output (the sign-in authorization URL). */
export function extractFirstHttpsUrl(text: string): string | null {
  const m = /https:\/\/[^\s"'<>]+/.exec(text);
  return m ? m[0] : null;
}

/** Remote-mode authorization codes are base64 (`state=...&code=...`); reject anything else. */
export function isPlausibleAuthCode(code: string): boolean {
  return /^[A-Za-z0-9+/=_-]{8,4096}$/.test(code);
}

function describeFailure(r: RunResult, what: string): string {
  if (r.spawnError) {
    return `Could not run the AWS CLI (${r.spawnError}).`;
  }
  if (r.timedOut) {
    return `${what} timed out.`;
  }
  const text = (r.stderr.trim() || r.stdout.trim()).split(/\r?\n/).slice(-6).join('\n');
  let msg = text || `${what} failed (exit code ${String(r.code)}).`;
  if (/insufficient.?permission|AccessDenied|not authorized/i.test(text)) {
    msg +=
      '\n\nThe IAM principal needs the AWS managed policy SignInLocalDevelopmentAccess ' +
      '(signin:AuthorizeOAuth2Access, signin:CreateOAuth2Token).';
  }
  return msg;
}

export class AwsCli {
  private resolved: { path: string; version: string } | null = null;

  constructor(
    private readonly runner: ProcessRunner = spawnRunner,
    private readonly candidates: string[] = defaultAwsCandidates(),
    private readonly env: NodeJS.ProcessEnv = buildChildEnv(process.env),
    private readonly fileExists: (p: string) => boolean = (p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    },
  ) {}

  /**
   * Finds the AWS CLI and its version. Prefers the first candidate that meets the minimum
   * version; otherwise reports the newest one found so the UI can say "too old".
   */
  async detect(force = false): Promise<AwsCliStatus> {
    if (this.resolved && !force) {
      return {
        installed: true,
        ...this.resolved,
        supported: isSupportedAwsCliVersion(this.resolved.version),
        minVersion: MIN_AWS_CLI_VERSION,
      };
    }
    this.resolved = null;
    let best: { path: string; version: string } | null = null;
    for (const candidate of this.candidates) {
      if (path.isAbsolute(candidate) && !this.fileExists(candidate)) {
        continue;
      }
      const r = await this.runner(candidate, buildVersionArgs(), {
        env: this.env,
        timeoutMs: 15_000,
      }).result;
      if (r.spawnError || r.code !== 0) {
        continue;
      }
      const version = parseAwsCliVersion(`${r.stdout}\n${r.stderr}`);
      if (!version) {
        continue;
      }
      if (isSupportedAwsCliVersion(version)) {
        best = { path: candidate, version };
        break;
      }
      if (!best || compareVersions(version, best.version) > 0) {
        best = { path: candidate, version };
      }
    }
    if (!best) {
      return { installed: false, minVersion: MIN_AWS_CLI_VERSION };
    }
    const supported = isSupportedAwsCliVersion(best.version);
    if (supported) {
      this.resolved = best;
    }
    return { installed: true, ...best, supported, minVersion: MIN_AWS_CLI_VERSION };
  }

  private async requireSupported(): Promise<string> {
    const st = await this.detect();
    if (!st.installed) {
      throw new Error(
        `AWS CLI not found. Install AWS CLI v2 (${MIN_AWS_CLI_VERSION} or newer) to use AWS sign-in.`,
      );
    }
    if (!st.supported) {
      throw new Error(
        `AWS CLI ${st.version} is too old for "aws login". Update to ${MIN_AWS_CLI_VERSION} or newer.`,
      );
    }
    return st.path;
  }

  /**
   * `aws login --profile P --region R [--remote]`. In normal mode the CLI opens the browser and
   * waits for the localhost callback. In remote mode it prints a URL (passed to `onUrl`) and
   * waits for the code on stdin (`handle.submitCode`).
   */
  async login(
    input: LoginArgsInput & {
      onUrl?: (url: string) => void;
      onOutput?: (text: string) => void;
    },
  ): Promise<LoginHandle> {
    const args = buildLoginArgs(input);
    const exe = await this.requireSupported();
    let seenUrl = false;
    let buffered = '';
    const onChunk = (chunk: string) => {
      input.onOutput?.(chunk);
      if (!seenUrl) {
        buffered += chunk;
        // Only report the URL once it is complete (followed by whitespace/newline).
        const m = /https:\/\/[^\s"'<>]+(?=\s)/.exec(buffered);
        if (m) {
          seenUrl = true;
          input.onUrl?.(m[0]);
        }
      }
    };
    const proc = this.runner(exe, args, {
      env: this.env,
      timeoutMs: LOGIN_TIMEOUT_MS,
      onStdout: onChunk,
      onStderr: onChunk,
    });
    const done = proc.result.then((r) => {
      if (r.killed) {
        throw new Error('Sign-in cancelled.');
      }
      if (r.code !== 0) {
        throw new Error(describeFailure(r, 'aws login'));
      }
    });
    return {
      done,
      submitCode: (code: string) => {
        const c = code.trim();
        if (!isPlausibleAuthCode(c)) {
          throw new Error('That does not look like an AWS sign-in authorization code.');
        }
        proc.writeStdin(`${c}\n`);
      },
      cancel: () => {
        proc.kill();
      },
    };
  }

  async logout(profile: string): Promise<void> {
    const args = buildLogoutArgs(profile);
    const exe = await this.requireSupported();
    const r = await this.runner(exe, args, { env: this.env, timeoutMs: SHORT_TIMEOUT_MS }).result;
    if (r.code !== 0) {
      throw new Error(describeFailure(r, 'aws logout'));
    }
  }

  async logoutAll(): Promise<void> {
    const exe = await this.requireSupported();
    const r = await this.runner(exe, buildLogoutAllArgs(), {
      env: this.env,
      timeoutMs: SHORT_TIMEOUT_MS,
    }).result;
    if (r.code !== 0) {
      throw new Error(describeFailure(r, 'aws logout --all'));
    }
  }

  async getCallerIdentity(profile: string): Promise<CallerIdentity> {
    const args = buildVerifyArgs(profile);
    const exe = await this.requireSupported();
    const r = await this.runner(exe, args, { env: this.env, timeoutMs: SHORT_TIMEOUT_MS }).result;
    if (r.code !== 0) {
      throw new Error(describeFailure(r, 'aws sts get-caller-identity'));
    }
    let parsed: { Account?: unknown; Arn?: unknown; UserId?: unknown };
    try {
      parsed = JSON.parse(r.stdout) as typeof parsed;
    } catch {
      throw new Error('Unexpected output from aws sts get-caller-identity');
    }
    if (typeof parsed.Account !== 'string' || typeof parsed.Arn !== 'string') {
      throw new Error('Unexpected output from aws sts get-caller-identity');
    }
    return {
      account: parsed.Account,
      arn: parsed.Arn,
      ...(typeof parsed.UserId === 'string' ? { userId: parsed.UserId } : {}),
    };
  }

  /** Runs a read-only AWS CLI command and returns its parsed JSON output. */
  private async readJson(args: string[], what: string): Promise<unknown> {
    const exe = await this.requireSupported();
    const r = await this.runner(exe, args, { env: this.env, timeoutMs: SHORT_TIMEOUT_MS }).result;
    if (r.code !== 0) {
      throw new Error(describeFailure(r, what));
    }
    try {
      return JSON.parse(r.stdout) as unknown;
    } catch {
      throw new Error(`Unexpected output from ${what}`);
    }
  }

  getOwnLoginProfile(profile: string): Promise<unknown> {
    return this.readJson(buildGetLoginProfileArgs(profile), 'aws iam get-login-profile');
  }

  getRole(profile: string, roleName: string): Promise<unknown> {
    return this.readJson(buildGetRoleArgs(profile, roleName), 'aws iam get-role');
  }
}

let cliSingleton: AwsCli | null = null;

export function getAwsCli(): AwsCli {
  cliSingleton ??= new AwsCli();
  return cliSingleton;
}

/** Tests / alternate runtimes can inject a CLI wrapper with a fake runner. */
export function setAwsCliForTesting(cli: AwsCli | null): void {
  cliSingleton = cli;
}
