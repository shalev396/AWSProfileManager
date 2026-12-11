# AWS Profile Manager

> **Disclaimer:** This is an unofficial, community-built tool. It is not affiliated with, endorsed by, or sponsored by Amazon Web Services (AWS) or Amazon.com, Inc. "AWS" and related names are trademarks of Amazon.com, Inc.

Desktop app to manage AWS CLI profiles. Switch between multiple AWS accounts from your system tray without using `--profile` flags.

**Supported platforms:** Windows, macOS (Intel and Apple Silicon), and Linux.

## Install the app

You can install the desktop app from the download page:

- **Download page:** [Install AWS Profile Manager](https://awsprofilemanager.shalev396.com) — get the latest installers for Windows, macOS, and Linux.

If you host your own build, use your downloads URL (e.g. `https://your-domain.com/downloads/`).

## Project structure

- **`electron/`** — Desktop app (Electron + React). Run locally or build installers here.
- **`web/`** — Static website with download links.
- **`aws/`** — Infrastructure (for deploy; optional).

## Development

**Prerequisites:** Node.js 20+ ([download](https://nodejs.org/)). To use AWS sign-in profiles you also need AWS CLI v2 2.32.0 or newer (see [Keyless sign-in](#keyless-sign-in-no-long-lived-access-keys)).

### Run the desktop app locally

```bash
cd electron
npm install
npm run dev
```

The app appears in the system tray. Use the tray icon → **Manage Accounts…** to add or edit profiles.

### Build installers (optional)

```bash
cd electron
npm run package:mac    # macOS
npm run package:win    # Windows
npm run package:linux # Linux
```

Built files are in `electron/dist/`.

## Using the app

### Windows

- App runs in the **system tray** (bottom right). Click the icon → **Manage Accounts…** to open.
- The **menu bar** (File, Edit, Help) stays visible under the title bar—no need to press Alt.
- The window uses the **standard Windows title bar** (minimize / maximize / close) so controls and the menu stay aligned like other desktop apps.
- Credentials: `%USERPROFILE%\.aws\`

### macOS

- App runs in the **menu bar** (top right). Closing the window hides it; use the tray icon to reopen.
- Credentials: `~/.aws/`
- You may need to allow the app in **System Preferences → Security & Privacy**.

### Linux

- Uses the system tray if supported.
- **App data** lives under Electron’s **userData** directory (see **Data** below); a desktop keyring (e.g. libsecret) is recommended so the app can encrypt IAM Identity Center tokens.
- AWS files: `~/.aws/credentials` and `~/.aws/config`
- If your distribution requires it, mark the AppImage as executable in your file manager before running it.

## Keyless sign-in (no long-lived access keys)

The app follows AWS security best practice: **it does not accept or store long-lived access keys.** Every profile gets credentials in one of two ways, and both sign in through your browser and hand the AWS CLI short-lived credentials that expire on their own:

| Method | How it works | What is stored on disk |
| --- | --- | --- |
| **AWS sign-in** (`aws login`) | The app runs `aws login --profile <name> --region <region>`. Your browser opens, you sign in to the AWS Management Console as usual and approve access for the CLI. Optional **remote mode** (`--remote`) shows a URL to open on any device and asks you to paste the authorization code back. | `~/.aws/config`: `[profile <name>]` with `login_session = arn:aws:iam::<account>:user/<name>` and `region`. The AWS CLI keeps the short-lived credentials and refresh token in its own cache, `~/.aws/login/cache` (`%USERPROFILE%\.aws\login\cache` on Windows). The app stores **no** AWS secret for this type. |
| **IAM Identity Center (SSO)** | Device-authorization flow: the app shows a code, your browser opens to IAM Identity Center, you confirm. | `~/.aws/config` (`sso_session`, account, role) and `~/.aws/sso/cache/<sha1>.json`. The app also keeps the OIDC tokens encrypted with the OS keychain (Electron `safeStorage`). |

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
- **App data:** IAM Identity Center tokens are encrypted with the OS keychain (`safeStorage`). The SQLite database uses `secure_delete`, and the WAL is truncated after secrets are deleted.
- **App hardening:** strict Content-Security-Policy, sandboxed renderer with context isolation, no navigation or new windows (only allowlisted AWS / project links open in your browser), every IPC call checked to come from the app's own page, logo files limited to images you pick in the file dialog, and the AWS CLI always started with an argument list (never through a shell) after validating profile names and regions.
- **Updates:** Windows and Linux builds are **not code-signed**. Auto-updates come from this repository's GitHub releases over HTTPS and are checked against the SHA-512 in the release metadata, but there is no publisher signature check on Windows. Anyone able to publish a release here could ship a malicious update. See *Security notes / future work*.

### Start at login

- On **first run of the installed app** (not `npm run dev`), you are asked whether to start the app when you sign in to the computer. The app registers with the OS to start **hidden** (tray only) where supported.
- Change anytime: **Settings → Open at login**. In **development** (`npm run dev`), the choice is saved to `app-preferences.json` but only the **packaged** installer's executable is registered with the OS for startup.

## Data

- **App data** (accounts, logos, SQLite DB): Electron `app.getPath('userData')`, shown in **Settings → Local app data**. `app-data.sqlite` holds account metadata and, for IAM Identity Center only, OS-encrypted token blobs (Electron `safeStorage`). Logos are under `logos/`. `app-preferences.json` stores UI preferences.
- **AWS files:** the app writes profile settings to `~/.aws/config` (with a `.bak` of the previous version) and only ever *removes* sections from `~/.aws/credentials`. It never writes `aws_access_key_id`, `aws_secret_access_key` or `aws_session_token`; the file writer refuses to.
- **Tests:** `cd electron && npm test` (Node's test runner via `tsx`). The tests use a temporary home directory and a fake process runner, so they never touch your real AWS files or need the AWS CLI.

## Security notes / future work

- **Signed update manifests.** Because the Windows and Linux builds are unsigned, a stronger update chain is worth adding: CI signs each release manifest (version, file names, SHA-512 hashes) with an **Ed25519** key kept offline or in a hardware-backed secret store, the app ships the public key, and the updater verifies the signature and the downloaded file's hash **before** installing (refusing unsigned or mismatched updates). This is not implemented yet; buying Authenticode / Linux signing certificates is the other half.
- **Tauri port.** A port to [Tauri](https://tauri.app) would shrink the attack surface (system webview instead of a bundled Chromium, Rust backend with an explicit command allowlist) and its updater **requires** signature verification of every update out of the box.
- **Real-device check of `aws login`.** The automated tests replace the AWS CLI with a fake runner. Sign-in, remote mode, sign-out and `[default]` switching should be checked by hand with AWS CLI 2.32+ before a release.

## Support

- [GitHub Issues](https://github.com/shalev396/AWSProfileManager/issues)
