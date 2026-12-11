/**
 * Typed bridge to the Rust backend (src-tauri/src/commands.rs). Same shape as the old Electron
 * preload API so components did not have to change; every call is a Tauri `invoke` and every
 * main -> renderer push is a Tauri event.
 *
 * There is intentionally no way to submit AWS access keys: profiles get credentials only through
 * AWS sign-in (`aws login`) or IAM Identity Center.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AwsLoginUrlEvent, SsoDeviceAuthorizationEvent } from "../types";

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

interface CallerIdentityPayload {
  account: string;
  arn: string;
  userId?: string;
}

interface LoginAccountInput {
  profileName: string;
  displayName?: string;
  region: string;
  output: string;
  logoPath?: string;
}

interface SsoAccountInput {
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
}

/**
 * Subscribes to a backend event. `listen` is async; the returned function unsubscribes even if
 * it is called before the subscription has been set up.
 */
function subscribe(event: string, callback: (payload: never) => void): () => void {
  let unlisten: UnlistenFn | null = null;
  let cancelled = false;
  void listen<never>(event, (e) => {
    callback(e.payload);
  }).then((fn) => {
    if (cancelled) {
      fn();
    } else {
      unlisten = fn;
    }
  });
  return () => {
    cancelled = true;
    unlisten?.();
  };
}

export const api = {
  accounts: {
    list: () => invoke<Result<{ data: unknown[] }>>("accounts_list"),
    getActive: () => invoke<Result<{ data: string | null }>>("accounts_get_active"),
    getForEdit: (accountId: string) =>
      invoke<Result<{ data: { summary: unknown } }>>("accounts_get_for_edit", { accountId }),
    createLogin: (data: LoginAccountInput) =>
      invoke<Result<{ data: { id: string } }>>("accounts_create_login", { data }),
    updateLogin: (data: Omit<LoginAccountInput, "profileName"> & { id: string }) =>
      invoke<Result>("accounts_update_login", { data }),
    createSso: (data: SsoAccountInput) =>
      invoke<Result<{ data: { id: string } }>>("accounts_create_sso", { data }),
    updateSso: (data: Omit<SsoAccountInput, "profileName"> & { id: string }) =>
      invoke<Result>("accounts_update_sso", { data }),
    delete: (accountId: string) => invoke<Result>("accounts_delete", { accountId }),
    switch: (accountId: string) =>
      invoke<
        Result<{
          requiresSsoLogin: boolean;
          requiresAwsLogin: boolean;
          verified: boolean;
          identity: CallerIdentityPayload;
        }>
      >("accounts_switch", { accountId }),
    verify: (accountId: string) =>
      invoke<Result<{ identity: CallerIdentityPayload }>>("accounts_verify", { accountId }),
    ssoLogin: (accountId: string) =>
      invoke<Result<{ accessExpiryUnchanged: boolean }>>("accounts_sso_login", { accountId }),
    onSsoDeviceAuthorization: (callback: (payload: SsoDeviceAuthorizationEvent) => void) =>
      subscribe("accounts:ssoDeviceAuthorization", callback),
    /** Runs `aws login` for an AWS sign-in account (remote = paste-code flow). */
    awsLogin: (accountId: string, opts: { remote: boolean }) =>
      invoke<Result<{ identity: CallerIdentityPayload }>>("accounts_aws_login", {
        accountId,
        remote: opts.remote,
      }),
    awsLoginSubmitCode: (accountId: string, code: string) =>
      invoke<Result>("accounts_aws_login_submit_code", { accountId, code }),
    awsLoginCancel: (accountId: string) =>
      invoke<Result>("accounts_aws_login_cancel", { accountId }),
    onAwsLoginUrl: (callback: (payload: AwsLoginUrlEvent) => void) =>
      subscribe("accounts:awsLoginUrl", callback),
    /** AWS sign-in: `aws logout`; SSO: delete stored tokens and the SSO cache file. */
    signOut: (accountId: string) => invoke<Result>("accounts_sign_out", { accountId }),
    /** `aws logout --all` plus every IAM Identity Center profile. */
    signOutAll: () => invoke<Result>("accounts_sign_out_all"),
  },
  settings: {
    getSignOutOnQuit: () => invoke<Result<{ data: boolean }>>("settings_get_sign_out_on_quit"),
    setSignOutOnQuit: (enabled: boolean) =>
      invoke<Result>("settings_set_sign_out_on_quit", { enabled }),
  },
  aws: {
    cliStatus: (force = false) =>
      invoke<Result<{ data: AwsCliStatusPayload }>>("aws_cli_status", { force }),
  },
  /** First-run security notice and legacy access-key migration. */
  security: {
    getNoticeState: () =>
      invoke<Result<{ data: { dontShowAgain: boolean; legacyAccounts: LegacyKeyAccountPayload[] } }>>(
        "security_get_notice_state",
      ),
    /** Persist the "Don't show this again" checkbox (the only stored notice state). */
    setDontShowAgain: (dontShow: boolean) =>
      invoke<Result>("security_set_dont_show_again", { dontShow }),
    removeLegacyKeys: (accountId: string) =>
      invoke<Result<{ data: { filesChanged: string[] } }>>("security_remove_legacy_keys", {
        accountId,
      }),
    convertLegacy: (accountId: string, region: string) =>
      invoke<Result<{ data: { filesChanged: string[] } }>>("security_convert_legacy", {
        accountId,
        region,
      }),
  },
  dialog: {
    /** Native picker; the backend remembers the picked path so it may be used as a logo. */
    selectImageFile: () =>
      invoke<{ canceled: boolean; filePath?: string }>("dialog_select_image"),
  },
  app: {
    getDataPaths: () =>
      invoke<{ appDataDir: string; logosDir: string; awsCredentials: string; awsConfig: string }>(
        "app_get_data_paths",
      ),
    openDataFolder: () => invoke<undefined>("app_open_data_folder"),
    openLogFolder: () => invoke<undefined>("app_open_log_folder"),
    getLogoDataUrl: (logoPath: string) =>
      invoke<string | null>("app_get_logo_data_url", { logoPath }),
    getEncryptionStatus: () =>
      invoke<{ available: boolean; debug: string }>("app_get_encryption_status"),
    onStateChanged: (callback: () => void) =>
      subscribe("app:stateChanged", () => {
        callback();
      }),
    /** `promptPending`: the first-run "start at login?" question has not been answered yet. */
    getLaunchAtLogin: () =>
      invoke<{ openAtLogin: boolean; osControlsApply: boolean; promptPending: boolean }>(
        "app_get_launch_at_login",
      ),
    /** Also answers the first-run question. */
    setLaunchAtLogin: (enabled: boolean) => invoke<Result>("app_set_launch_at_login", { enabled }),
    /**
     * `store`: Microsoft Store build (the Store updates it). `storeRecommendation`: show the
     * switch-to-the-Store recommendation (Windows build from GitHub, product id configured).
     */
    getAppVersion: () =>
      invoke<{ version: string; store: boolean; storeRecommendation: boolean }>(
        "app_get_app_version",
      ),
    storeRecommendation: (action: "openStore" | "openInstalledApps" | "dontShowAgain") =>
      invoke<Result>("app_store_recommendation", { action }),
    getAppIconDataUrl: () => invoke<string | null>("app_get_app_icon_data_url"),
    /** A signed update was found; `installUpdate` downloads it, installs it and restarts. */
    onUpdateAvailable: (callback: (payload: { version: string }) => void) =>
      subscribe("app:updateAvailable", callback),
    installUpdate: () => invoke<Result>("app_install_update"),
    /** Opens an allowlisted https URL (AWS docs/console, project site) in the OS browser. */
    openExternal: (url: string) => invoke<{ success: boolean }>("app_open_external", { url }),
  },
};
