#!/usr/bin/env bash
# Usage: sign-release.sh <assets-dir>
#
# Writes SHA256SUMS over every release asset in <assets-dir> (all platforms). When the
# LINUX_GPG_PRIVATE_KEY secret is set, also writes detached, ASCII-armored GPG signatures:
# SHA256SUMS.asc and one .asc for each AppImage and .deb. See docs/signing-keys.md.
# The key is imported into a throwaway keyring that is deleted on exit.
set -euo pipefail
cd "$1"
rm -f SHA256SUMS ./*.asc

mapfile -t assets < <(find . -maxdepth 1 -type f -printf '%f\n' | LC_ALL=C sort)
[ "${#assets[@]}" -gt 0 ] || { echo "no release assets in $1" >&2; exit 1; }
sha256sum -- "${assets[@]}" > SHA256SUMS
cat SHA256SUMS

if [ -z "${LINUX_GPG_PRIVATE_KEY:-}" ]; then
  echo "::warning::LINUX_GPG_PRIVATE_KEY is not set: SHA256SUMS and the Linux packages are not signed."
  exit 0
fi

GNUPGHOME="$(mktemp -d)"
export GNUPGHOME
trap 'gpgconf --kill gpg-agent 2>/dev/null || true; rm -rf "$GNUPGHOME"' EXIT
printf '%s\n' "$LINUX_GPG_PRIVATE_KEY" | gpg --batch --quiet --import

sign() {
  printf '%s' "${LINUX_GPG_PASSPHRASE:-}" |
    gpg --batch --yes --pinentry-mode loopback --passphrase-fd 0 \
      --armor --detach-sign --output "$1.asc" "$1"
  gpg --batch --verify "$1.asc" "$1"
}

for f in "${assets[@]}"; do
  case "$f" in *.AppImage | *.deb) sign "$f" ;; esac
done
sign SHA256SUMS
