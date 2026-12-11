import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createSenderGuard,
  isTrustedRendererUrl,
  UntrustedIpcSenderError,
  type IpcEventLike,
} from '../src/main/security/ipcSender';
import { isAllowedExternalUrl } from '../src/main/security/externalUrls';

const win = { rendererIndexPath: 'C:\\Program Files\\AWS Profile Manager\\resources\\app.asar\\out\\renderer\\index.html', platform: 'win32' as const };
const posix = { rendererIndexPath: '/opt/apm/resources/app.asar/out/renderer/index.html', platform: 'linux' as const };

describe('isTrustedRendererUrl', () => {
  it('accepts the packaged renderer file (ignoring query and hash)', () => {
    assert.equal(
      isTrustedRendererUrl('file:///C:/Program%20Files/AWS%20Profile%20Manager/resources/app.asar/out/renderer/index.html', win),
      true,
    );
    assert.equal(
      isTrustedRendererUrl('file:///c:/program%20files/aws%20profile%20manager/resources/app.asar/out/renderer/index.html#/x', win),
      true,
    );
    assert.equal(isTrustedRendererUrl('file:///opt/apm/resources/app.asar/out/renderer/index.html?a=1', posix), true);
  });

  it('rejects other files, other origins and junk', () => {
    for (const url of [
      'file:///opt/apm/resources/app.asar/out/renderer/other.html',
      'file:///etc/passwd',
      'file:///opt/apm/resources/app.asar/out/renderer/../renderer/index.html.evil',
      'https://evil.example/index.html',
      'http://localhost:5173/',
      'javascript:alert(1)',
      'data:text/html,hi',
      '',
      undefined,
      null,
    ]) {
      assert.equal(isTrustedRendererUrl(url, posix), false, String(url));
    }
  });

  it('accepts the dev server origin only in dev', () => {
    const dev = { ...posix, devServerUrl: 'http://localhost:5173' };
    assert.equal(isTrustedRendererUrl('http://localhost:5173/', dev), true);
    assert.equal(isTrustedRendererUrl('http://localhost:5173/src/x?y', dev), true);
    assert.equal(isTrustedRendererUrl('http://localhost:5174/', dev), false);
    assert.equal(isTrustedRendererUrl('http://127.0.0.1:5173/', dev), false);
  });
});

describe('createSenderGuard', () => {
  const guard = createSenderGuard((url) => url === 'app://ok');

  it('runs the handler for the trusted frame', () => {
    const wrapped = guard('ch', (_e: IpcEventLike, a: number, b: number) => a + b);
    assert.equal(wrapped({ senderFrame: { url: 'app://ok' } }, 2, 3), 5);
  });

  it('blocks untrusted or missing frames without calling the handler', () => {
    let called = 0;
    const blocked: string[] = [];
    const g = createSenderGuard((url) => url === 'app://ok', (ch) => blocked.push(ch));
    const wrapped = g('accounts:delete', () => {
      called++;
      return 'done';
    });
    assert.throws(() => wrapped({ senderFrame: { url: 'https://evil.example' } }), UntrustedIpcSenderError);
    assert.throws(() => wrapped({ senderFrame: null }), UntrustedIpcSenderError);
    assert.throws(() => wrapped({}), UntrustedIpcSenderError);
    assert.equal(called, 0);
    assert.deepEqual(blocked, ['accounts:delete', 'accounts:delete', 'accounts:delete']);
  });
});

describe('isAllowedExternalUrl', () => {
  it('allows only https AWS docs/console/sign-in, the repo and the site', () => {
    for (const ok of [
      'https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html',
      'https://console.aws.amazon.com/iam/home#/security_credentials',
      'https://us-east-1.signin.aws.amazon.com/v1/authorize?x=1',
      'https://github.com/shalev396/AWSProfileManager/issues',
      'https://awsprofilemanager.shalev396.com/',
    ]) {
      assert.equal(isAllowedExternalUrl(ok), true, ok);
    }
    for (const bad of [
      'http://docs.aws.amazon.com/',
      'https://docs.aws.amazon.com.evil.example/',
      'https://evilconsole.aws.amazon.com.example/',
      'https://github.com/someone-else/repo',
      'https://user:pw@console.aws.amazon.com/',
      'file:///C:/Windows/System32/calc.exe',
      'javascript:alert(1)',
      'not a url',
    ]) {
      assert.equal(isAllowedExternalUrl(bad), false, bad);
    }
  });
});
