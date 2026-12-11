# Publishing on the Microsoft Store: step by step

Why the Store: Microsoft signs the package, so Windows users install without the SmartScreen / Smart App Control warning, and no code-signing certificate has to be bought. The Store also updates the app. The unsigned Windows installer on GitHub stays only so 1.x installs can update themselves.

What CI already does: the **Build (Microsoft Store MSIX)** job in `.github/workflows/build-tauri.yml` builds the Store flavour (`--features store`: no self-updater, start at login through the MSIX startup task) and packages `AWS-Profile-Manager.msix`, unsigned, as the `tauri-msix` artifact. Packaging files: `app/src-tauri/windows/msix/`.

## 1. Create the developer account (free, about 15 minutes)

1. Go to **https://storedeveloper.microsoft.com** → **Get started for free** → **Individual developer**. (Start from this page: other entry points show the old flow, which asks for a fee.)
2. Sign in with a personal Microsoft account (not a work account), or create one.
3. **Identity verification:** a photo of a government-issued ID and a selfie, taken with your phone, in good light, using the original document. It is usually checked automatically within minutes. Your publisher name shown in the Store is your own name.
4. Check the auto-filled profile details, finish, then **Go to Partner Center dashboard** and pick the same Microsoft account. If the **Apps and games** tile is not there yet, wait about 5 minutes and refresh, or open https://aka.ms/submitwindowsapp.

An individual account fits this project (a free, non-commercial app). It cannot be converted to a company account later.

## 2. Reserve the name

Partner Center → **Apps and games** → **New product** → **MSIX or PWA app** → enter **AWS Profile Manager** → **Check availability** → **Reserve product name**.

> Names containing someone else's trademark can be refused in certification ("AWS" belongs to Amazon). If that happens, reserve a descriptive name such as **Profile Manager for AWS CLI**, and change only `DisplayName` in `app/src-tauri/windows/msix/AppxManifest.xml` (both places) to match the reserved name exactly.

## 3. Copy the product identity into GitHub

Partner Center → the app → **Product management** → **Product identity**. Copy these values into GitHub → the repository → **Settings → Secrets and variables → Actions → Variables** tab → **New repository variable**:

| GitHub variable | Product identity field | Example shape |
| --- | --- | --- |
| `MSIX_IDENTITY_NAME` | Package/Identity/Name | `12345YourName.AWSProfileManager` |
| `MSIX_PUBLISHER` | Package/Identity/Publisher | `CN=1A2B3C4D-…` |
| `MSIX_PUBLISHER_DISPLAY_NAME` | Package/Properties/PublisherDisplayName | `Your Name` |
| `MS_STORE_PRODUCT_ID` | Store ID | 12 characters, e.g. `9N…` |

They are variables, not secrets: none of them is confidential. The same page shows the Store links: `https://apps.microsoft.com/store/detail/<Store ID>` and `ms-windows-store://pdp/?ProductId=<Store ID>`.

`MS_STORE_PRODUCT_ID` also switches on, for Windows builds from GitHub only, the in-app recommendation to move to the Store build. Put the same id in `web/src/config.ts` (`MS_STORE_PRODUCT_ID`) to make the website's Windows button install from the Store. Set both only once the listing is live.

## 4. Start the submission

Partner Center → the app → **Start your submission**. Fill in the sections below in any order.

### Pricing and availability

- Markets: all. Visibility: **Public audience**, discoverable. Pricing: **Free**.

### Properties

- Category: **Developer tools**. Subcategory: none.
- Privacy policy URL: **https://awsprofilemanager.shalev396.com/legal/privacy**
- Website: **https://awsprofilemanager.shalev396.com**
- Support contact info: **https://github.com/shalev396/AWSProfileManager/issues**
- Product declarations: tick **"This product has been tested to meet accessibility guidelines"**; leave the others unticked. Why it is true:
  - **Automated, on every pull request:** the **Accessibility (WCAG 2.1 AA)** job in `build-tauri.yml` runs axe-core (rules tagged `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`) in Chromium on every app screen and dialog: the profile list (empty, and with AWS sign-in, IAM Identity Center and legacy key accounts), the update, start-at-login and Store recommendation banners, Settings, the add and edit account form (both sign-in methods), the security notice, the confirm dialogs, and both sign-in prompts. It uses the real React UI with the Tauri backend mocked (`app/a11y/`), and also checks the website home page and `/legal/privacy`. Any violation fails the job, so nothing can be merged with one.
  - **Keyboard, also automated:** every dialog takes focus when it opens, keeps Tab and Shift+Tab inside, closes on Escape (except the IAM Identity Center prompt, which closes when the browser sign-in ends), and gives focus back to the button that opened it.
  - **Not yet checked by hand:** Windows Narrator and the Windows contrast themes. Before the first submission, spend five minutes on the installed app: turn on Narrator (Ctrl+Win+Enter) and move through the profile list, Settings and the add account form with Tab; then turn on a contrast theme (Settings → Accessibility → Contrast themes) and check every text and button is still visible. Note anything that fails in a GitHub issue.

### Age ratings (IARC questionnaire)

Category: **Utility, productivity, communication or other**. Answer **No** to every question about violence, fear, sexuality, gambling, drugs, language, and crude humour. For the interactive elements:

| Question (wording varies) | Answer |
| --- | --- |
| Users can interact or exchange content with each other | No |
| Shares the user's current physical location with other users | No |
| Allows purchases of digital goods | No |
| Unrestricted internet access (a browser or search engine) | No |

The app signs in to AWS and calls the AWS CLI; it has no social, chat or location features. Expected result: **3+ / Everyone**.

### Packages

1. Run the **Build Tauri App** workflow (GitHub → Actions → Build Tauri App → Run workflow), wait for **Build (Microsoft Store MSIX)**, and download the **tauri-msix** artifact (a zip containing `AWS-Profile-Manager.msix`).
2. Drag `AWS-Profile-Manager.msix` onto the **Packages** page. Partner Center validates it (identity values must match step 3, or it is rejected right away).
3. Device family: **Desktop** only.

### Submission options → Restricted capabilities

The package declares `runFullTrust`. Paste this into the justification box:

> AWS Profile Manager is a desktop utility for the AWS Command Line Interface. It needs full trust for two things the AppContainer sandbox does not allow: (1) it starts the user's installed AWS CLI (aws.exe) as a child process to sign in and to read the signed-in identity, and (2) it reads and writes the user's AWS configuration files in %USERPROFILE%\.aws (config and credentials), which the AWS CLI and other AWS tools use. It does not install drivers or services, does not modify system settings, and only accesses files the user's AWS tools already use.

Notes for certification (same page, optional): *"Requires the AWS CLI v2 (https://aws.amazon.com/cli/) for sign-in. Without it the app opens and explains how to install it. No account is needed to open the app."*

### Store listing (English)

**Description** (paste):

> Switch the default AWS CLI profile in one click, from the system tray.
>
> AWS Profile Manager keeps your AWS CLI profiles in one place and makes the one you pick the default, so you don't need --profile on every command. Profiles use browser sign-in (AWS sign-in or IAM Identity Center) instead of long-lived access keys, and the app shows how long until each one needs signing in again.
>
> • One-click switching from the tray icon
> • Browser sign-in: AWS sign-in (aws login) and IAM Identity Center (SSO)
> • Shows when each session expires
> • Converts old profiles that still use access keys, and removes the keys from this computer
> • Your own logo per account
> • Works with the standard AWS CLI files in your user folder
>
> Requires the AWS CLI v2. Not affiliated with, endorsed by, or sponsored by Amazon Web Services or Amazon.com, Inc.

**Short description:** `Switch the default AWS CLI profile from the system tray, with browser sign-in instead of access keys.`

**What's new in this version:** copy from `docs/release-notes-<version>.md`.

**Product features** (one per line):

```
One-click AWS CLI profile switching from the tray
AWS sign-in and IAM Identity Center (SSO) browser sign-in
Session expiry at a glance
Removes long-lived access keys from your computer
Custom logo per account
```

**Search terms** (up to 7): `AWS`, `AWS CLI`, `profile`, `credentials`, `SSO`, `IAM Identity Center`, `developer tools`

**Copyright and trademark info:** `© 2026 Shalev Ben Moshe. MIT License. AWS is a trademark of Amazon.com, Inc. or its affiliates.`

**Screenshots** (at least one, up to ten; PNG, **1366 × 768 or larger**; take them on Windows with the window maximised or at least that size):

1. The **Profiles** tab with three or four profiles, one active. Caption: *All your AWS CLI profiles, one click to switch.*
2. The tray menu open, showing profiles and the re-authenticate countdown. Caption: *Switch from the system tray.*
3. **Add account** with AWS sign-in selected. Caption: *Browser sign-in instead of access keys.*
4. A profile card showing "Signed in · re-authenticate in …". Caption: *See when you need to sign in again.*
5. **Settings**. Caption: *Start at login, sign out on quit.*

Use made-up account names (Development, Staging, Production) and no real account IDs or ARNs.

**Store logos:** optional; the package already contains the tile and taskbar logos.

### Submit

**Submit for certification**. Certification usually takes **1 to 3 business days** (sometimes longer for a first submission or a restricted capability). You get an email; failures come with a report saying what to fix. After it passes, the listing goes live within a few hours.

## 5. Each new release (automatic)

The **first** submission is done by hand (step 4): the Store submission API can only update an app that already has a published submission. After that first submission is published, every merge to `main` submits the new version automatically.

`release.yml` publishes the GitHub release, then its **Submit to the Microsoft Store** job uploads `AWS-Profile-Manager.msix` with the Microsoft Store Developer CLI (`msstore publish --replacePackages`). That creates a new submission from the last published one (listing, pricing and age rating are kept), swaps in the new package and submits it for certification. The MSIX version is `<release version>.0`, so it always rises with the tag.

The job is skipped (not failed) until all of these are set. If the Store rejects a submission, only that job fails, loudly; the GitHub release stays published. Fix the cause and use **Re-run failed jobs** on that run.

### Create the Microsoft Entra app (once)

1. Partner Center → gear icon → **Account settings** → **User management** → **Microsoft Entra applications** (if asked, first link or create the Microsoft Entra tenant: **Account settings** → **Tenants**).
2. **Create Microsoft Entra application** → name it e.g. `aws-profile-manager-ci` → give it the **Manager** role (or **Developer**) → **Save**.
3. Open the new app: copy its **Client ID**. Under **Keys**, **Add new key**, and copy the key at once (it is shown only once; it expires, by default after 1 year, so renew it before then).
4. The **Tenant ID** is on the same page (or **Account settings** → **Tenants**). The **Seller ID** is in **Account settings** → **Legal info** → **Developer** tab.

### GitHub settings

Repository → **Settings → Secrets and variables → Actions**:

| Kind | Name | Value |
| --- | --- | --- |
| Secret | `MS_STORE_TENANT_ID` | Tenant ID |
| Secret | `MS_STORE_SELLER_ID` | Seller ID |
| Secret | `MS_STORE_CLIENT_ID` | Client ID of the Entra app |
| Secret | `MS_STORE_CLIENT_SECRET` | The key from step 3 |
| Variable | `MS_STORE_PRODUCT_ID` | Store ID (step 3 of the setup above) |
| Variable | `MSIX_IDENTITY_NAME` (+ `MSIX_PUBLISHER`, `MSIX_PUBLISHER_DISPLAY_NAME`) | Product identity (step 3); without them no MSIX is built |

To submit by hand instead (for example to change the listing at the same time): Partner Center → the app → **Update** → **Packages**: remove the old package, add the new `.msix` from the run's **tauri-msix** artifact → update **What's new** → **Submit for certification**. Don't do both for one version.

Store installs update themselves after the new version passes certification.

## Optional: try the package before submitting

See "Testing the package locally" in the README (`build-msix.ps1` and `sign-msix-test.ps1`). A test-signed package must never be uploaded; the Store only accepts the unsigned one from CI.
