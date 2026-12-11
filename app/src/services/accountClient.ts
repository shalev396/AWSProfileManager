import { api } from "./api";
import type {
  AccountFormData,
  AwsLoginUrlEvent,
  SsoDeviceAuthorizationEvent,
} from "../types";

/** Typed facade over `api.accounts` */
export const accountClient = {
  list: () => api.accounts.list(),
  getActive: () => api.accounts.getActive(),
  getForEdit: (accountId: string) => api.accounts.getForEdit(accountId),
  delete: (accountId: string) => api.accounts.delete(accountId),
  switch: (accountId: string) => api.accounts.switch(accountId),
  verify: (accountId: string) => api.accounts.verify(accountId),
  ssoLogin: (accountId: string) => api.accounts.ssoLogin(accountId),
  onSsoDeviceAuthorization: (
    callback: (payload: SsoDeviceAuthorizationEvent) => void,
  ) => api.accounts.onSsoDeviceAuthorization(callback),
  awsLogin: (accountId: string, remote: boolean) =>
    api.accounts.awsLogin(accountId, { remote }),
  awsLoginSubmitCode: (accountId: string, code: string) =>
    api.accounts.awsLoginSubmitCode(accountId, code),
  awsLoginCancel: (accountId: string) =>
    api.accounts.awsLoginCancel(accountId),
  onAwsLoginUrl: (callback: (payload: AwsLoginUrlEvent) => void) =>
    api.accounts.onAwsLoginUrl(callback),
  cliStatus: (force = false) => api.aws.cliStatus(force),
  signOut: (accountId: string) => api.accounts.signOut(accountId),
  signOutAll: () => api.accounts.signOutAll(),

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
      return api.accounts.createSso({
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
      return api.accounts.createLogin({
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
      return api.accounts.updateSso({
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
      return api.accounts.updateLogin({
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
