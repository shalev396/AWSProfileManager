import * as path from 'path';
import { isTrustedRendererUrl, type TrustedRendererConfig } from './ipcSender';

/** Where the renderer lives. `__dirname` is `out/main` (main is bundled into one file). */
export function getTrustedRendererConfig(): TrustedRendererConfig {
  return {
    rendererIndexPath: path.join(__dirname, '../renderer/index.html'),
    devServerUrl: process.env.ELECTRON_RENDERER_URL,
  };
}

export function isAppRendererUrl(url: string | undefined | null): boolean {
  return isTrustedRendererUrl(url, getTrustedRendererConfig());
}
