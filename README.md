# AWS Profile Manager

> **Disclaimer:** This is an unofficial, community-built tool. It is not affiliated with, endorsed by, or sponsored by Amazon Web Services (AWS) or Amazon.com, Inc. "AWS" and related names are trademarks of Amazon.com, Inc.

Desktop app to manage AWS CLI profiles. Switch between multiple AWS accounts from your system tray without using `--profile` flags.

**Supported platforms:** Windows, macOS (Intel and Apple Silicon), and Linux.

## Install the app

You can install the desktop app from the download page:

- **Download page:** [Install AWS Profile Manager](https://awsprofilemanager.shalev396.com) — get the latest installers for Windows, macOS, and Linux.
- **Windows:** the Microsoft Store build is recommended (signed by Microsoft). The installer on GitHub is not code-signed, so Windows warns about it.
- **Linux:** the AppImage and `.deb` are signed with the project's GPG key; see [verifying a download](docs/signing-keys.md#how-users-verify-a-download-linux-macos-windows-with-gpg4win).

If you host your own build, use your downloads URL (e.g. `https://your-domain.com/downloads/`).

## Project structure

- **`app/`** — Desktop app ([Tauri 2](https://tauri.app)): React UI in `app/src`, Rust backend in `app/src-tauri`.
- **`web/`** — Static website with download links.
- **`aws/`** — Infrastructure (for deploy; optional).

## Development (Tauri)

**Prerequisites:** Node.js 20+, a stable Rust toolchain (`rustup`), and the [Tauri system dependencies](https://tauri.app/start/prerequisites/) for your OS. To use AWS sign-in profiles you also need AWS CLI v2 2.32.0 or newer (see [Keyless sign-in](#keyless-sign-in-no-long-lived-access-keys)).

### Run the desktop app locally

```bash
cd app
npm install
npm run tauri dev      # or: cargo tauri dev
```

The app appears in the system tray. Use the tray icon → **Manage Accounts…** to add or edit profiles.

**Developing on Windows through WSL** (no Rust toolchain on Windows needed): work in a WSL distro with WSLg, install the Linux dependencies there (Arch: `webkit2gtk-4.1 gtk3 libayatana-appindicator librsvg openssl gnome-keyring libsecret`; Ubuntu: `libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libdbus-1-dev`) and run `npm run tauri dev` inside WSL; the window opens through WSLg. To keep test runs away from your real data, development builds honour `APM_DEV_USER_DATA=/some/dir` (app database, logos, preferences), and the AWS files follow `HOME`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE` and `AWS_LOGIN_CACHE_DIRECTORY`. IAM Identity Center tokens need a Secret Service keyring (e.g. `gnome-keyring-daemon` inside `dbus-run-session`).

### Checks

```bash
cd app
npm run typecheck && npm run lint && npm test          # frontend
cd src-tauri
cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

The Rust tests (INI writer, key stripping, `.bak` scrubbing, CLI version compare and argument builder, re-auth estimate, database migrations, SSO signing, account service) use temporary directories and a fake process runner; they never touch your real AWS files and do not need the AWS CLI or network.

### Build installers

```bash
cd app
# Linux: AppImage + deb in src-tauri/target/release/bundle/. Without the updater signing key
# (TAURI_SIGNING_PRIVATE_KEY), skip the signed updater artifacts:
npm run tauri build -- --config src-tauri/tauri.no-updater.conf.json
```

Windows (NSIS `.exe`) and macOS (universal `.dmg`) builds come from CI: the **Build Tauri App** workflow (`.github/workflows/build-tauri.yml`) runs on every pull request to `main` and by hand, and uploads the artifacts (`release-assets` holds every release file plus `latest.json`, `SHA256SUMS` and the signatures). It never publishes anything. macOS signing and notarization use the same secrets and steps as the 1.x release workflow (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`); without them the macOS build is unsigned. Linux signing uses `LINUX_GPG_PRIVATE_KEY` / `LINUX_GPG_PASSPHRASE`.

### Releases

Merging a pull request into `main` (any change under `app/`, the workflows or `.github/scripts/`) publishes a release automatically, like 1.x did (`.github/workflows/release.yml`; also runnable by hand):

1. The next version is the next patch after the highest `vX.Y.Z` tag, at least `2.0.0` (so the first Tauri release is `v2.0.0`, then `v2.0.1`, …). CI writes it into `app/package.json` for the build; the file in the repository does not need bumping. For a new minor or major version, raise `MINIMUM` in `release.yml`.
2. A draft release is created (notes generated from the merged pull requests, prefixed with `docs/release-notes-<version>.md` if it exists).
3. `build-tauri.yml` lints, tests and builds all platforms, then writes `latest.json` (2.x updates), `latest.yml` / `latest-linux.yml` / `latest-mac.yml` (1.x updates), `SHA256SUMS` and the GPG signatures.
4. If everything succeeded the assets are uploaded and the release is published; otherwise the draft and its tag are deleted.

Release assets: `AWS-Profile-Manager-Setup.exe`, `AWS-Profile-Manager.dmg`, `AWS-Profile-Manager.zip`, `AWS-Profile-Manager.app.tar.gz`, `AWS-Profile-Manager.AppImage`, `AWS-Profile-Manager.deb`, the `.sig` updater signatures, `latest*.yml`, `latest.json`, `SHA256SUMS`, and `.asc` GPG signatures. The Microsoft Store package is never a release asset; once the `MSIX_*` variables exist the release run also builds it as a workflow artifact, and once the `MS_STORE_*` secrets exist it submits it to the Store for certification after the GitHub release is published (the first Store submission is made by hand; see [docs/microsoft-store.md](docs/microsoft-store.md)).

### Size and memory compared with the Electron build

Measured on Linux x86-64 (Arch, WSLg), same data (4 profiles), window open and idle:

| | Electron 1.0.23 | Tauri 2.0.0 |
| --- | --- | --- |
| AppImage download | 134.0 MB | 107.4 MB (bundles WebKitGTK and GStreamer) |
| `.deb` | none | 5.8 MB (uses the system WebKitGTK) |
| Unpacked app / main binary | 343 MB | 12.4 MB |
| Memory (PSS, all processes) | 381 MB in 6 processes | 257 MB in 3 processes |

Windows and macOS use the WebView already on the system (WebView2, WKWebView), so their installers contain little more than the 12 MB binary instead of a bundled Chromium; those sizes come from CI and were not measured here.

### Signing keys

All signing is free apart from the existing Apple membership: macOS uses the Apple Developer ID certificate, the Windows Store build is signed by Microsoft, Linux downloads and `SHA256SUMS` are signed with the project's GPG key, and in-app updates are checked against the Tauri updater key. How to create each key, publish it and back it up: [docs/signing-keys.md](docs/signing-keys.md).

## Publishing to the Microsoft Store

On Windows the recommended download is the Microsoft Store: the Store signs the package, so users get no SmartScreen / Smart App Control warning and no code-signing certificate has to be bought. The installers on GitHub stay unsigned and show that warning, so the website's Windows button should point to the Store once the listing is live.

**The Store build.** CI's **Build (Microsoft Store MSIX)** job (`msix` in `build-tauri.yml`) builds the app with the `store` Cargo feature (`npx tauri build --no-bundle --features store`) and packages it with the Windows SDK (`app/src-tauri/windows/msix/build-msix.ps1`, manifest `AppxManifest.xml` next to it). The job uploads `AWS-Profile-Manager.msix` as the `tauri-msix` artifact, **unsigned**: the Store signs it. Compared with the GitHub build it:

- never updates itself (Store policy; the Store updates it), so the update banner never appears;
- turns start at login on and off through the MSIX `windows.startupTask` (the registry Run key does not work for packaged apps); if the user turned it off in *Settings → Apps → Startup*, the app says so instead;
- runs with `runFullTrust`, which it needs to run the AWS CLI and edit `%USERPROFILE%\.aws` (MSIX does not virtualize that folder);
- keeps its own data in the package's private AppData (removed when the app is uninstalled). It still imports 1.x data from the real `%APPDATA%\AWS Profile Manager` on first start.

**Partner Center setup and each release:** [docs/microsoft-store.md](docs/microsoft-store.md) (free account, name, the four repository variables `MSIX_IDENTITY_NAME`, `MSIX_PUBLISHER`, `MSIX_PUBLISHER_DISPLAY_NAME` and `MS_STORE_PRODUCT_ID`, age rating, the `runFullTrust` justification, listing text and screenshots). Once `MS_STORE_PRODUCT_ID` is set, the Windows build from GitHub recommends switching to the Store build (with "Remind me later" and "Don't show again"); set the same id in `web/src/config.ts` to make the website's Windows button install from the Store.

**Testing the package locally** (optional, Windows): build the Store executable, then

```powershell
cd app\src-tauri\windows\msix
.\build-msix.ps1 -Exe ..\..\target\release\aws-profile-manager.exe -Version 2.0.0 -OutDir out
.\sign-msix-test.ps1 -Msix out\AWS-Profile-Manager.msix -Publisher "CN=AWSProfileManagerTest"
```

`sign-msix-test.ps1` signs with a self-signed certificate and explains how to trust it once. Never upload a test-signed package. Don't install the Store build and the GitHub build side by side; they would both run in the tray.

## Upgrading from 1.x

Version 2.0 is the same app rebuilt on Tauri (smaller and lighter; see the table above). It keeps the 1.x identity (bundle ID `com.shalev396.aws-profile-manager`, product name "AWS Profile Manager", release asset names), so it installs over 1.x.

**How you get it.** 1.x updates itself: its updater (electron-updater) reads `latest.yml` / `latest-mac.yml` / `latest-linux.yml` from the GitHub release, and every 2.x release ships those files pointing at the 2.x installers under the 1.x asset names (`release.yml`). You can also download 2.0 from the [download page](https://awsprofilemanager.shalev396.com) and run it.

- **Windows:** the 2.0 installer closes 1.x, removes the 1.x installation with its own uninstaller (your data is kept), and moves *Start at login* over if it was on. If 1.x was installed "for all users", its uninstaller needs administrator rights; if that is refused, uninstall 1.x from *Installed apps* yourself. electron-updater cannot install a Store app, so 1.x always updates to the GitHub build; once a Store product id is configured, that build recommends switching to the Store build.
- **macOS:** the 1.x updater only accepts 2.0 if it is signed by the same Apple Developer ID team. Otherwise download the `.dmg` and replace the app in *Applications*.
- **Linux (AppImage):** 1.x replaces its AppImage with the 2.0 one.

**What carries over.** On its first start, 2.0 copies the 1.x data (it never changes or deletes the 1.x files): profiles, display names, logos, the active profile and settings. 1.x kept it in `AWS Profile Manager` under the OS config folder (`%APPDATA%`, `~/Library/Application Support`, `~/.config`); 2.0 keeps its own copy in `com.shalev396.aws-profile-manager` under the OS app-data folder (`%APPDATA%`, `~/Library/Application Support`, `~/.local/share`).

- **AWS sign-in profiles:** nothing to do. You stay signed in: the credentials live in the AWS CLI's cache and `~/.aws/config`, which 2.0 uses as they are.
- **IAM Identity Center profiles: sign in again** once with **SSO Login**. 1.x encrypted their tokens with Electron `safeStorage`, which only Electron can read.
- **Legacy access-key profiles** stay legacy: you can only **remove** them or **convert them to AWS sign-in** (the key is found in `~/.aws/credentials` by profile name and key ID, and scrubbed there, in `~/.aws/config` and in their `.bak` copies). Deactivate the key in IAM afterwards, as described below.
- **The security notice shows again** on every launch until you tick *Don't show this again* in 2.0, even if you had ticked it in 1.x.

Release-notes text for 2.0.0: [docs/release-notes-2.0.0.md](docs/release-notes-2.0.0.md).

## Using the app

### Windows

- App runs in the **system tray** (bottom right). Click the icon → **Manage Accounts…** to open.
- The window uses the **standard Windows title bar** (minimize / maximize / close); there is no menu bar.
- Credentials: `%USERPROFILE%\.aws\`

### macOS

- App runs in the **menu bar** (top right). Closing the window hides it; use the tray icon to reopen.
- Credentials: `~/.aws/`
- You may need to allow the app in **System Preferences → Security & Privacy**.

### Linux

- Uses the system tray if supported.
- **App data** lives in `~/.local/share/com.shalev396.aws-profile-manager` (see **Data** below); a Secret Service keyring (e.g. GNOME Keyring / KWallet via libsecret) is required for IAM Identity Center profiles.
- AWS files: `~/.aws/credentials` and `~/.aws/config`
- If your distribution requires it, mark the AppImage as executable in your file manager before running it.

## Keyless sign-in (no long-lived access keys)

The app follows AWS security best practice: **it does not accept or store long-lived access keys.** Every profile gets credentials in one of two ways, and both sign in through your browser and hand the AWS CLI short-lived credentials that expire on their own:

| Method | How it works | What is stored on disk |
| --- | --- | --- |
| **AWS sign-in** (`aws login`) | The app runs `aws login --profile <name> --region <region>`. Your browser opens, you sign in to the AWS Management Console as usual and approve access for the CLI. Optional **remote mode** (`--remote`) shows a URL to open on any device and asks you to paste the authorization code back. | `~/.aws/config`: `[profile <name>]` with `login_session = arn:aws:iam::<account>:user/<name>` and `region`. The AWS CLI keeps the short-lived credentials and refresh token in its own cache, `~/.aws/login/cache` (`%USERPROFILE%\.aws\login\cache` on Windows). The app stores **no** AWS secret for this type. |
| **IAM Identity Center (SSO)** | Device-authorization flow: the app shows a code, your browser opens to IAM Identity Center, you confirm. | `~/.aws/config` (`sso_session`, account, role) and `~/.aws/sso/cache/<sha1>.json`. The app also keeps the OIDC tokens in its database, encrypted (XChaCha20-Poly1305) with a key held in the OS keychain (Windows Credential Manager, macOS Keychain, Secret Service). |

AWS sign-in credentials last **15 minutes** and are refreshed automatically until the sign-in session ends: **12 hours by default**, or whatever is set on your IAM user or role (1 hour to 90 days). After that, sign in again.

### Time until re-authentication

Each signed-in card shows **"Signed in · re-authenticate in 9h 41m"**, updated every minute. Under 30 minutes it turns amber; when the time is up it shows **"Signed out – Sign in"**. The tray menu shows the same countdown under the active profile.

- **AWS sign-in, when the session ends:** the AWS CLI cache (`<login cache dir>/<sha256(login_session)>.json`) stores `accessToken.expiresAt`, which is only the 15-minute expiry of the current credentials, plus `refreshToken`, `idToken`, `clientId` and `dpopKey`. It has **no field for when the session ends**; the service just rejects the refresh token (`TOKEN_EXPIRED`) once it is over. So the app works it out as *sign-in time + session length*:
  - **Sign-in time** comes from the `idToken` (`auth_time`, else `iat`; refreshes do not rewrite it), else from when the cache file was created (the CLI rewrites it in place), else from its modification time.
  - **Session length** is an IAM setting (`MaxSigninSessionDuration`): 12 hours by default, configurable per user or role from 1 hour to 90 days. When the app opens, and after every new sign-in, it checks it once in the background: `aws sts get-caller-identity`, then `aws iam get-login-profile` (IAM user) or `aws iam get-role` (role). The result is saved for that sign-in, so the countdown runs to a fixed time.
  - If that check fails (usually because the profile may not call `iam:GetLoginProfile` / `iam:GetRole`), the app uses the **12-hour default**, marks the countdown with `~` and an ⓘ, and the hover text says why. A failed check is retried after 30 minutes. To allow it for an IAM user, add:

    ```json
    { "Effect": "Allow", "Action": "iam:GetLoginProfile", "Resource": "arn:aws:iam::*:user/${aws:username}" }
    ```
- **IAM Identity Center:** the `expiresAt` of the stored SSO access token. The app refreshes it with the refresh token when you switch, where it can.

### Requirements for AWS sign-in

- **AWS CLI v2, version 2.32.0 or newer** ([install / update](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)). The app runs `aws --version` and shows install guidance if the CLI is missing or too old.
- The IAM user or role you sign in as needs the AWS managed policy **`SignInLocalDevelopmentAccess`** (`signin:AuthorizeOAuth2Access`, `signin:CreateOAuth2Token`).
- Tools must support the login credential provider: AWS CLI v2, and current AWS SDKs (JavaScript v3, Java 2, .NET, boto3 with `crt`, Rust, AWS Tools for PowerShell V5). For older tools, add a separate profile that exports credentials on demand:

  ```ini
  [profile dev-compat]
  credential_process = aws configure export-credentials --profile dev --format process
  ```

  (`aws login` refuses a profile that already has `credential_process`, so keep it separate.)

See the AWS docs: [Sign in with `aws login`](https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html), [login credential provider](https://docs.aws.amazon.com/sdkref/latest/guide/feature-login-credentials.html).

### Activating a profile (`[default]`)

**Set active** makes the plain `aws` command (no `--profile`) use that profile:

- **AWS sign-in:** `[default]` in `~/.aws/config` gets the same `login_session` and `region`. The CLI and SDKs key the login cache by the **session**, not the profile name (`~/.aws/login/cache/<sha256(login_session)>.json`, see botocore `generate_login_cache_key`), so `[default]` reuses the profile's cached credentials. No second sign-in is needed, and signing the profile out also signs `[default]` out.
- **IAM Identity Center:** `[default]` copies the profile's `sso_*` settings. The app refreshes the saved access token in the background when it can; if the session can no longer be refreshed it asks you to use **SSO Login** again. The browser approval step is client consent for this app to receive SSO session tokens, not a per-service permission.
- In both cases any `[default]` section in `~/.aws/credentials` is removed so a stale static key cannot take precedence.

A signed-out AWS sign-in profile cannot be activated until you sign in (the app offers **Sign in and switch**).

If you set `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE` or `AWS_LOGIN_CACHE_DIRECTORY`, the app uses the same files as the AWS CLI.

### Signing out

- **Sign out** on a card: AWS sign-in runs `aws logout --profile <name>` (and deletes the cache file directly if the CLI is gone). IAM Identity Center deletes the app's stored tokens and the `~/.aws/sso/cache` file the app wrote.
- **Sign out of everything** (profiles toolbar or Settings): `aws logout --all` plus every IAM Identity Center profile. Note that `aws logout --all` signs out *every* `aws login` profile on this computer, including ones the app does not manage.
- **Delete** on a card: after a confirmation, signs the profile out (as above) and removes it from the app and from `~/.aws/config`.
- **Settings → Sign out when the app quits** (off by default): signs out of all profiles when the app quits.

Tools that already loaded a credential can keep using it until it expires (15 minutes for AWS sign-in).

## Migrating from access keys

Earlier versions stored IAM access keys (encrypted in the app database) and wrote them to `~/.aws/credentials` when a profile was active. After updating:

1. A **security notice** appears on every launch until you tick **Don't show this again**. It explains the change in plain words and lists every profile that still has an access key.
2. Existing key profiles become read-only **legacy** entries. They cannot be edited or activated (also not from the tray).
3. For each one you can:
   - **Convert to AWS sign-in**: removes the key from this computer (as below), turns the same profile (name, display name, logo) into an AWS sign-in profile and starts `aws login`.
   - **Remove keys from this computer**: after a confirmation, deletes the encrypted key from the app database, removes the profile's key fields from `~/.aws/credentials` and `~/.aws/config`, removes `[default]` if it holds the same key ID, and scrubs those values from the `.bak` / `.tmp` files earlier versions left next to them.
   - **Open AWS console to deactivate the key**: opens [IAM → Security credentials](https://console.aws.amazon.com/iam/home#/security_credentials).
4. You can reopen the notice at any time from **Settings → Legacy access keys**.

### Deleting old keys properly

Removing a key from this computer does **not** disable it. Once nothing else uses it:

1. Open the IAM console → **Users** → your user → **Security credentials** (or the link above).
2. **Deactivate** the access key, check that nothing breaks, then **Delete** it.
3. Check other places the key may have been copied: other machines, CI secrets, password managers, shell history, cloud-synced folders (OneDrive, iCloud, Dropbox) and backups of `~/.aws`. Overwriting a file does not guarantee the old bytes are gone from SSDs, snapshots or sync history, which is another reason to deactivate the key in AWS.

## Threat model

The main goal: **if this computer is compromised while you are signed out, nothing usable is on disk.**

- **Signed out:** there are no AWS credentials on disk. The app never writes access keys; `aws logout` removes the login cache; SSO sign-out deletes the app's encrypted tokens and the SSO cache file. What remains is metadata: profile names, regions, the `login_session` ARN (it names the IAM principal but is not a credential), SSO start URLs, account IDs and role names.
- **Signed in:** the honest limit. The AWS CLI's login cache holds short-lived credentials plus a **refresh token** (and the key it is bound to) in a file protected only by file permissions. Anyone who copies that file, or malware running as your user, can obtain fresh credentials until the session ends (**12 hours by default**; longer if your IAM user or role allows it, so keep it short). The same applies to the IAM Identity Center cache for the lifetime your administrator configured. Signing out (or quitting with *Sign out when the app quits* enabled) ends this window. Keyless sign-in limits how long a stolen credential works; it does not protect a machine that is compromised while you are signed in.
- **App data:** IAM Identity Center tokens are encrypted with a key kept in the OS keychain. The SQLite database uses `secure_delete`, and the WAL is truncated after secrets are deleted.
- **App hardening:** strict Content-Security-Policy (no remote scripts, `connect-src` limited to the Tauri IPC), a capability file that grants the webview exactly the app's own commands and event listening (no filesystem, shell or HTTP plugins exposed to JavaScript), no navigation away from the bundled UI (only allowlisted AWS / project links open in your browser), logo files limited to images you pick in the native file dialog, and the AWS CLI always started with an argument list (never through a shell) after validating profile names and regions.
- **Updates:** the GitHub Windows installer is **not code-signed** (the Microsoft Store build is signed by Microsoft); Linux downloads are GPG-signed. The Tauri updater verifies a minisign signature on every update against the public key built into the app (see [docs/signing-keys.md](docs/signing-keys.md)).

### Start at login

- On **first run of the installed app** (not `tauri dev`), you are asked whether to start the app when you sign in to the computer. The app registers with the OS to start **hidden** (`--hidden`, tray only).
- Change anytime: **Settings → Open at login**. In **development**, the choice is saved to `app-preferences.json` but the dev binary is never registered with the OS.

## Data

- **App data** (accounts, logos, SQLite DB): `com.shalev396.aws-profile-manager` under the OS app-data directory, shown in **Settings → Local app data** (1.x data is copied from the old folder on first start; see *Upgrading from 1.x*). `app-data.sqlite` holds account metadata and, for IAM Identity Center only, encrypted token blobs. Logos are under `logos/`. `app-preferences.json` stores UI preferences. Logs are in the OS log directory (**Settings → Application logs**).
- **AWS files:** the app writes profile settings to `~/.aws/config` (with a `.bak` of the previous version) and only ever *removes* sections from `~/.aws/credentials`. It never writes `aws_access_key_id`, `aws_secret_access_key` or `aws_session_token`; the file writer refuses to.

## Security notes / future work

- **Code signing for Windows and Linux.** Update integrity is covered by the updater signature once the key is set; Authenticode signing would additionally remove SmartScreen / Smart App Control warnings on Windows.
- **Real-device check of `aws login`.** The automated tests replace the AWS CLI with a fake runner. Sign-in, remote mode, sign-out and `[default]` switching should be checked by hand with AWS CLI 2.32+ before a release.

## Support

- [GitHub Issues](https://github.com/shalev396/AWSProfileManager/issues)
