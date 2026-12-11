/**
 * IPC sender validation. Every `ipcMain.handle` handler is wrapped so that only frames that
 * loaded the app's own renderer (the bundled `index.html` or, in development, the electron-vite
 * dev server origin) can invoke main-process APIs.
 *
 * Pure module (no `electron` import) so it can be unit-tested with plain Node.
 */
import * as path from 'path';
import { fileURLToPath } from 'url';

export interface TrustedRendererConfig {
  /** Absolute path of the packaged renderer entry (`out/renderer/index.html`). */
  rendererIndexPath: string;
  /** `ELECTRON_RENDERER_URL` in development; undefined in production. */
  devServerUrl?: string | undefined;
  /** Defaults to `process.platform`; Windows paths compare case-insensitively. */
  platform?: NodeJS.Platform;
}

function normalizeFsPath(p: string, platform: NodeJS.Platform): string {
  const n = path.resolve(p);
  return platform === 'win32' ? n.toLowerCase() : n;
}

/** True when `url` is the app's own renderer document. */
export function isTrustedRendererUrl(url: string | undefined | null, cfg: TrustedRendererConfig): boolean {
  if (!url) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const platform = cfg.platform ?? process.platform;

  if (cfg.devServerUrl) {
    try {
      const dev = new URL(cfg.devServerUrl);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.origin === dev.origin) {
        return true;
      }
    } catch {
      /* fall through to file check */
    }
  }

  if (parsed.protocol !== 'file:') {
    return false;
  }
  let filePath: string;
  try {
    // Ignore query/hash: only the document path matters.
    filePath = fileURLToPath(`file://${parsed.host}${parsed.pathname}`, {
      windows: platform === 'win32',
    });
  } catch {
    return false;
  }
  return normalizeFsPath(filePath, platform) === normalizeFsPath(cfg.rendererIndexPath, platform);
}

/** Minimal shape of `IpcMainInvokeEvent` the guard needs. */
export interface IpcEventLike {
  senderFrame?: { url: string } | null;
}

export class UntrustedIpcSenderError extends Error {
  constructor(channel: string) {
    super(`Blocked IPC call on "${channel}" from an untrusted sender`);
    this.name = 'UntrustedIpcSenderError';
  }
}

/**
 * Returns a wrapper that rejects calls whose `event.senderFrame.url` is not the app renderer.
 * The handler is never invoked for untrusted senders.
 */
export function createSenderGuard(
  isTrusted: (url: string | undefined) => boolean,
  onBlocked?: (channel: string, url: string | undefined) => void,
) {
  return function guard<E extends IpcEventLike, A extends unknown[], R>(
    channel: string,
    handler: (event: E, ...args: A) => R,
  ): (event: E, ...args: A) => R {
    return (event: E, ...args: A): R => {
      const url = event.senderFrame?.url;
      if (!isTrusted(url)) {
        onBlocked?.(channel, url);
        throw new UntrustedIpcSenderError(channel);
      }
      return handler(event, ...args);
    };
  };
}
