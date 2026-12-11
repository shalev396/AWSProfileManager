import { api } from "./services/api";

/** External links the app opens (all allowlisted in the backend: src-tauri/src/security.rs). */
export const LINKS = {
  awsCliInstall:
    "https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html",
  awsLoginDocs:
    "https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-sign-in.html",
  iamSecurityCredentials:
    "https://console.aws.amazon.com/iam/home#/security_credentials",
} as const;

export function openLink(url: string): void {
  void api.app.openExternal(url);
}
