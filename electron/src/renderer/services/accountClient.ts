import type {
  AccountFormData,
  AwsLoginUrlEvent,
  SsoDeviceAuthorizationEvent,
} from "../types";

/** Typed facade over `window.electron.accounts` */
export const accountClient = {
  list: () => window.electron.accounts.list(),
  getActive: () => window.electron.accounts.getActive(),
  getForEdit: (accountId: string) => window.electron.accounts.getForEdit(accountId),
  delete: (accountId: string) => window.electron.accounts.delete(accountId),
  switch: (accountId: string) => window.electron.accounts.switch(accountId),
  verify: (accountId: string) => window.electron.accounts.verify(accountId),
  ssoLogin: (accountId: string) => window.electron.accounts.ssoLogin(accountId),
  onSsoDeviceAuthorization: (
    callback: (payload: SsoDeviceAuthorizationEvent) => void,
  ) => window.electron.accounts.onSsoDeviceAuthorization(callback),
  awsLogin: (accountId: string, remote: boolean) =>
    window.electron.accounts.awsLogin(accountId, { remote }),
  awsLoginSubmitCode: (accountId: string, code: string) =>
    window.electron.accounts.awsLoginSubmitCode(accountId, code),
  awsLoginCancel: (accountId: string) =>
    window.electron.accounts.awsLoginCancel(accountId),
  onAwsLoginUrl: (callback: (payload: AwsLoginUrlEvent) => void) =>
    window.electron.accounts.onAwsLoginUrl(callback),
  cliStatus: (force = false) => window.electron.aws.cliStatus(force),
  signOut: (accountId: string) => window.electron.accounts.signOut(accountId),
  signOutAll: () => window.electron.accounts.signOutAll(),

  async create(data: AccountFormData): Promise<{
    success: boolean;
    data?: { id: string };
    error?: string;
  }> {
    if (data.authType === "sso") {
      const { ssoStartUrl, ssoAccountId, ssoRoleName } = data;
      if (
        ssoStartUrl === undefined ||
        ssoAccountId === undefined ||
        ssoRoleName === undefined
      ) {
        return { success: false, error: "Missing SSO fields" };
      }
      return window.electron.accounts.createSso({
        profileName: data.profileName,
        ssoStartUrl,
        ssoAccountId,
        ssoRoleName,
        region: data.region,
        output: data.output,
        ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
        ...(data.ssoRegion !== undefined ? { ssoRegion: data.ssoRegion } : {}),
        ...(data.ssoSessionName !== undefined
          ? { ssoSessionName: data.ssoSessionName }
          : {}),
        ...(data.logoPath !== undefined ? { logoPath: data.logoPath } : {}),
      });
    }
    if (data.authType === "login") {
      return window.electron.accounts.createLogin({
        profileName: data.profileName,
        region: data.region,
        output: data.output,
        ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
        ...(data.logoPath !== undefined ? { logoPath: data.logoPath } : {}),
      });
    }
    return {
      success: false,
      error: "Access keys are no longer supported. Use AWS sign-in or IAM Identity Center.",
    };
  },

  async update(data: AccountFormData): Promise<{ success: boolean; error?: string }> {
    if (!data.id) {
      return { success: false, error: "Missing account id" };
    }
    if (data.authType === "sso") {
      const { ssoStartUrl, ssoAccountId, ssoRoleName } = data;
      if (
        ssoStartUrl === undefined ||
        ssoAccountId === undefined ||
        ssoRoleName === undefined
      ) {
        return { success: false, error: "Missing SSO fields" };
      }
      return window.electron.accounts.updateSso({
        id: data.id,
        ssoStartUrl,
        ssoAccountId,
        ssoRoleName,
        region: data.region,
        output: data.output,
        ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
        ...(data.ssoRegion !== undefined ? { ssoRegion: data.ssoRegion } : {}),
        ...(data.ssoSessionName !== undefined
          ? { ssoSessionName: data.ssoSessionName }
          : {}),
        ...(data.logoPath !== undefined ? { logoPath: data.logoPath } : {}),
      });
    }
    if (data.authType === "login") {
      return window.electron.accounts.updateLogin({
        id: data.id,
        region: data.region,
        output: data.output,
        ...(data.displayName !== undefined ? { displayName: data.displayName } : {}),
        ...(data.logoPath !== undefined ? { logoPath: data.logoPath } : {}),
      });
    }
    return {
      success: false,
      error: "Legacy access-key profiles are read-only. Convert them to AWS sign-in.",
    };
  },
};
