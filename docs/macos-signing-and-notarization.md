# macOS signing & notarization

All macOS signing and notarization runs in GitHub Actions (`.github/workflows/build-tauri.yml`, macOS job). No local Mac is required to renew credentials or ship a release.

## What expires

| Item | Lifetime | Where to renew |
|---|---|---|
| Apple Developer Program membership | Yearly | developer.apple.com/account → Membership details |
| Apple Developer Program License Agreement | Re-accept whenever Apple publishes a new version | developer.apple.com/account (banner at top) |
| Developer ID Application certificate | Check `notAfter` (see below) | developer.apple.com → Certificates |
| App-specific password | Never expires; revoked when the Apple ID password changes | appleid.apple.com → Sign-In and Security |
| Team ID | Permanent | — |

Symptoms when something lapses:

- Agreement or membership: notarization fails with `HTTP status code: 403. A required agreement is missing or has expired.`
- App-specific password revoked: notarization fails with an authentication error.
- Certificate expired: signing fails, or no valid identity is found.

Apps that were already signed, notarized and stapled keep working after the certificate expires.

## GitHub secrets

| Secret | Value |
|---|---|
| `APPLE_CERTIFICATE` | base64 of the Developer ID Application `.p12` (cert + private key + G2 intermediate) |
| `APPLE_CERTIFICATE_PASSWORD` | password of that `.p12` |
| `APPLE_ID` | Apple ID email of the developer account |
| `APPLE_APP_SPECIFIC_PASSWORD` | app-specific password for notarization |
| `APPLE_TEAM_ID` | your 10-character Team ID |

GitHub secrets can't be read back. Keep the `.p12` and both passwords in a password manager.

## Renewing the certificate (any OS with openssl)

```bash
openssl genrsa -out devid.key 2048
openssl req -new -key devid.key -out devid.csr \
  -subj "/emailAddress=<apple id email>/CN=<your name>/C=<country>"
```

1. developer.apple.com → Certificates → **+** → **Developer ID Application** → **G2 Sub-CA**, upload `devid.csr`, download `developerID_application.cer`. The portal pre-selects "Previous Sub-CA"; every cert issued under it expires 2027-02-01, so pick G2.
2. Build the `.p12`. `-legacy` keeps it importable by macOS `security import`:

   ```bash
   curl -sO https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer
   openssl x509 -inform DER -in developerID_application.cer -out devid.pem
   openssl x509 -inform DER -in DeveloperIDG2CA.cer -out g2ca.pem
   openssl pkcs12 -export -legacy -inkey devid.key -in devid.pem -certfile g2ca.pem \
     -name "Developer ID Application: <your name> (<TEAM_ID>)" -out devid.p12
   openssl x509 -in devid.pem -noout -subject -enddate
   ```

3. Update the secrets:

   ```bash
   base64 < devid.p12 | tr -d '\n' | gh secret set APPLE_CERTIFICATE
   gh secret set APPLE_CERTIFICATE_PASSWORD
   ```

4. Store `devid.p12` and its password in the password manager, then delete `devid.key`, `devid.csr`, `*.pem` and `*.cer`.
5. Don't revoke the old certificate. Revoking a Developer ID certificate can stop already-shipped builds from launching. Let it expire.

## Rotating the app-specific password

appleid.apple.com → Sign-In and Security → App-Specific Passwords → generate a new one → `gh secret set APPLE_APP_SPECIFIC_PASSWORD`. Then revoke the old one.

## Checking credentials (needs Xcode command line tools)

```bash
xcrun notarytool history --apple-id <apple id> --password <app-specific password> --team-id <TEAM_ID>
```

## How CI signs

1. **Import Apple signing certificate** decodes `APPLE_CERTIFICATE` into its own keychain and sets the key partition list (a temporary keychain that is unlocked with the `.p12` password is rejected by macOS 26+). It then sets `APPLE_SIGNING_IDENTITY` for the build.
2. **Build with tauri-action** signs with that keychain identity and notarizes using `APPLE_ID`, `APPLE_PASSWORD` (from the `APPLE_APP_SPECIFIC_PASSWORD` secret) and `APPLE_TEAM_ID`.
3. **Verify macOS signature and notarization** runs `codesign`, `spctl` and `stapler validate` on the built app.

The 2.x app must be signed by the same team as 1.x: the 1.x auto-updater (Squirrel.Mac) refuses an update whose signature does not match the installed app.

## Local signed builds (optional, Mac only)

Install the `.p12` into the login keychain, then in `app/` run `APPLE_SIGNING_IDENTITY="Developer ID Application: <name> (<TEAM_ID>)" APPLE_ID=... APPLE_PASSWORD=<app-specific password> APPLE_TEAM_ID=... npm run tauri build`.

## Reminders

- One month before the membership expires.
- One month before the certificate's `notAfter` date.
- Look at the developer.apple.com banner after each WWDC (June), when Apple usually updates the agreement.
