import { app, ipcMain, dialog, BrowserWindow, shell } from 'electron';
import * as fs from 'fs/promises';
import * as path from 'path';
import log from 'electron-log';
import * as awsFiles from '../awsFiles';
import { getUserDataRoot, getLogosDir } from '../bootstrap/appPaths';
import { getAccountService } from '../accounts/accountService';
import { isEncryptionAvailable, encryptionDebugInfo } from '../security/secretService';
import {
  canApplyOpenAtLoginToOs,
  getOpenAtLoginForUi,
  setOpenAtLogin,
} from '../settings/appPreferences';
import { getAssetsDir } from '../appIcon';
import type { SsoDeviceAuthorizationStarted } from '../aws/awsMainProcess';
import { formatAwsSdkError } from '../aws/awsErrors';
import { assertProfileName, assertRegion } from '../aws/awsCli';
import { createSenderGuard } from '../security/ipcSender';
import { isAppRendererUrl } from '../security/rendererLocation';
import { isAllowedExternalUrl } from '../security/externalUrls';
import { checkLogoPath, PickedImageRegistry } from '../security/logoPolicy';
import {
  getBoolSetting,
  setBoolSetting,
  SETTING_SECURITY_NOTICE_DONT_SHOW,
  SETTING_SIGN_OUT_ON_QUIT,
} from '../settings/kvSettings';

const guard = createSenderGuard(isAppRendererUrl, (channel, url) => {
  log.warn(`[ipc] blocked "${channel}" from untrusted sender ${url ?? '(no frame)'}`);
});

/** All handlers go through the sender guard; never call `ipcMain.handle` directly. */
function handle<A extends unknown[], R>(
  channel: string,
  fn: (event: Electron.IpcMainInvokeEvent, ...args: A) => R,
): void {
  ipcMain.handle(channel, guard(channel, fn) as (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => R);
}

const pickedImages = new PickedImageRegistry();

/**
 * Logo input from the renderer: `undefined` = leave unchanged, `''` = clear,
 * otherwise must pass the logo policy (picked via dialog or already in the logo store).
 */
async function resolveLogoInput(logoPath: unknown): Promise<string | undefined> {
  if (logoPath === undefined || logoPath === null) {
    return undefined;
  }
  if (logoPath === '') {
    return '';
  }
  const check = await checkLogoPath(logoPath, { logosDir: getLogosDir(), picked: pickedImages });
  if (!check.ok) {
    throw new Error(check.reason);
  }
  return check.path;
}

let mainWindowRef: BrowserWindow | null = null;
let trayUpdateCallback: (() => void) | null = null;
let handlersRegistered = false;

export function setTrayUpdateCallback(callback: () => void): void {
  trayUpdateCallback = callback;
}

export function notifyRendererStateChanged(): void {
  if (mainWindowRef && !mainWindowRef.isDestroyed()) {
    mainWindowRef.webContents.send('app:stateChanged');
  }
}

export function setupIpcHandlers(mainWindow: BrowserWindow | null): void {
  mainWindowRef = mainWindow;

  if (handlersRegistered) {
    return;
  }
  handlersRegistered = true;

  handle('dialog:selectImage', async () => {
    const parentWindow = mainWindow ?? BrowserWindow.getFocusedWindow();
    if (!parentWindow) {
      return { canceled: true };
    }
    const result = await dialog.showOpenDialog(parentWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }],
    });
    const picked = result.filePaths[0];
    if (result.canceled || picked === undefined) {
      return { canceled: true };
    }
    pickedImages.remember(picked);
    return { canceled: false, filePath: picked };
  });

  handle('app:openExternal', async (_event, url: unknown) => {
    if (typeof url !== 'string' || !isAllowedExternalUrl(url)) {
      log.warn('[app:openExternal] refused URL', url);
      return { success: false as const };
    }
    await shell.openExternal(url);
    return { success: true as const };
  });

  handle('app:getDataPaths', async () => {
    const awsPaths = awsFiles.getAwsPaths();
    return {
      appDataDir: getUserDataRoot(),
      logosDir: getLogosDir(),
      awsCredentials: awsPaths.credentials,
      awsConfig: awsPaths.config,
    };
  });

  handle('app:openDataFolder', async () => {
    await shell.openPath(getUserDataRoot());
  });

  handle('app:openLogFolder', async () => {
    const logPath = path.join(app.getPath('userData'), 'logs');
    await shell.openPath(logPath);
  });

  handle('app:getAppVersion', async () => ({ version: app.getVersion() }));

  handle('app:getAppIconDataUrl', async () => {
    const dir = getAssetsDir();
    const names: { file: string; mime: string }[] = [
      { file: 'icon.png', mime: 'image/png' },
      { file: 'icon.ico', mime: 'image/x-icon' },
      { file: 'icon.svg', mime: 'image/svg+xml' },
    ];
    for (const { file, mime } of names) {
      const full = path.join(dir, file);
      try {
        await fs.access(full);
        const buf = await fs.readFile(full);
        return `data:${mime};base64,${buf.toString('base64')}`;
      } catch {
        /* try next */
      }
    }
    return null;
  });

  handle('app:getLogoDataUrl', async (_event, logoPath: unknown) => {
    try {
      const check = await checkLogoPath(logoPath, { logosDir: getLogosDir(), picked: pickedImages });
      if (!check.ok) {
        return null;
      }
      const buf = await fs.readFile(check.path);
      return `data:${check.mime};base64,${buf.toString('base64')}`;
    } catch {
      return null;
    }
  });

  handle('app:getEncryptionStatus', async () => {
    return {
      available: isEncryptionAvailable(),
      debug: encryptionDebugInfo(),
    };
  });

  handle('app:getLaunchAtLogin', async () => {
    return {
      openAtLogin: getOpenAtLoginForUi(),
      osControlsApply: canApplyOpenAtLoginToOs(),
    };
  });

  handle('app:setLaunchAtLogin', async (_event, enabled: boolean) => {
    setOpenAtLogin(!!enabled);
    return { success: true as const };
  });

  handle('accounts:list', async () => {
    try {
      const data = await getAccountService().listSummaries();
      return { success: true, data };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('accounts:getActive', async () => {
    try {
      const id = getAccountService().getActiveAccountId();
      return { success: true, data: id };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('accounts:getForEdit', async (_event, accountId: string) => {
    try {
      const { summary } = getAccountService().getPublicEditFields(accountId);
      return { success: true, data: { summary } };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('profiles:listFromAws', async () => {
    try {
      const profiles = await awsFiles.listProfiles();
      return { success: true, data: profiles };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  // There is deliberately no create/update handler for access-key accounts: the app no longer
  // accepts long-lived keys. Profiles get credentials only via AWS sign-in or IAM Identity Center.

  handle('aws:cliStatus', async (_event, force: unknown) => {
    try {
      return { success: true, data: await getAccountService().getAwsCliStatus(force === true) };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle(
    'accounts:createLogin',
    async (
      _event,
      accountData: {
        profileName: string;
        displayName?: string;
        region: string;
        output: string;
        logoPath?: string;
      },
    ) => {
      try {
        assertProfileName(accountData.profileName);
        assertRegion(accountData.region);
        const logoPath = await resolveLogoInput(accountData.logoPath);
        const id = await getAccountService().createLoginAccount({
          profileName: accountData.profileName,
          region: accountData.region,
          output: accountData.output || 'json',
          ...(typeof accountData.displayName === 'string' ? { displayName: accountData.displayName } : {}),
          ...(logoPath !== undefined ? { logoPath } : {}),
        });
        trayUpdateCallback?.();
        notifyRendererStateChanged();
        return { success: true, data: { id } };
      } catch (error: unknown) {
        return { success: false, error: (error as Error).message };
      }
    },
  );

  handle(
    'accounts:updateLogin',
    async (
      _event,
      payload: { id: string; displayName?: string; region: string; output: string; logoPath?: string },
    ) => {
      try {
        assertRegion(payload.region);
        const logoPath = await resolveLogoInput(payload.logoPath);
        await getAccountService().updateLoginAccount(payload.id, {
          region: payload.region,
          output: payload.output || 'json',
          ...(typeof payload.displayName === 'string' ? { displayName: payload.displayName } : {}),
          ...(logoPath !== undefined ? { logoPath } : {}),
        });
        trayUpdateCallback?.();
        notifyRendererStateChanged();
        return { success: true };
      } catch (error: unknown) {
        return { success: false, error: (error as Error).message };
      }
    },
  );

  handle('accounts:awsLogin', async (event, accountId: string, opts: unknown) => {
    const remote = typeof opts === 'object' && opts !== null && (opts as { remote?: unknown }).remote === true;
    try {
      const result = await getAccountService().awsSignIn(accountId, {
        remote,
        onUrl: (url) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send('accounts:awsLoginUrl', {
              accountId,
              url,
              openable: isAllowedExternalUrl(url),
            });
          }
        },
      });
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return { success: true, ...(result.identity ? { identity: result.identity } : {}) };
    } catch (error: unknown) {
      log.error('[accounts:awsLogin]', (error as Error).message);
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return { success: false, error: (error as Error).message || 'Sign-in failed' };
    }
  });

  handle('accounts:awsLoginSubmitCode', async (_event, accountId: string, code: unknown) => {
    try {
      if (typeof code !== 'string') {
        throw new Error('Missing code');
      }
      getAccountService().submitAwsLoginCode(accountId, code);
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('accounts:awsLoginCancel', async (_event, accountId: string) => {
    await getAccountService().cancelAwsSignIn(accountId);
    return { success: true };
  });

  handle(
    'accounts:createSso',
    async (
      _event,
      accountData: {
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
      },
    ) => {
      try {
        getAccountService().assertEncryption();
        assertProfileName(accountData.profileName);
        if (!accountData.ssoStartUrl || !accountData.ssoAccountId || !accountData.ssoRoleName) {
          throw new Error('SSO Start URL, Account ID, and Role Name are required');
        }
        const logoPath = await resolveLogoInput(accountData.logoPath);
        const id = await getAccountService().createSsoAccount({
          profileName: accountData.profileName,
          ssoStartUrl: accountData.ssoStartUrl,
          ssoAccountId: accountData.ssoAccountId,
          ssoRoleName: accountData.ssoRoleName,
          ssoRegion: accountData.ssoRegion || accountData.region || 'us-east-1',
          region: accountData.region || 'us-east-1',
          output: accountData.output || 'json',
          ...(accountData.displayName !== undefined
            ? { displayName: accountData.displayName }
            : {}),
          ...(accountData.ssoSessionName !== undefined
            ? { ssoSessionName: accountData.ssoSessionName }
            : {}),
          ...(logoPath !== undefined ? { logoPath } : {}),
        });
        trayUpdateCallback?.();
        notifyRendererStateChanged();
        return { success: true, data: { id } };
      } catch (error: unknown) {
        return { success: false, error: (error as Error).message };
      }
    },
  );

  handle(
    'accounts:updateSso',
    async (
      _event,
      payload: {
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
      },
    ) => {
      try {
        getAccountService().assertEncryption();
        if (!payload.ssoStartUrl || !payload.ssoAccountId || !payload.ssoRoleName) {
          throw new Error('SSO Start URL, Account ID, and Role Name are required');
        }
        const logoPath = await resolveLogoInput(payload.logoPath);
        await getAccountService().updateSsoAccount(payload.id, {
          ssoStartUrl: payload.ssoStartUrl,
          ssoAccountId: payload.ssoAccountId,
          ssoRoleName: payload.ssoRoleName,
          ssoRegion: payload.ssoRegion || payload.region || 'us-east-1',
          region: payload.region || 'us-east-1',
          output: payload.output || 'json',
          ...(payload.displayName !== undefined ? { displayName: payload.displayName } : {}),
          ...(payload.ssoSessionName !== undefined
            ? { ssoSessionName: payload.ssoSessionName }
            : {}),
          ...(logoPath !== undefined ? { logoPath } : {}),
        });
        trayUpdateCallback?.();
        notifyRendererStateChanged();
        return { success: true };
      } catch (error: unknown) {
        return { success: false, error: (error as Error).message };
      }
    },
  );

  handle('accounts:delete', async (_event, accountId: string) => {
    try {
      await getAccountService().deleteAccount(accountId);
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('accounts:switch', async (_event, accountId: string) => {
    try {
      const result = await getAccountService().switchAccount(accountId);
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      if (result.error) {
        return {
          success: false,
          error: result.error,
          ...(result.requiresSsoLogin ? { requiresSsoLogin: true as const } : {}),
          ...(result.requiresAwsLogin ? { requiresAwsLogin: true as const } : {}),
        };
      }
      return {
        success: true,
        verified: result.verified,
        identity: result.identity,
      };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('accounts:verify', async (_event, accountId: string) => {
    try {
      const identity = await getAccountService().verifyAccountIdentity(accountId);
      return { success: true, identity };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message || 'Failed to verify credentials' };
    }
  });

  // ---------------------------------------------------------------------------------------------
  // Sign-out
  // ---------------------------------------------------------------------------------------------

  handle('accounts:signOut', async (_event, accountId: string) => {
    try {
      await getAccountService().signOut(accountId);
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return { success: true };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('accounts:signOutAll', async () => {
    try {
      const { errors } = await getAccountService().signOutAll();
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return errors.length === 0 ? { success: true } : { success: false, error: errors.join('\n') };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('settings:getSignOutOnQuit', async () => ({
    success: true,
    data: getBoolSetting(SETTING_SIGN_OUT_ON_QUIT, false),
  }));

  handle('settings:setSignOutOnQuit', async (_event, enabled: unknown) => {
    setBoolSetting(SETTING_SIGN_OUT_ON_QUIT, enabled === true);
    return { success: true };
  });

  // ---------------------------------------------------------------------------------------------
  // First-run security notice and legacy access-key migration
  // ---------------------------------------------------------------------------------------------

  handle('security:getNoticeState', async () => {
    try {
      return {
        success: true,
        data: {
          dontShowAgain: getBoolSetting(SETTING_SECURITY_NOTICE_DONT_SHOW),
          legacyAccounts: await getAccountService().listLegacyKeyAccounts(),
        },
      };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('security:setDontShowAgain', async (_event, dontShow: unknown) => {
    setBoolSetting(SETTING_SECURITY_NOTICE_DONT_SHOW, dontShow === true);
    return { success: true };
  });

  handle('security:removeLegacyKeys', async (_event, accountId: string) => {
    try {
      const result = await getAccountService().removeLegacyKeys(accountId);
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return { success: true, data: result };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('security:convertLegacy', async (_event, accountId: string, region: unknown) => {
    try {
      assertRegion(region);
      const result = await getAccountService().convertLegacyToLogin(accountId, region);
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return { success: true, data: result };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  });

  handle('accounts:ssoLogin', async (event, accountId: string) => {
    try {
      getAccountService().assertEncryption();
      const { accessExpiryUnchanged } = await getAccountService().ssoLogin(accountId, {
        onDeviceAuthorizationStarted: (info: SsoDeviceAuthorizationStarted) => {
          event.sender.send('accounts:ssoDeviceAuthorization', {
            accountId,
            userCode: info.userCode,
            ...(info.verificationUri !== undefined ? { verificationUri: info.verificationUri } : {}),
            ...(info.verificationUriComplete !== undefined
              ? { verificationUriComplete: info.verificationUriComplete }
              : {}),
            ...(info.expiresIn !== undefined ? { expiresIn: info.expiresIn } : {}),
          });
        },
      });
      trayUpdateCallback?.();
      notifyRendererStateChanged();
      return { success: true, accessExpiryUnchanged };
    } catch (error: unknown) {
      log.error('[accounts:ssoLogin]', error);
      return { success: false, error: formatAwsSdkError(error) || 'SSO login failed' };
    }
  });
}
