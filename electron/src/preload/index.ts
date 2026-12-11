import { contextBridge, ipcRenderer } from "electron";
import type {
  AwsLoginUrlEvent,
  SsoDeviceAuthorizationEvent,
} from "../renderer/types";

type Result<T = object> = { success: boolean; error?: string } & Partial<T>;

export type AwsCliStatusPayload =
  | { installed: false; minVersion: string }
  | {
      installed: true;
      version: string;
      path: string;
      supported: boolean;
      minVersion: string;
    };

export interface LegacyKeyAccountPayload {
  id: string;
  name: string;
  profileName: string;
  region: string;
  accessKeyIdMasked: string | null;
  keysOnDisk: boolean;
  isActive: boolean;
}

export interface CallerIdentityPayload {
  account: string;
  arn: string;
  userId?: string;
}

/**
 * Renderer-facing API. There is intentionally no way to submit AWS access keys: profiles get
 * credentials only through AWS sign-in (`aws login`) or IAM Identity Center.
 */
export interface ElectronAPI {
  accounts: {
    list: () => Promise<{ success: boolean; data?: unknown[]; error?: string }>;
    getActive: () => Promise<{
      success: boolean;
      data?: string | null;
      error?: string;
    }>;
    getForEdit: (accountId: string) => Promise<{
      success: boolean;
      data?: { summary: unknown };
      error?: string;
    }>;
    createLogin: (data: {
      profileName: string;
      displayName?: string;
      region: string;
      output: string;
      logoPath?: string;
    }) => Promise<{ success: boolean; data?: { id: string }; error?: string }>;
    updateLogin: (data: {
      id: string;
      displayName?: string;
      region: string;
      output: string;
      logoPath?: string;
    }) => Promise<{ success: boolean; error?: string }>;
    createSso: (data: {
      profileName: string;
      displayName?: string;
      ssoStartUrl: string;
      ssoAccountId: string;
      ssoRoleName: string;
      ssoRegion?: string;
      ssoSessionName?: string;
      region: string;
      output: string;
      logoPath?: string;
    }) => Promise<{ success: boolean; data?: { id: string }; error?: string }>;
    updateSso: (data: {
      id: string;
      displayName?: string;
      ssoStartUrl: string;
      ssoAccountId: string;
      ssoRoleName: string;
      ssoRegion?: string;
      ssoSessionName?: string;
      region: string;
      output: string;
      logoPath?: string;
    }) => Promise<{ success: boolean; error?: string }>;
    delete: (
      accountId: string,
    ) => Promise<{ success: boolean; error?: string }>;
    switch: (accountId: string) => Promise<{
      success: boolean;
      error?: string;
      requiresSsoLogin?: boolean;
      requiresAwsLogin?: boolean;
      verified?: boolean;
      identity?: CallerIdentityPayload;
    }>;
    verify: (accountId: string) => Promise<{
      success: boolean;
      error?: string;
      identity?: CallerIdentityPayload;
    }>;
    ssoLogin: (accountId: string) => Promise<{
      success: boolean;
      error?: string;
      accessExpiryUnchanged?: boolean;
    }>;
    onSsoDeviceAuthorization: (
      callback: (payload: SsoDeviceAuthorizationEvent) => void,
    ) => () => void;
    /** Runs `aws login` for an AWS sign-in account (remote = paste-code flow). */
    awsLogin: (
      accountId: string,
      opts: { remote: boolean },
    ) => Promise<Result<{ identity: CallerIdentityPayload }>>;
    awsLoginSubmitCode: (accountId: string, code: string) => Promise<Result>;
    awsLoginCancel: (accountId: string) => Promise<Result>;
    onAwsLoginUrl: (callback: (payload: AwsLoginUrlEvent) => void) => () => void;
    /** AWS sign-in: `aws logout`; SSO: delete stored tokens and the SSO cache file. */
    signOut: (accountId: string) => Promise<Result>;
    /** `aws logout --all` plus every IAM Identity Center profile. */
    signOutAll: () => Promise<Result>;
  };
  settings: {
    getSignOutOnQuit: () => Promise<{ success: boolean; data?: boolean }>;
    setSignOutOnQuit: (enabled: boolean) => Promise<Result>;
  };
  aws: {
    cliStatus: (force?: boolean) => Promise<{
      success: boolean;
      data?: AwsCliStatusPayload;
      error?: string;
    }>;
  };
  /** First-run security notice and legacy access-key migration. */
  security: {
    getNoticeState: () => Promise<{
      success: boolean;
      data?: { dontShowAgain: boolean; legacyAccounts: LegacyKeyAccountPayload[] };
      error?: string;
    }>;
    /** Persist the "Don't show this again" checkbox (the only stored notice state). */
    setDontShowAgain: (dontShow: boolean) => Promise<Result>;
    removeLegacyKeys: (
      accountId: string,
    ) => Promise<{ success: boolean; data?: { filesChanged: string[] }; error?: string }>;
    convertLegacy: (
      accountId: string,
      region: string,
    ) => Promise<{ success: boolean; data?: { filesChanged: string[] }; error?: string }>;
  };
  profiles: {
    listFromAws: () => Promise<{
      success: boolean;
      data?: string[];
      error?: string;
    }>;
  };
  dialog: {
    selectImageFile: () => Promise<{ canceled: boolean; filePath?: string }>;
  };
  app: {
    getDataPaths: () => Promise<{
      appDataDir: string;
      logosDir: string;
      awsCredentials: string;
      awsConfig: string;
    }>;
    openDataFolder: () => Promise<void>;
    openLogFolder: () => Promise<void>;
    getLogoDataUrl: (logoPath: string) => Promise<string | null>;
    getEncryptionStatus: () => Promise<{ available: boolean; debug: string }>;
    onStateChanged: (callback: () => void) => () => void;
    getLaunchAtLogin: () => Promise<{
      openAtLogin: boolean;
      osControlsApply: boolean;
    }>;
    setLaunchAtLogin: (enabled: boolean) => Promise<{ success: true }>;
    getAppVersion: () => Promise<{ version: string }>;
    getAppIconDataUrl: () => Promise<string | null>;
    /** Opens an allowlisted https URL (AWS docs/console, project site) in the OS browser. */
    openExternal: (url: string) => Promise<{ success: boolean }>;
  };
}

/** Payloads come from our own main process; the callback's parameter type documents the shape. */
function subscribe(channel: string, callback: (payload: never) => void): () => void {
  const handler = (_event: unknown, payload: unknown) => {
    callback(payload as never);
  };
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api: ElectronAPI = {
  accounts: {
    list: () => ipcRenderer.invoke("accounts:list"),
    getActive: () => ipcRenderer.invoke("accounts:getActive"),
    getForEdit: (accountId) =>
      ipcRenderer.invoke("accounts:getForEdit", accountId),
    createLogin: (data) => ipcRenderer.invoke("accounts:createLogin", data),
    updateLogin: (data) => ipcRenderer.invoke("accounts:updateLogin", data),
    createSso: (data) => ipcRenderer.invoke("accounts:createSso", data),
    updateSso: (data) => ipcRenderer.invoke("accounts:updateSso", data),
    delete: (accountId) => ipcRenderer.invoke("accounts:delete", accountId),
    switch: (accountId) => ipcRenderer.invoke("accounts:switch", accountId),
    verify: (accountId) => ipcRenderer.invoke("accounts:verify", accountId),
    ssoLogin: (accountId) => ipcRenderer.invoke("accounts:ssoLogin", accountId),
    onSsoDeviceAuthorization: (callback) =>
      subscribe("accounts:ssoDeviceAuthorization", callback),
    awsLogin: (accountId, opts) =>
      ipcRenderer.invoke("accounts:awsLogin", accountId, opts),
    awsLoginSubmitCode: (accountId, code) =>
      ipcRenderer.invoke("accounts:awsLoginSubmitCode", accountId, code),
    awsLoginCancel: (accountId) =>
      ipcRenderer.invoke("accounts:awsLoginCancel", accountId),
    onAwsLoginUrl: (callback) => subscribe("accounts:awsLoginUrl", callback),
    signOut: (accountId) => ipcRenderer.invoke("accounts:signOut", accountId),
    signOutAll: () => ipcRenderer.invoke("accounts:signOutAll"),
  },
  settings: {
    getSignOutOnQuit: () => ipcRenderer.invoke("settings:getSignOutOnQuit"),
    setSignOutOnQuit: (enabled) =>
      ipcRenderer.invoke("settings:setSignOutOnQuit", enabled),
  },
  aws: {
    cliStatus: (force) => ipcRenderer.invoke("aws:cliStatus", force === true),
  },
  security: {
    getNoticeState: () => ipcRenderer.invoke("security:getNoticeState"),
    setDontShowAgain: (dontShow) => ipcRenderer.invoke("security:setDontShowAgain", dontShow),
    removeLegacyKeys: (accountId) =>
      ipcRenderer.invoke("security:removeLegacyKeys", accountId),
    convertLegacy: (accountId, region) =>
      ipcRenderer.invoke("security:convertLegacy", accountId, region),
  },
  profiles: {
    listFromAws: () => ipcRenderer.invoke("profiles:listFromAws"),
  },
  dialog: {
    selectImageFile: () => ipcRenderer.invoke("dialog:selectImage"),
  },
  app: {
    getDataPaths: () => ipcRenderer.invoke("app:getDataPaths"),
    openDataFolder: () => ipcRenderer.invoke("app:openDataFolder"),
    openLogFolder: () => ipcRenderer.invoke("app:openLogFolder"),
    getLogoDataUrl: (logoPath) =>
      ipcRenderer.invoke("app:getLogoDataUrl", logoPath),
    getEncryptionStatus: () => ipcRenderer.invoke("app:getEncryptionStatus"),
    onStateChanged: (callback: () => void) => {
      const handler = () => {
        callback();
      };
      ipcRenderer.on("app:stateChanged", handler);
      return () => ipcRenderer.removeListener("app:stateChanged", handler);
    },
    getLaunchAtLogin: () => ipcRenderer.invoke("app:getLaunchAtLogin"),
    setLaunchAtLogin: (enabled: boolean) =>
      ipcRenderer.invoke("app:setLaunchAtLogin", enabled),
    getAppVersion: () => ipcRenderer.invoke("app:getAppVersion"),
    getAppIconDataUrl: () => ipcRenderer.invoke("app:getAppIconDataUrl"),
    openExternal: (url: string) => ipcRenderer.invoke("app:openExternal", url),
  },
};

contextBridge.exposeInMainWorld("electron", api);
