import type { ElectronAPI } from "../preload/index";

declare global {
  interface Window {
    /** Exposed by the preload script via contextBridge (see src/preload/index.ts). */
    electron: ElectronAPI;
  }
}

export {};
