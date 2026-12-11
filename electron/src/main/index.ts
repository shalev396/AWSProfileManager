import { app, BrowserWindow, dialog, session, shell } from 'electron';
import * as path from 'path';
import electronUpdater, { type AppUpdater } from 'electron-updater';
import log from 'electron-log';

function getAutoUpdater(): AppUpdater {
  const { autoUpdater } = electronUpdater;
  return autoUpdater;
}
import { ensureAwsDir } from './awsFiles';
import { loadAppNativeImage, resolveRasterIconPath } from './appIcon';
import { openDatabase } from './db/sqlite';
import { setupIpcHandlers, setTrayUpdateCallback, notifyRendererStateChanged } from './ipc/setupIpc';
import { TrayManager } from './trayManager';
import { getAccountService } from './accounts/accountService';
import type { AccountSummary } from './accounts/types';
import type { TrayAccount } from './trayManager';
import { offerOpenAtLoginOnFirstRun } from './launchAtLoginPrompt';
import { setApplicationMenu } from './applicationMenu';
import { isAppRendererUrl } from './security/rendererLocation';
import { isAllowedExternalUrl } from './security/externalUrls';
import {
  getBoolSetting,
  migrateSecurityNoticeSetting,
  SETTING_SIGN_OUT_ON_QUIT,
} from './settings/kvSettings';
import { getReauthStatus } from '../shared/reauth';

let mainWindow: BrowserWindow | null = null;
let trayManager: TrayManager | null = null;
let isQuitting = false;

const APP_NAME = 'AWS Profile Manager';

/** Windows taskbar grouping + correct shortcut icon when running unpackaged. */
const APP_USER_MODEL_ID = 'com.shalev.aws-profile-manager';

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_USER_MODEL_ID);
}

/** Development only: run against a throwaway data dir instead of the installed app's data. */
if (!app.isPackaged && process.env.APM_DEV_USER_DATA) {
  app.setPath('userData', process.env.APM_DEV_USER_DATA);
}

log.transports.file.level = 'info';

/**
 * Lock down every web contents: no in-app navigation away from the bundled renderer, no new
 * windows (allowlisted https links go to the OS browser instead), no <webview>.
 */
app.on('web-contents-created', (_event, contents) => {
  const blockNavigation = (event: Electron.Event, url: string) => {
    if (!isAppRendererUrl(url)) {
      event.preventDefault();
      log.warn('[security] blocked navigation to', url);
    }
  };
  contents.on('will-navigate', blockNavigation);
  contents.on('will-redirect', blockNavigation);
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url);
    } else {
      log.warn('[security] blocked window.open to', url);
    }
    return { action: 'deny' };
  });
});

/** Focus the one main window (tray “Manage”, shortcut, or second app launch). */
function showExistingMainWindow(): void {
  const win =
    mainWindow && !mainWindow.isDestroyed()
      ? mainWindow
      : BrowserWindow.getAllWindows()[0] ?? null;
  if (!win || win.isDestroyed()) {return;}
  if (win.isMinimized()) {win.restore();}
  win.show();
  win.focus();
}

function createWindow(iconImage: Electron.NativeImage | null): void {
  const rasterPath = resolveRasterIconPath();
  const winOpts: Electron.BrowserWindowConstructorOptions = {
    width: 960,
    height: 740,
    minWidth: 420,
    minHeight: 520,
    show: false,
    title: APP_NAME,
    backgroundColor: '#faf5ff',
    /** Standard OS caption; custom overlay was reverted (misaligned controls + menu on Windows). */
    /** Menu hidden until Alt — shortcuts still work. */
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
    },
  };
  if (iconImage && !iconImage.isEmpty()) {
    winOpts.icon = iconImage;
  } else if (rasterPath) {
    winOpts.icon = rasterPath;
  }
  mainWindow = new BrowserWindow(winOpts);

  const devRendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (devRendererUrl) {
    mainWindow.loadURL(devRendererUrl);
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
    mainWindow?.focus();
    void offerOpenAtLoginOnFirstRun(mainWindow);
  });

  mainWindow.on('page-title-updated', (e) => { e.preventDefault(); });
  mainWindow.setTitle(APP_NAME);

  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      mainWindow?.hide();
    }
  });
}

async function updateTray(): Promise<void> {
  if (!trayManager) {return;}

  const svc = getAccountService();
  const summaries = await svc.listSummaries();
  const activeAccountId = svc.getActiveAccountId();

  const now = Date.now();
  const reauthTextFor = (s: AccountSummary): string | undefined => {
    if (s.authType === 'iam' || (s.authType === 'login' && !s.signedIn)) {
      return s.authType === 'login' ? 'Signed out – open the app to sign in' : undefined;
    }
    const exp = s.authType === 'login' ? s.sessionExpiresAt : s.expiresAt;
    const st = getReauthStatus(exp, now, { estimated: s.sessionExpiryEstimated === true });
    if (st.state === 'unknown') {
      return undefined;
    }
    return st.state === 'expired'
      ? 'Signed out – open the app to sign in'
      : `${st.state === 'warn' ? '⚠ ' : ''}Re-authenticate in ${st.countdown}`;
  };
  const accountsForTray: TrayAccount[] = summaries.map((s: AccountSummary) => ({
    id: s.id,
    profileName: s.profileName,
    displayName: s.name,
    authType: s.authType,
    ...(s.signedIn !== undefined ? { signedIn: s.signedIn } : {}),
    ...(reauthTextFor(s) !== undefined ? { reauthText: reauthTextFor(s) } : {}),
    ...(s.logoPath !== undefined && s.logoPath !== null && s.logoPath !== ''
      ? { logoPath: s.logoPath }
      : {}),
  }));

  trayManager.updateMenu(
    accountsForTray,
    activeAccountId,
    async (accountId: string) => {
      try {
        const result = await svc.switchAccount(accountId);
        await updateTray();
        const acc = accountsForTray.find((a: TrayAccount) => a.id === accountId);
        const label = acc?.displayName || acc?.profileName || accountId;
        if (result.error) {
          const msg = result.requiresSsoLogin
            ? `${result.error} Open the app and use SSO Login.`
            : result.requiresAwsLogin
              ? `${result.error} Open the app to sign in.`
              : result.error;
          trayManager?.showNotification('Error', msg);
        } else {
          trayManager?.showNotification('AWS Profile Switched', `Active profile: ${label}`);
        }
        notifyRendererStateChanged();
      } catch (error: unknown) {
        trayManager?.showNotification('Error', (error as Error).message);
      }
    },
    () => {
      showExistingMainWindow();
    },
  );

  if (activeAccountId) {
    const account = summaries.find((a: AccountSummary) => a.id === activeAccountId);
    trayManager.updateIcon(account?.logoPath ?? null);
    trayManager.setTooltip(`AWS Active: ${account?.name || account?.profileName || ''}`);
  } else {
    trayManager.updateIcon(null);
    trayManager.setTooltip('AWS Profile Manager - No active profile');
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    showExistingMainWindow();
  });

  app.setName(APP_NAME);

  app.whenReady().then(async () => {
    try {
      setApplicationMenu();

      const appIcon = loadAppNativeImage();
      if (appIcon && !appIcon.isEmpty() && app.dock) {
        app.dock.setIcon(appIcon);
      }

      // The renderer needs no camera, notifications, geolocation, etc.
      // Only clipboard writes (the "Copy URL" button) are allowed.
      session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(permission === 'clipboard-sanitized-write');
      });
      session.defaultSession.setPermissionCheckHandler(
        (_wc, permission) => permission === 'clipboard-sanitized-write',
      );

      openDatabase();
      migrateSecurityNoticeSetting();

      await ensureAwsDir();
      setTrayUpdateCallback(updateTray);
      // A background check read the session length from IAM: refresh the cards and the tray.
      getAccountService().onSessionInfoChanged(() => {
        notifyRendererStateChanged();
        void updateTray().catch(() => undefined);
      });

      trayManager = new TrayManager();
      trayManager.createTray();

      await updateTray();
      // Keeps the "re-authenticate in …" countdown in the tray menu current.
      setInterval(() => {
        void updateTray().catch(() => undefined);
      }, 60_000);

      createWindow(appIcon);
      setupIpcHandlers(mainWindow);

      if (!process.env.ELECTRON_RENDERER_URL) {
        const autoUpdater = getAutoUpdater();
        log.transports.file.level = 'info';
        autoUpdater.logger = log;
        autoUpdater.autoDownload = true;
        autoUpdater.autoInstallOnAppQuit = true;
        // Windows exe is currently unsigned (no Authenticode certificate).
        // Without this, electron-updater rejects the download because it can't
        // build a trusted certificate chain. If you add a Windows code-signing
        // cert later, remove this block and restore the publisherName in
        // electron-builder.cjs so verification runs normally.
        // See also: electron-builder.cjs for the cert-mapping setup instructions.
        if (process.platform === 'win32') {
          const noop = () => Promise.resolve(null);
          (autoUpdater as unknown as { verifyUpdateCodeSignature: typeof noop }).verifyUpdateCodeSignature = noop;
        }

        autoUpdater.on('update-downloaded', (info) => {
          dialog
            .showMessageBox({
              type: 'info',
              title: 'Update Ready',
              message: `Version ${info.version} has been downloaded.`,
              detail: 'It will be installed when you quit the app. Restart now?',
              buttons: ['Restart Now', 'Later'],
              defaultId: 0,
            })
            .then(({ response }) => {
              if (response === 0) {
                isQuitting = true;
                autoUpdater.quitAndInstall();
              }
            });
        });

        autoUpdater.checkForUpdatesAndNotify();
      }

      app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
          createWindow(loadAppNativeImage());
          setupIpcHandlers(mainWindow);
        } else {
          showExistingMainWindow();
        }
      });
    } catch (error) {
      console.error('Error during app initialization:', error);
    }
  });

  app.on('window-all-closed', () => {});

  let quitSignOutDone = false;

  app.on('before-quit', (event) => {
    isQuitting = true;
    let signOutOnQuit = false;
    try {
      signOutOnQuit = !quitSignOutDone && getBoolSetting(SETTING_SIGN_OUT_ON_QUIT, false);
    } catch {
      /* database not open (e.g. second instance quitting) */
    }
    if (signOutOnQuit) {
      // Sign out of every profile before exiting, then quit for real (bounded wait).
      event.preventDefault();
      quitSignOutDone = true;
      const timeout = new Promise<void>((resolve) => setTimeout(resolve, 20_000));
      void Promise.race([
        getAccountService()
          .signOutAll()
          .then(({ errors }) => {
            if (errors.length > 0) {
              log.warn('[quit] sign-out finished with errors', errors);
            }
          })
          .catch((e: unknown) => {
            log.error('[quit] sign-out failed', e);
          }),
        timeout,
      ]).finally(() => {
        app.quit();
      });
      return;
    }
    if (trayManager) {
      trayManager.destroy();
    }
  });
}
