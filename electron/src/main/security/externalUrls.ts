/**
 * Allowlist for URLs the app may hand to the OS browser (`shell.openExternal`).
 * Anything else — other hosts, non-https schemes, credentials in the URL — is refused.
 *
 * Pure module (no `electron` import) for unit tests.
 */

export const REPO_URL = 'https://github.com/shalev396/AWSProfileManager';
export const APP_SITE_URL = 'https://awsprofilemanager.shalev396.com';
export const AWS_CLI_INSTALL_URL =
  'https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html';
export const AWS_LOGIN_DOCS_URL =
  'https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html';
export const IAM_SECURITY_CREDENTIALS_URL =
  'https://console.aws.amazon.com/iam/home#/security_credentials';

/** Exact hosts. */
const EXACT_HOSTS = new Set([
  'docs.aws.amazon.com',
  'aws.amazon.com',
  'console.aws.amazon.com',
  'signin.aws.amazon.com',
  'awsprofilemanager.shalev396.com',
]);

/** Host suffixes (subdomains), e.g. `us-east-1.console.aws.amazon.com`, `us-east-1.signin.aws`. */
const HOST_SUFFIXES = [
  '.console.aws.amazon.com',
  '.signin.aws.amazon.com',
  '.signin.aws',
  '.awsapps.com',
];

const GITHUB_REPO_PATH = '/shalev396/awsprofilemanager';

export function isAllowedExternalUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') {
    return false;
  }
  if (u.username !== '' || u.password !== '' || u.port !== '') {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (EXACT_HOSTS.has(host)) {
    return true;
  }
  if (HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return true;
  }
  if (host === 'github.com') {
    const p = u.pathname.toLowerCase();
    return p === GITHUB_REPO_PATH || p.startsWith(`${GITHUB_REPO_PATH}/`);
  }
  return false;
}
