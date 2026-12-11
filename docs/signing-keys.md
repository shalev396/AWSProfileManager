# Signing keys: what they are, how to make them, what to back up

**Current keys** (already configured):

- Release GPG key: `AWS Profile Manager release signing <shalev396@users.noreply.github.com>`, ed25519, expires 2029-12-10. Fingerprint **`78FA 8C16 91FC EE6D E0FE  A703 995F 3B97 C682 1762`**. Public key: [`docs/release-signing-key.asc`](release-signing-key.asc) and `https://awsprofilemanager.shalev396.com/release-signing-key.asc`.
- Tauri updater key: public key in `app/src-tauri/tauri.conf.json` → `plugins.updater.pubkey`.
- GitHub secrets: `LINUX_GPG_PRIVATE_KEY`, `LINUX_GPG_PASSPHRASE`, `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Release runs fail if any is missing.

The rest of this page explains how these were made and how to renew or replace them.

A signature proves two things about a file: **who** made it (only the holder of a private key can produce the signature) and that **nobody changed it** afterwards (any changed byte breaks the signature). Each platform checks signatures differently, so the project uses one mechanism per job. All of them are free except the Apple membership you already have.

| Key | Protects | Who checks it | Cost |
| --- | --- | --- | --- |
| Apple Developer ID certificate | macOS app and DMG | macOS Gatekeeper, the 1.x macOS updater | Apple membership (existing) |
| Microsoft Store | Windows (Store build) | Windows; Microsoft signs the package for you | free |
| **Release GPG key** (this doc) | Linux AppImage / `.deb`, and `SHA256SUMS` for every download | users who verify a download | free |
| **Tauri updater key** (this doc) | in-app updates on all platforms except the Store build | the installed app, before installing an update | free |

The Windows installer on GitHub (NSIS) stays unsigned: Windows warns about it. It exists only so 1.x installs can update themselves; new Windows users should use the Microsoft Store (see [microsoft-store.md](microsoft-store.md)). Apple renewals: [apple-renewals.md](apple-renewals.md).

## 1. Release GPG key (Linux downloads and SHA256SUMS)

**What it protects against:** someone replacing a file on the download page, a mirror or a proxy with a modified one. Users who check the signature notice; an attacker cannot make a valid signature without your private key.

**What CI does with it** (`checksums` job in `.github/workflows/build-tauri.yml`, script `.github/scripts/sign-release.sh`): writes `SHA256SUMS` (the SHA-256 of every release file, all platforms), and detached signatures `SHA256SUMS.asc`, `AWS-Profile-Manager.AppImage.asc` and `AWS-Profile-Manager.deb.asc`. The key lives only in GitHub secrets and is loaded into a temporary keyring that is deleted after signing.

> Signatures embedded in the `.deb` (`dpkg-sig`, `debsigs`) are not used: `dpkg-sig` is unmaintained and was dropped from Debian, and `dpkg`/`apt` ignore `debsigs` signatures unless the user sets up a verification policy. A detached `.asc` is what people actually check.

### Create it (once, on your own computer)

Needs GnuPG (Linux: preinstalled or `gnupg` package; macOS: `brew install gnupg`; Windows: Gpg4win).

```bash
gpg --quick-gen-key "AWS Profile Manager releases <YOUR_EMAIL>" ed25519 sign 3y
```

- `ed25519`: a modern, small, fast key type. `sign`: the key can only sign. `3y`: it expires in three years (you can extend it, see below).
- GnuPG asks for a **passphrase**. Choose a long one and save it in Bitwarden right away.
- Use an email that is verified on your GitHub account, so GitHub accepts the key.

Write down the **fingerprint** (40 hex characters) that this prints:

```bash
gpg --list-keys --with-fingerprint "AWS Profile Manager releases"
```

### Export it

```bash
FPR=<the 40-character fingerprint, no spaces>

# Public key: safe to publish.
gpg --armor --export "$FPR" > docs/release-signing-key.asc

# Private key: for GitHub secrets and the Bitwarden backup only. Never commit it.
gpg --armor --export-secret-keys "$FPR" > release-signing-private.asc
```

### Give it to CI

```bash
gh secret set LINUX_GPG_PRIVATE_KEY < release-signing-private.asc
gh secret set LINUX_GPG_PASSPHRASE          # paste the passphrase when asked
rm release-signing-private.asc              # after saving it in Bitwarden (below)
```

(Or GitHub → the repository → Settings → Secrets and variables → Actions → New repository secret.)

### Publish the public key (all three places, so users can cross-check)

1. **This repository:** commit `docs/release-signing-key.asc`.
2. **The website:** copy the same file to `web/public/release-signing-key.asc` (served at `https://awsprofilemanager.shalev396.com/release-signing-key.asc`), and show the fingerprint on the page.
3. **GitHub:** your profile → Settings → SSH and GPG keys → New GPG key → paste the contents of `docs/release-signing-key.asc`. Anyone can then download it from `https://github.com/shalev396.gpg`.

Put the fingerprint in the README too. A user who sees the same fingerprint in three places can trust the key.

### How users verify a download (Linux, macOS; Windows with Gpg4win)

Download the file(s), `SHA256SUMS` and `SHA256SUMS.asc` from the release into one folder, then:

```bash
curl -fsSL https://raw.githubusercontent.com/shalev396/AWSProfileManager/main/docs/release-signing-key.asc | gpg --import && gpg --verify SHA256SUMS.asc SHA256SUMS && sha256sum -c --ignore-missing SHA256SUMS
```

`Good signature from "AWS Profile Manager releases"` plus `OK` for each downloaded file means the files are exactly what CI built. (macOS has no `sha256sum`: use `shasum -a 256 -c --ignore-missing SHA256SUMS`.) The AppImage and `.deb` can also be checked one by one: `gpg --verify AWS-Profile-Manager.AppImage.asc AWS-Profile-Manager.AppImage`.

### Before it expires, or if it leaks

- **Extend** (a month before expiry): `gpg --quick-set-expire "$FPR" 3y`, then export the public key again and re-publish it in all three places, and update the `LINUX_GPG_PRIVATE_KEY` secret with a fresh private export.
- **Leaked or lost:** import the revocation certificate (`gpg --import <FPR>.rev`, see backups below), publish the revoked public key in the same three places, then create a new key as above and announce the new fingerprint.

## 2. Tauri updater key (in-app updates, all platforms)

**What it protects against:** a fake update. Before installing an update, the installed app checks the update's signature against the public key built into the app, and refuses anything else, even a file served from the real GitHub release. The Store build does not use it (the Store updates that build).

**Keep it safe above all else:** installed apps only accept updates signed with this exact key. If you lose it, existing users can no longer update from inside the app; they would have to download a new version by hand.

### Create it (once)

```bash
cd app
npx tauri signer generate -w ~/.tauri/aws-profile-manager.key
```

It asks for a password (save it in Bitwarden) and writes the private key to `~/.tauri/aws-profile-manager.key` and the public key to `~/.tauri/aws-profile-manager.key.pub`.

### Use it

1. Put the public key (contents of the `.pub` file) in `app/src-tauri/tauri.conf.json` → `plugins.updater.pubkey`, with `bundle.createUpdaterArtifacts` set to `true` (both done). Commit.
2. Repository secrets: `TAURI_SIGNING_PRIVATE_KEY` = contents of `~/.tauri/aws-profile-manager.key`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` = its password. The workflow already passes both to the build.
3. Each release then carries `latest.json` and `.sig` files (`.github/scripts/tauri-latest-json.mjs` writes `latest.json` for the renamed release assets); `release.yml` publishes them with the other assets.
4. Local builds without the private key: `npm run tauri build -- --config src-tauri/tauri.no-updater.conf.json`.

## 3. Back up in Bitwarden

Create one secure note per key (attachments for the files):

| Item | GPG release key | Tauri updater key |
| --- | --- | --- |
| Private key | `release-signing-private.asc` (attachment) | `~/.tauri/aws-profile-manager.key` (attachment) |
| Passphrase / password | yes | yes |
| Public key | `docs/release-signing-key.asc` | the `.pub` file / `pubkey` value |
| Revocation certificate | `~/.gnupg/openpgp-revocs.d/<FPR>.rev` (attachment) | none (there is no revocation; keep the key safe) |
| Fingerprint and expiry date | yes | none |

Also keep calendar reminders: one month before the GPG key expires, and (as before) the Apple dates from [apple-renewals.md](apple-renewals.md). After backing up, delete exported private-key files from your disk. The private keys exist in three places only: your machine's keyring, Bitwarden and GitHub secrets.
