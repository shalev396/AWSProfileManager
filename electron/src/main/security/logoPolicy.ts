/**
 * Logo file access policy. The renderer must not be able to make the main process read or copy
 * arbitrary files, so a logo path is accepted only if it is
 *   - a file the user just picked through the native `dialog:selectImage` dialog, or
 *   - a file inside the app's own logo store,
 * and it has an image extension and a sane size.
 */
import * as fs from 'fs/promises';
import * as path from 'path';

export const LOGO_EXTENSIONS: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

export const MAX_LOGO_BYTES = 5 * 1024 * 1024;

function norm(p: string): string {
  const r = path.resolve(p);
  return process.platform === 'win32' ? r.toLowerCase() : r;
}

export function isInsideDir(filePath: string, dir: string): boolean {
  const rel = path.relative(norm(dir), norm(filePath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Paths returned by the native picker during this run (main-process memory only). */
export class PickedImageRegistry {
  private readonly picked = new Set<string>();

  remember(filePath: string): void {
    this.picked.add(norm(filePath));
  }

  has(filePath: string): boolean {
    return this.picked.has(norm(filePath));
  }
}

export type LogoCheck =
  | { ok: true; path: string; mime: string }
  | { ok: false; reason: string };

/**
 * Validates a renderer-supplied logo path. Resolves symlinks before the containment check so a
 * link inside the logo store cannot point elsewhere.
 */
export async function checkLogoPath(
  candidate: unknown,
  opts: { logosDir: string; picked: PickedImageRegistry },
): Promise<LogoCheck> {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    return { ok: false, reason: 'No logo path' };
  }
  const resolved = path.resolve(candidate);
  const mime = LOGO_EXTENSIONS[path.extname(resolved).toLowerCase()];
  if (!mime) {
    return { ok: false, reason: 'Unsupported image type' };
  }
  let real: string;
  try {
    real = await fs.realpath(resolved);
  } catch {
    return { ok: false, reason: 'Logo file not found' };
  }
  let realLogosDir = opts.logosDir;
  try {
    realLogosDir = await fs.realpath(opts.logosDir);
  } catch {
    /* logo store may not exist yet */
  }
  const allowed = opts.picked.has(resolved) || isInsideDir(real, realLogosDir);
  if (!allowed) {
    return { ok: false, reason: 'Logo must be chosen with the Browse button' };
  }
  const st = await fs.stat(real);
  if (!st.isFile()) {
    return { ok: false, reason: 'Logo is not a file' };
  }
  if (st.size > MAX_LOGO_BYTES) {
    return { ok: false, reason: 'Logo file is larger than 5 MB' };
  }
  return { ok: true, path: real, mime };
}
