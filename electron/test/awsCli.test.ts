import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AwsCli,
  buildChildEnv,
  buildLoginArgs,
  buildLogoutAllArgs,
  buildLogoutArgs,
  buildVerifyArgs,
  compareVersions,
  isPlausibleAuthCode,
  isSupportedAwsCliVersion,
  isValidRegion,
  parseAwsCliVersion,
  spawnRunner,
  type ProcessRunner,
  type RunResult,
} from '../src/main/aws/awsCli';

describe('version detection', () => {
  it('parses `aws --version` output', () => {
    assert.equal(
      parseAwsCliVersion('aws-cli/2.32.1 Python/3.13.9 Windows/11 exe/AMD64'),
      '2.32.1',
    );
    assert.equal(parseAwsCliVersion('aws-cli/1.18.69 Python/2.7.18 Linux/5.4 botocore/1.16.19'), '1.18.69');
    assert.equal(parseAwsCliVersion('command not found'), null);
  });

  it('compares versions numerically', () => {
    assert.equal(compareVersions('2.32.0', '2.32.0'), 0);
    assert.equal(compareVersions('2.31.99', '2.32.0'), -1);
    assert.equal(compareVersions('2.100.0', '2.32.0'), 1);
    assert.equal(compareVersions('3.0.0', '2.32.0'), 1);
    assert.equal(compareVersions('2.32', '2.32.0'), 0);
    assert.equal(isSupportedAwsCliVersion('2.32.0'), true);
    assert.equal(isSupportedAwsCliVersion('2.31.40'), false);
    assert.equal(isSupportedAwsCliVersion('1.40.0'), false);
  });
});

describe('argument builders', () => {
  it('builds plain argument arrays', () => {
    assert.deepEqual(buildLoginArgs({ profile: 'dev', region: 'eu-west-1' }), [
      'login', '--profile', 'dev', '--region', 'eu-west-1',
    ]);
    assert.deepEqual(buildLoginArgs({ profile: 'dev_2', region: 'us-gov-west-1', remote: true, redirectPort: 8400 }), [
      'login', '--profile', 'dev_2', '--region', 'us-gov-west-1', '--remote', '--redirect-port', '8400',
    ]);
    assert.deepEqual(buildLogoutArgs('dev'), ['logout', '--profile', 'dev']);
    assert.deepEqual(buildLogoutAllArgs(), ['logout', '--all']);
    assert.deepEqual(buildVerifyArgs('dev'), [
      'sts', 'get-caller-identity', '--profile', 'dev', '--output', 'json', '--no-cli-pager',
    ]);
  });

  it('rejects anything that could smuggle extra arguments or shell syntax', () => {
    for (const profile of ['', 'dev prod', 'dev;calc', '--debug', 'a&b', '$(id)', 'x'.repeat(65), 'dev\n']) {
      assert.throws(() => buildLoginArgs({ profile, region: 'us-east-1' }), /Profile name/);
      assert.throws(() => buildLogoutArgs(profile), /Profile name/);
      assert.throws(() => buildVerifyArgs(profile), /Profile name/);
    }
    for (const region of ['', 'us-east-1 --debug', 'US-EAST-1', 'us-east', '../x', 'us-east-1;']) {
      assert.throws(() => buildLoginArgs({ profile: 'dev', region }), /region/);
    }
    assert.throws(() => buildLoginArgs({ profile: 'dev', region: 'us-east-1', redirectPort: 80 }), /port/);
    for (const ok of ['us-east-1', 'eu-central-2', 'ap-southeast-4', 'cn-north-1', 'us-isob-east-1', 'il-central-1']) {
      assert.equal(isValidRegion(ok), true, ok);
    }
  });

  it('child environment drops static credentials and profile overrides', () => {
    const env = buildChildEnv({
      PATH: '/bin',
      AWS_ACCESS_KEY_ID: 'x',
      AWS_SECRET_ACCESS_KEY: 'y',
      AWS_SESSION_TOKEN: 'z',
      AWS_PROFILE: 'p',
      aws_profile: 'lower',
    });
    assert.equal(env.PATH, '/bin');
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'aws_profile']) {
      assert.equal(env[k], undefined, k);
    }
    assert.equal(env.AWS_PAGER, '');
  });
});

interface Call {
  file: string;
  args: readonly string[];
  stdin: string[];
}

/** Fake runner: records calls and answers from a script keyed by the first argument. */
function fakeRunner(script: (call: Call, emit: (s: string) => void) => Promise<Partial<RunResult>> | Partial<RunResult>) {
  const calls: Call[] = [];
  const runner: ProcessRunner = (file, args, opts) => {
    const call: Call = { file, args, stdin: [] };
    calls.push(call);
    let killed = false;
    const result = (async () => {
      const r = await script(call, (s) => opts.onStdout?.(s));
      return { code: 0, stdout: '', stderr: '', timedOut: false, killed, ...r };
    })();
    return {
      result,
      writeStdin: (t) => call.stdin.push(t),
      kill: () => {
        killed = true;
      },
    };
  };
  return { runner, calls };
}

describe('AwsCli with an injected runner', () => {
  it('reports a missing CLI', async () => {
    const { runner } = fakeRunner(() => ({ code: null, spawnError: 'ENOENT' }));
    const cli = new AwsCli(runner, ['aws'], {});
    assert.deepEqual(await cli.detect(), { installed: false, minVersion: '2.32.0' });
  });

  it('reports a CLI that is too old and refuses to log in with it', async () => {
    const { runner } = fakeRunner(() => ({ stdout: 'aws-cli/2.15.0 Python/3.11.6 Linux/6 exe/x86_64\n' }));
    const cli = new AwsCli(runner, ['aws'], {});
    const st = await cli.detect();
    assert.equal(st.installed && st.supported, false);
    await assert.rejects(cli.login({ profile: 'dev', region: 'us-east-1' }), /too old/);
  });

  it('prefers the first candidate that meets the minimum version', async () => {
    const { runner } = fakeRunner((call) => ({
      stdout: call.file === '/old/aws' ? 'aws-cli/2.10.0 x' : 'aws-cli/2.33.4 x',
    }));
    const cli = new AwsCli(runner, ['/old/aws', '/new/aws'], {}, () => true);
    const st = await cli.detect();
    assert.ok(st.installed && st.supported);
    assert.equal(st.path, '/new/aws');
  });

  it('runs aws login with an argument array and forwards the remote code to stdin', async () => {
    let finish: () => void = () => undefined;
    const { runner, calls } = fakeRunner(async (call, emit) => {
      if (call.args[0] === '--version') {
        return { stdout: 'aws-cli/2.32.3 Python/3.13 Darwin/24 exe/arm64' };
      }
      emit('Browser will not be automatically opened.\nPlease visit the following URL:\n\nhttps://us-east-1.signin.aws.amazon.com/v1/authorize?x=1&y=2\n');
      await new Promise<void>((r) => {
        finish = r;
      });
      return { code: 0 };
    });
    const cli = new AwsCli(runner, ['aws'], {});
    const urls: string[] = [];
    const handle = await cli.login({ profile: 'dev', region: 'eu-west-1', remote: true, onUrl: (u) => urls.push(u) });
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(urls, ['https://us-east-1.signin.aws.amazon.com/v1/authorize?x=1&y=2']);
    const loginCall = calls.find((c) => c.args[0] === 'login');
    assert.ok(loginCall);
    assert.equal(loginCall.file, 'aws');
    assert.deepEqual(loginCall.args, ['login', '--profile', 'dev', '--region', 'eu-west-1', '--remote']);
    assert.throws(() => { handle.submitCode('not a code; rm -rf /'); }, /authorization code/);
    handle.submitCode('  c3RhdGU9YWJjJmNvZGU9MTIz  ');
    assert.deepEqual(loginCall.stdin, ['c3RhdGU9YWJjJmNvZGU9MTIz\n']);
    finish();
    await handle.done;
  });

  it('adds the IAM policy hint when sign-in is denied', async () => {
    const { runner } = fakeRunner((call) =>
      call.args[0] === '--version'
        ? { stdout: 'aws-cli/2.32.0 x' }
        : { code: 255, stderr: 'An error occurred (AccessDeniedException): INSUFFICIENT_PERMISSIONS' },
    );
    const cli = new AwsCli(runner, ['aws'], {});
    const handle = await cli.login({ profile: 'dev', region: 'us-east-1' });
    await assert.rejects(handle.done, /SignInLocalDevelopmentAccess/);
  });

  it('parses sts get-caller-identity', async () => {
    const { runner, calls } = fakeRunner((call) =>
      call.args[0] === '--version'
        ? { stdout: 'aws-cli/2.32.0 x' }
        : { stdout: JSON.stringify({ UserId: 'AIDA', Account: '123456789012', Arn: 'arn:aws:iam::123456789012:user/alice' }) },
    );
    const cli = new AwsCli(runner, ['aws'], {});
    assert.deepEqual(await cli.getCallerIdentity('dev'), {
      account: '123456789012',
      arn: 'arn:aws:iam::123456789012:user/alice',
      userId: 'AIDA',
    });
    assert.deepEqual(calls.at(-1)?.args, buildVerifyArgs('dev'));
  });

  it('accepts only plausible authorization codes', () => {
    assert.equal(isPlausibleAuthCode('c3RhdGU9YWJjJmNvZGU9MTIz'), true);
    assert.equal(isPlausibleAuthCode('abc def'), false);
    assert.equal(isPlausibleAuthCode('$(whoami)xxxx'), false);
  });
});

describe('spawnRunner', () => {
  it('passes arguments verbatim without a shell', async () => {
    const tricky = 'a;echo INJECTED && echo $HOME | %PATH%';
    const r = await spawnRunner(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', tricky], {
      timeoutMs: 20_000,
    }).result;
    assert.equal(r.code, 0);
    assert.equal(r.stdout, tricky);
  });

  it('reports a missing executable instead of throwing', async () => {
    const r = await spawnRunner('definitely-not-a-real-binary-apm', ['--version'], {}).result;
    assert.ok(r.spawnError);
  });
});
