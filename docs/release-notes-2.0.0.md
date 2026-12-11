# AWS Profile Manager 2.0.0

The same app, rebuilt on Tauri: a much smaller download and a fraction of the memory.

**Upgrading from 1.x**

- 1.x updates itself to 2.0. On Windows the installer closes 1.x, removes it and keeps your data; *Start at login* stays on if you had it on.
- Your profiles, names, logos, active profile and settings are copied over on the first start. The 1.x data is left untouched.
- **AWS sign-in profiles:** nothing to do, you stay signed in.
- **IAM Identity Center profiles:** use **SSO Login** once. Tokens saved by 1.x cannot be read by 2.0.
- **Profiles that still use access keys** stay read-only: convert them to AWS sign-in or remove the key.
- The security notice shows again until you tick *Don't show this again*.
- macOS: if the update does not install by itself, download the `.dmg` and replace the app in Applications.
- Windows: the Microsoft Store build is recommended (signed by Microsoft, updated by the Store). Once it is live, the version from GitHub suggests switching to it.
- Linux: downloads come with `SHA256SUMS` and GPG signatures (see docs/signing-keys.md).
