/**
 * Microsoft Store product id ("Store ID" in Partner Center → Product identity, 12 characters).
 * Leave empty until the Store listing is live: Windows visitors then get the GitHub installer.
 */
export const MS_STORE_PRODUCT_ID = '';

const SITE_HOST = 'awsprofilemanager.shalev396.com';
const GITHUB_REPO = 'https://github.com/shalev396/AWSProfileManager';
const GITHUB_RELEASE_BASE = `${GITHUB_REPO}/releases/latest/download`;

export type Platform = 'mac' | 'windows' | 'linux';

export interface DownloadFile {
  url: string;
  label: string;
}

/** The macOS download (unchanged). */
export const macDownload: DownloadFile = {
  url: `${GITHUB_RELEASE_BASE}/AWS-Profile-Manager.dmg`,
  label: 'Download DMG',
};

/** Unsigned installer on GitHub: the Windows download until the Store listing exists. */
export const windowsGithubDownload: DownloadFile = {
  url: `${GITHUB_RELEASE_BASE}/AWS-Profile-Manager-Setup.exe`,
  label: 'Download EXE',
};

export const linuxDownloads: DownloadFile[] = [
  { url: `${GITHUB_RELEASE_BASE}/AWS-Profile-Manager.AppImage`, label: 'Download AppImage' },
  { url: `${GITHUB_RELEASE_BASE}/AWS-Profile-Manager.deb`, label: 'Download .deb' },
];

/** How to check a Linux download against SHA256SUMS and the project's GPG key. */
export const verifyDownloadUrl = `${GITHUB_REPO}/blob/main/docs/signing-keys.md#how-users-verify-a-download-linux-macos-windows-with-gpg4win`;

/** The release GPG key (also docs/release-signing-key.asc and https://github.com/shalev396.gpg). */
export const signingKeyUrl = '/release-signing-key.asc';
export const signingKeyFingerprint = '78FA 8C16 91FC EE6D E0FE  A703 995F 3B97 C682 1762';

/** Windows Settings → Apps → Installed apps (works only on Windows). */
export const installedAppsUrl = 'ms-settings:appsfeatures';

/**
 * Microsoft Store links, or null while no product id is set. `install` is the Store web
 * installer: a small Microsoft-signed downloader that installs the app through the Store, the
 * same URL Microsoft's own Store badge uses in "direct" mode. `page` is the Store listing (format
 * documented on Partner Center's Product identity page).
 */
export function storeLinks(): { install: string; page: string } | null {
  const id = MS_STORE_PRODUCT_ID.trim();
  if (!/^[A-Za-z0-9]{12}$/.test(id)) {
    return null;
  }
  return {
    install: `https://get.microsoft.com/installer/download/${id}?referrer=appbadge&source=${SITE_HOST}`,
    page: `https://apps.microsoft.com/store/detail/${id}`,
  };
}
