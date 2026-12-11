import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as ini from 'ini';
import * as awsFiles from '../src/main/awsFiles';
import { allFilesText, readText, useTempHome } from './helpers';

const KEY_ID = 'AKIAIOSFODNN7EXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const OTHER_ID = 'AKIAOTHERUSERKEY0001';
const OTHER_SECRET = 'otherSecretValueThatBelongsToTheUser0000';
const SESSION = 'arn:aws:iam::123456789012:user/alice';

let env: ReturnType<typeof useTempHome>;
let credentials: string;
let config: string;

beforeEach(() => {
  env = useTempHome();
  credentials = path.join(env.aws, 'credentials');
  config = path.join(env.aws, 'config');
});

afterEach(() => {
  env.restore();
});

function write(file: string, data: Record<string, unknown>) {
  fs.writeFileSync(file, ini.stringify(data));
}

describe('awsFiles never writes access keys', () => {
  it('writeIniAtomic refuses to add key fields and leaves the file untouched', async () => {
    write(credentials, { other: { aws_access_key_id: OTHER_ID, aws_secret_access_key: OTHER_SECRET } });
    const before = readText(credentials);
    await assert.rejects(
      awsFiles.writeIniAtomic(credentials, {
        other: { aws_access_key_id: OTHER_ID, aws_secret_access_key: OTHER_SECRET },
        prod: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET },
      }),
      awsFiles.KeyMaterialWriteError,
    );
    assert.equal(readText(credentials), before);
    assert.equal(fs.existsSync(`${credentials}.tmp`), false);
  });

  it('writeIniAtomic refuses to copy an existing key into another section', async () => {
    write(credentials, { prod: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET } });
    await assert.rejects(
      awsFiles.writeIniAtomic(credentials, {
        prod: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET },
        default: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET },
      }),
      awsFiles.KeyMaterialWriteError,
    );
  });

  it('writeIniAtomic may keep or remove existing keys', async () => {
    write(credentials, {
      other: { aws_access_key_id: OTHER_ID, aws_secret_access_key: OTHER_SECRET },
      prod: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET },
    });
    await awsFiles.writeIniAtomic(credentials, {
      other: { aws_access_key_id: OTHER_ID, aws_secret_access_key: OTHER_SECRET },
    });
    const now = readText(credentials);
    assert.match(now, new RegExp(OTHER_ID));
    assert.doesNotMatch(now, new RegExp(KEY_ID));
    // The removed key must not survive in the .bak either.
    const bak = readText(`${credentials}.bak`);
    assert.doesNotMatch(bak, new RegExp(KEY_ID));
    assert.doesNotMatch(bak, /wJalrXUtnFEMI/);
    assert.match(bak, new RegExp(OTHER_ID));
  });

  it('no exported writer produces key fields', async () => {
    await awsFiles.upsertSsoProfileConfig({
      profileName: 'sso1',
      ssoSessionName: 'sso1-session',
      ssoAccountId: '123456789012',
      ssoRoleName: 'Admin',
      ssoStartUrl: 'https://example.awsapps.com/start',
      ssoRegion: 'us-east-1',
      region: 'us-east-1',
      output: 'json',
    });
    await awsFiles.prepareLoginProfileConfig('dev', 'eu-west-1', 'json');
    await awsFiles.setLoginSession('dev', SESSION);
    await awsFiles.upsertLoginProfileConfig('dev', 'eu-west-1', 'table');
    await awsFiles.setDefaultFromProfile('dev');
    await awsFiles.setDefaultFromProfile('sso1');
    await awsFiles.writeSsoLoginCache({
      startUrl: 'https://example.awsapps.com/start',
      ssoSessionName: 'sso1-session',
      region: 'us-east-1',
      clientId: 'cid',
      clientSecret: 'csecret',
      accessToken: 'token',
      expiresAt: new Date().toISOString(),
    });
    await awsFiles.deleteProfile('sso1');
    const everything = allFilesText(env.aws);
    for (const f of awsFiles.KEY_FIELDS) {
      assert.equal(everything.includes(f), false, `${f} was written`);
    }
    assert.equal('upsertProfileCredentials' in awsFiles, false);
  });
});

describe('default profile switching', () => {
  it('login: [default] reuses login_session/region and loses static keys', async () => {
    write(config, { 'profile dev': { login_session: SESSION, region: 'eu-west-1', output: 'json' } });
    write(credentials, {
      default: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET },
      other: { aws_access_key_id: OTHER_ID, aws_secret_access_key: OTHER_SECRET },
    });
    await awsFiles.setDefaultFromProfile('dev');
    const conf = ini.parse(readText(config));
    assert.deepEqual({ ...conf.default }, { login_session: SESSION, region: 'eu-west-1', output: 'json' });
    const cred = ini.parse(readText(credentials));
    assert.equal(cred.default, undefined);
    assert.equal(cred.other.aws_access_key_id, OTHER_ID);
    assert.doesNotMatch(readText(`${credentials}.bak`), new RegExp(KEY_ID));
  });

  it('refuses to make an access-key profile the default', async () => {
    write(credentials, { prod: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET } });
    await assert.rejects(awsFiles.setDefaultFromProfile('prod'), /no longer/);
    assert.equal(ini.parse(readText(credentials)).default, undefined);
  });

  it('prepareLoginProfileConfig strips conflicting settings and refuses static keys', async () => {
    write(config, {
      'profile dev': { login_session: SESSION, credential_process: 'x', sso_session: 's', region: 'us-east-1', cli_pager: '' },
    });
    const { previousLoginSession } = await awsFiles.prepareLoginProfileConfig('dev', 'eu-west-1', 'json');
    assert.equal(previousLoginSession, SESSION);
    const section = ini.parse(readText(config))['profile dev'];
    assert.deepEqual({ ...section }, { cli_pager: '', region: 'eu-west-1', output: 'json' });

    write(credentials, { dev: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET } });
    await assert.rejects(awsFiles.prepareLoginProfileConfig('dev', 'eu-west-1', 'json'), /access keys/);
  });

  it('login cache is keyed by sha256(login_session), honouring AWS_LOGIN_CACHE_DIRECTORY', () => {
    const hash = createHash('sha256').update(SESSION).digest('hex');
    assert.equal(
      awsFiles.getLoginCacheFilePath(SESSION),
      path.join(env.home, '.aws', 'login', 'cache', `${hash}.json`),
    );
    const custom = path.join(env.home, 'custom-cache');
    assert.equal(
      awsFiles.getLoginCacheFilePath(SESSION, { AWS_LOGIN_CACHE_DIRECTORY: custom }),
      path.join(custom, `${hash}.json`),
    );
    assert.equal(awsFiles.accountIdFromLoginSession(SESSION), '123456789012');
  });
});

describe('.bak scrubbing of legacy keys', () => {
  it('removes the key from the profile, a [default] copy and every .bak/.tmp', async () => {
    const legacy = { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET };
    const other = { aws_access_key_id: OTHER_ID, aws_secret_access_key: OTHER_SECRET };
    write(credentials, { prod: legacy, default: legacy, other });
    write(`${credentials}.bak`, { prod: legacy, default: { ...legacy } });
    write(`${credentials}.tmp`, { prod: legacy });
    write(config, { 'profile prod': { region: 'us-east-1' }, default: { region: 'us-east-1' } });
    write(`${config}.bak`, { default: { ...legacy, region: 'us-east-1' } });

    const changed = await awsFiles.scrubAccessKeyFromAwsFiles({ profileName: 'prod', accessKeyId: KEY_ID });
    assert.ok(changed.length >= 3);

    const everything = allFilesText(env.aws);
    assert.equal(everything.includes(KEY_ID), false);
    assert.equal(everything.includes(SECRET), false);
    // Unrelated user keys are kept.
    assert.equal(ini.parse(readText(credentials)).other.aws_access_key_id, OTHER_ID);
    // Empty leftovers are deleted; non-key settings survive.
    assert.equal(fs.existsSync(`${credentials}.bak`), false);
    assert.equal(fs.existsSync(`${credentials}.tmp`), false);
    assert.equal(ini.parse(readText(`${config}.bak`)).default.region, 'us-east-1');
    assert.equal(await awsFiles.profileHasStaticKeys('prod'), false);
  });

  it('finds the key by profile name when the encrypted secret is unreadable', async () => {
    write(credentials, {
      prod: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET },
      default: { aws_access_key_id: KEY_ID, aws_secret_access_key: SECRET },
    });
    await awsFiles.scrubAccessKeyFromAwsFiles({ profileName: 'prod' });
    assert.equal(allFilesText(env.aws).includes(SECRET), false);
  });
});
