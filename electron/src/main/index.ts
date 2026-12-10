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

  const accountsForTray: TrayAccount[] = summaries.map((s: AccountSummary) => ({
    id: s.id,
    profileName: s.profileName,
    displayName: s.name,
    authType: s.authType,
    ...(s.signedIn !== undefined ? { signedIn: s.signedIn } : {}),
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
      session.defaultSession.setPermissionRequestHandler((_wc, _permission, callback) => {
        callback(false);
      });
      session.defaultSession.setPermissionCheckHandler(() => false);

      openDatabase();

      await ensureAwsDir();
      setTrayUpdateCallback(updateTray);

      trayManager = new TrayManager();
      trayManager.createTray();

      await updateTray();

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

  app.on('before-quit', () => {
    isQuitting = true;
    if (trayManager) {
      trayManager.destroy();
    }
  });
}
