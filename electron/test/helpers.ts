import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Points os.homedir() at a fresh temp dir (USERPROFILE on Windows, HOME elsewhere) so the
 * awsFiles module reads/writes `<tmp>/.aws/*` instead of the real AWS files.
 */
export function useTempHome(): { home: string; aws: string; restore: () => void } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'apm-test-'));
  const aws = path.join(home, '.aws');
  fs.mkdirSync(aws, { recursive: true });
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    AWS_LOGIN_CACHE_DIRECTORY: process.env.AWS_LOGIN_CACHE_DIRECTORY,
    AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE,
    AWS_SHARED_CREDENTIALS_FILE: process.env.AWS_SHARED_CREDENTIALS_FILE,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.AWS_LOGIN_CACHE_DIRECTORY;
  delete process.env.AWS_CONFIG_FILE;
  delete process.env.AWS_SHARED_CREDENTIALS_FILE;
  return {
    home,
    aws,
    restore: () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
      fs.rmSync(home, { recursive: true, force: true });
    },
  };
}

export function readText(p: string): string {
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

/** Every file under `dir` (recursive) concatenated, to search for leaked key material. */
export function allFilesText(dir: string): string {
  let out = '';
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out += e.isDirectory() ? allFilesText(p) : `${fs.readFileSync(p, 'utf8')}\n`;
  }
  return out;
}
