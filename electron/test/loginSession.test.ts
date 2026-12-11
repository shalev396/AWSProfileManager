import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  decodeJwtPayload,
  estimateLoginSession,
  LOGIN_SESSION_DURATION_MS,
} from '../src/main/aws/loginSession';
import * as awsFiles from '../src/main/awsFiles';
import { formatDurationShort, getReauthStatus } from '../src/shared/reauth';
import { useTempHome } from './helpers';

const NOW = Date.parse('2026-12-11T20:00:00Z');
const SESSION = 'arn:aws:iam::123456789012:user/alice';

function jwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(payload)}.sig`;
}

/** Same shape the AWS CLI writes (values are fake). */
function cacheFile(idToken: string, accessExpiresAt: string) {
  return {
    accessToken: {
      accessKeyId: 'ASIAFAKE',
      secretAccessKey: 'fake',
      sessionToken: 'fake',
      accountId: '123456789012',
      expiresAt: accessExpiresAt,
    },
    tokenType: 'aws_sigv4',
    clientId: 'arn:aws:signin:::devtools/same-device',
    refreshToken: 'fake',
    idToken,
    dpopKey: 'fake',
  };
}

describe('estimateLoginSession', () => {
  it('uses the id token sign-in time + 12 h, not the 15-minute access token expiry', () => {
    const signIn = NOW - 3 * 60 * 60 * 1000;
    const est = estimateLoginSession(
      cacheFile(jwt({ sub: SESSION, iat: signIn / 1000 }), '2026-12-11T20:10:00Z'),
      { birthtimeMs: NOW - 60_000, mtimeMs: NOW - 60_000 },
      NOW,
    );
    assert.ok(est);
    assert.equal(est.source, 'id-token');
    assert.equal(est.estimated, true);
    assert.equal(est.signedInAt, new Date(signIn).toISOString());
    assert.equal(est.sessionExpiresAt, new Date(signIn + LOGIN_SESSION_DURATION_MS).toISOString());
    assert.equal(est.accessTokenExpiresAt, '2026-12-11T20:10:00.000Z');
  });

  it('prefers auth_time over iat', () => {
    const est = estimateLoginSession(
      { idToken: jwt({ auth_time: (NOW - 7200_000) / 1000, iat: (NOW - 60_000) / 1000 }) },
      {},
      NOW,
    );
    assert.equal(est?.signedInAt, new Date(NOW - 7200_000).toISOString());
  });

  it('falls back to the file creation time, then modification time', () => {
    const born = NOW - 9 * 3600_000;
    const a = estimateLoginSession({ idToken: 'not-a-jwt' }, { birthtimeMs: born, mtimeMs: NOW }, NOW);
    assert.equal(a?.source, 'file-created');
    assert.equal(a?.sessionExpiresAt, new Date(born + LOGIN_SESSION_DURATION_MS).toISOString());
    const b = estimateLoginSession(null, { birthtimeMs: 0, mtimeMs: born }, NOW);
    assert.equal(b?.source, 'file-modified');
    assert.equal(estimateLoginSession(null, {}, NOW), null);
  });

  it('ignores implausible id token times', () => {
    const future = estimateLoginSession(
      { idToken: jwt({ iat: (NOW + 3600_000) / 1000 }) },
      { birthtimeMs: NOW - 1000 },
      NOW,
    );
    assert.equal(future?.source, 'file-created');
    assert.equal(decodeJwtPayload('a.b'), null);
    assert.equal(decodeJwtPayload(42), null);
  });
});

describe('readLoginSessionInfo', () => {
  let env: ReturnType<typeof useTempHome>;
  beforeEach(() => {
    env = useTempHome();
  });
  afterEach(() => {
    env.restore();
  });

  it('reads <cache dir>/<sha256(login_session)>.json and never returns token values', async () => {
    assert.deepEqual(await awsFiles.readLoginSessionInfo(SESSION), { exists: false, estimate: null });
    const file = awsFiles.getLoginCacheFilePath(SESSION);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const signIn = Date.now() - 3600_000;
    fs.writeFileSync(file, JSON.stringify(cacheFile(jwt({ iat: Math.floor(signIn / 1000) }), new Date().toISOString())));
    const info = await awsFiles.readLoginSessionInfo(SESSION);
    assert.equal(info.exists, true);
    assert.equal(info.estimate?.source, 'id-token');
    assert.equal(JSON.stringify(info).includes('fake'), false);
  });

  it('a corrupt cache file still counts as signed in, with an estimate from the file time', async () => {
    const file = awsFiles.getLoginCacheFilePath(SESSION);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    const info = await awsFiles.readLoginSessionInfo(SESSION);
    assert.equal(info.exists, true);
    assert.ok(info.estimate && info.estimate.source !== 'id-token');
  });
});

describe('getAwsPaths', () => {
  it('honours AWS_CONFIG_FILE and AWS_SHARED_CREDENTIALS_FILE like the CLI', () => {
    const p = awsFiles.getAwsPaths({ AWS_CONFIG_FILE: '/x/config', AWS_SHARED_CREDENTIALS_FILE: '/x/creds' });
    assert.equal(p.config, '/x/config');
    assert.equal(p.credentials, '/x/creds');
    const d = awsFiles.getAwsPaths({});
    assert.ok(d.config.endsWith(path.join('.aws', 'config')));
  });
});

describe('re-authentication countdown', () => {
  it('formats hours and minutes, rounding down', () => {
    assert.equal(formatDurationShort(9 * 3600_000 + 41 * 60_000 + 59_000), '9h 41m');
    assert.equal(formatDurationShort(29 * 60_000), '29m');
    assert.equal(formatDurationShort(30_000), 'under 1m');
  });

  it('reports ok / warn (< 30 min) / expired / unknown', () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    assert.deepEqual(getReauthStatus(at(9 * 3600_000 + 41 * 60_000), NOW), {
      state: 'ok',
      remainingMs: 9 * 3600_000 + 41 * 60_000,
      countdown: '9h 41m',
      label: 'Signed in · re-authenticate in 9h 41m',
    });
    assert.equal(getReauthStatus(at(3 * 3600_000), NOW, { estimated: true }).label, 'Signed in · re-authenticate in ~3h 0m');
    assert.equal(getReauthStatus(at(29 * 60_000), NOW).state, 'warn');
    assert.equal(getReauthStatus(at(30 * 60_000), NOW).state, 'ok');
    const expired = getReauthStatus(at(-1), NOW);
    assert.equal(expired.state, 'expired');
    assert.equal(expired.label, 'Signed out – Sign in');
    assert.equal(getReauthStatus(null, NOW).state, 'unknown');
    assert.equal(getReauthStatus('garbage', NOW).state, 'unknown');
  });
});
