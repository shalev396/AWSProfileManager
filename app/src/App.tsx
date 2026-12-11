import React, { useState, useEffect, useRef } from "react";
import AppHeader from "./components/AppHeader";
import MainNav, { type MainTab } from "./components/MainNav";
import SettingsPanel from "./components/SettingsPanel";
import AccountList from "./components/AccountList";
import AccountForm from "./components/AccountForm";
import SsoLoginPrompt from "./components/SsoLoginPrompt";
import AwsLoginPrompt from "./components/AwsLoginPrompt";
import SecurityNoticeDialog from "./components/SecurityNoticeDialog";
import type {
  Account,
  AccountFormData,
  LegacyKeyAccount,
  SsoDeviceAuthorizationEvent,
} from "./types";
import { accountClient } from "./services/accountClient";
import { api } from "./services/api";
import { ConfirmHost } from "./components/ConfirmDialog";
import { confirmAction } from "./services/confirm";

function parseAccounts(raw: unknown): Account[] {
  if (!Array.isArray(raw)) {return [];}
  return raw as Account[];
}

const App: React.FC = () => {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [formMode, setFormMode] = useState<"add" | "edit">("add");
  const [editingAccount, setEditingAccount] = useState<Account | undefined>(
    undefined,
  );
  const [loading, setLoading] = useState(true);
  const [dataPaths, setDataPaths] = useState<{
    appDataDir: string;
    awsCredentials: string;
    awsConfig: string;
  } | null>(null);
  const [encryptionOk, setEncryptionOk] = useState(true);
  const [encryptionDebug, setEncryptionDebug] = useState("");
  /** Bumps on each open so AccountForm remounts (avoids stale state / races after delete or re-open). */
  const [formMountKey, setFormMountKey] = useState(0);
  /** Shown after StartDeviceAuthorization — same userCode as in the browser (device flow). */
  const [ssoDevicePrompt, setSsoDevicePrompt] = useState<{
    accountId: string;
    userCode: string;
    verificationUri?: string;
  } | null>(null);
  const [ssoBanner, setSsoBanner] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);
  const [switchNotice, setSwitchNotice] = useState<
    | null
    | { type: "success"; message: string }
    | { type: "error"; message: string }
    | { type: "sso_login"; accountId: string; message: string }
    | { type: "aws_login"; accountId: string; message: string }
  >(null);
  /** `aws login` in progress for an AWS sign-in profile. */
  const [awsLoginPrompt, setAwsLoginPrompt] = useState<{
    accountId: string;
    remote: boolean;
    url: string | null;
    openable: boolean;
  } | null>(null);
  const [legacyAccounts, setLegacyAccounts] = useState<LegacyKeyAccount[]>([]);
  const [securityNoticeOpen, setSecurityNoticeOpen] = useState(false);
  const noticeChecked = useRef(false);
  /** Bumped per sign-in attempt so a cancelled/replaced attempt's result is ignored. */
  const loginAttempt = useRef(0);
  const [launchAtLogin, setLaunchAtLogin] = useState(false);
  const [launchAtLoginOsApplies, setLaunchAtLoginOsApplies] = useState(true);
  /** First run of an installed build: ask in the window (no native message box). */
  const [launchPromptPending, setLaunchPromptPending] = useState(false);
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);
  /** Microsoft Store build: no self-update banner. */
  const [storeBuild, setStoreBuild] = useState(false);
  const [storeLinkOffer, setStoreLinkOffer] = useState(false);
  const [mainTab, setMainTab] = useState<MainTab>("profiles");
  const [signOutOnQuit, setSignOutOnQuit] = useState(false);
  const [noticeDontShow, setNoticeDontShow] = useState(false);
  const [appVersion, setAppVersion] = useState("");
  const [appIconDataUrl, setAppIconDataUrl] = useState<string | null>(null);

  const loadData = async () => {
    try {
      const [
        accountsResult,
        activeResult,
        paths,
        enc,
        launch,
        ver,
        icon,
        notice,
        quitSetting,
      ] = await Promise.all([
        accountClient.list(),
        accountClient.getActive(),
        api.app.getDataPaths(),
        api.app.getEncryptionStatus(),
        api.app.getLaunchAtLogin(),
        api.app.getAppVersion(),
        api.app.getAppIconDataUrl(),
        api.security.getNoticeState(),
        api.settings.getSignOutOnQuit(),
      ]);
      setSignOutOnQuit(quitSetting.data === true);

      if (notice.success && notice.data) {
        setLegacyAccounts(notice.data.legacyAccounts);
        setNoticeDontShow(notice.data.dontShowAgain);
        if (!noticeChecked.current) {
          noticeChecked.current = true;
          if (!notice.data.dontShowAgain) {
            setSecurityNoticeOpen(true);
          }
        }
      }

      if (accountsResult.success) {
        setAccounts(parseAccounts(accountsResult.data));
      }

      if (activeResult.success) {
        setActiveAccountId(activeResult.data ?? null);
      }

      setDataPaths(paths);
      setEncryptionOk(enc.available);
      setEncryptionDebug(enc.debug);
      setLaunchAtLogin(launch.openAtLogin);
      setLaunchAtLoginOsApplies(launch.osControlsApply);
      setLaunchPromptPending(launch.promptPending);
      setAppVersion(ver.version);
      setStoreBuild(ver.store);
      setStoreLinkOffer(ver.storeLink);
      setAppIconDataUrl(icon);
    } catch (error) {
      console.error("Error loading data:", error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadData();
  }, []);

  useEffect(() => {
    const unsubscribe = api.app.onStateChanged(() => {
      void loadData();
    });
    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const unsubscribe = api.app.onUpdateAvailable(({ version }) => {
      setUpdateVersion(version);
    });
    return () => {
      unsubscribe();
    };
  }, []);

  const handleInstallUpdate = async () => {
    setUpdating(true);
    const res = await api.app.installUpdate();
    if (!res.success) {
      setUpdating(false);
      setSsoBanner({ kind: "err", text: res.error ?? "The update could not be installed." });
    }
  };

  useEffect(() => {
    const unsubscribe = accountClient.onSsoDeviceAuthorization(
      (payload: SsoDeviceAuthorizationEvent) => {
        setSsoDevicePrompt({
          accountId: payload.accountId,
          userCode: payload.userCode,
          verificationUri: payload.verificationUri,
        });
      },
    );
    return () => { unsubscribe(); };
  }, []);

  useEffect(() => {
    const unsubscribe = accountClient.onAwsLoginUrl((payload) => {
      setAwsLoginPrompt((prev) =>
        prev?.accountId === payload.accountId
          ? { ...prev, url: payload.url, openable: payload.openable }
          : prev,
      );
    });
    return () => { unsubscribe(); };
  }, []);

  /**
   * Runs `aws login` for an AWS sign-in profile. Remote mode shows the URL and asks for the
   * pasted authorization code. Optionally activates the profile afterwards.
   */
  const handleAwsLogin = async (
    accountId: string,
    opts: { remote?: boolean; switchAfter?: boolean; label?: string } = {},
  ): Promise<void> => {
    const remote = opts.remote === true;
    const acc = accounts.find((a) => a.id === accountId);
    const label = opts.label ?? (acc?.name || acc?.profileName || "profile");
    const attempt = ++loginAttempt.current;
    setSsoBanner(null);
    setAwsLoginPrompt({ accountId, remote, url: null, openable: false });
    try {
      const result = await accountClient.awsLogin(accountId, remote);
      if (attempt !== loginAttempt.current) {
        // Cancelled or replaced by another attempt (e.g. switched to remote mode).
        await loadData();
        return;
      }
      setAwsLoginPrompt(null);
      if (result.success) {
        setSsoBanner({
          kind: "ok",
          text: result.identity
            ? `Signed in: ${label} (${result.identity.arn})`
            : `Signed in: ${label}`,
        });
        await loadData();
        if (opts.switchAfter) {
          const switched = await accountClient.switch(accountId);
          setSwitchNotice(
            switched.success
              ? { type: "success", message: `Switched to ${label}` }
              : { type: "error", message: switched.error ?? "Could not switch profile." },
          );
          await loadData();
        }
      } else {
        setSsoBanner({ kind: "err", text: result.error ?? "Sign-in failed" });
      }
    } catch (error: unknown) {
      if (attempt === loginAttempt.current) {
        setAwsLoginPrompt(null);
        setSsoBanner({ kind: "err", text: (error as Error).message });
      }
    }
  };

  const handleCancelAwsLogin = () => {
    const current = awsLoginPrompt;
    loginAttempt.current++;
    setAwsLoginPrompt(null);
    if (current) {
      void accountClient.awsLoginCancel(current.accountId);
    }
  };

  const handleUseRemoteLogin = () => {
    const current = awsLoginPrompt;
    if (!current) {return;}
    loginAttempt.current++;
    void accountClient.awsLoginCancel(current.accountId).then(() =>
      handleAwsLogin(current.accountId, { remote: true }),
    );
  };

  const handleConvertLegacy = async (
    account: LegacyKeyAccount,
    region: string,
  ): Promise<{ success: boolean; error?: string }> => {
    const res = await api.security.convertLegacy(account.id, region);
    await loadData();
    if (!res.success) {
      return { success: false, error: res.error ?? "Conversion failed" };
    }
    void handleAwsLogin(account.id, { label: account.name || account.profileName });
    return { success: true };
  };

  const handleRemoveLegacy = async (
    account: LegacyKeyAccount,
  ): Promise<{ success: boolean; error?: string }> => {
    const res = await api.security.removeLegacyKeys(account.id);
    await loadData();
    return res.success
      ? { success: true }
      : { success: false, error: res.error ?? "Could not remove keys" };
  };

  const handleCloseSecurityNotice = (dontShowAgain: boolean) => {
    setSecurityNoticeOpen(false);
    setNoticeDontShow(dontShowAgain);
    void api.security.setDontShowAgain(dontShowAgain);
  };

  const handleSignOut = async (accountId: string) => {
    const acc = accounts.find((a) => a.id === accountId);
    const label = acc?.name || acc?.profileName || "profile";
    setSsoBanner(null);
    const res = await accountClient.signOut(accountId);
    setSsoBanner(
      res.success
        ? { kind: "ok", text: `Signed out: ${label}` }
        : { kind: "err", text: res.error ?? "Sign-out failed" },
    );
    await loadData();
  };

  const handleSignOutAll = async () => {
    setSsoBanner(null);
    const res = await accountClient.signOutAll();
    setSsoBanner(
      res.success
        ? { kind: "ok", text: "Signed out of every profile." }
        : { kind: "err", text: `Signed out, with problems:\n${res.error ?? ""}` },
    );
    await loadData();
  };

  const handleSignOutOnQuitChange = async (enabled: boolean) => {
    setSignOutOnQuit(enabled);
    await api.settings.setSignOutOnQuit(enabled);
  };

  const handleAddAccount = () => {
    setFormMode("add");
    setEditingAccount(undefined);
    setFormMountKey((k) => k + 1);
    setShowForm(true);
  };

  const handleEditAccount = (account: Account) => {
    setFormMode("edit");
    setEditingAccount(account);
    setFormMountKey((k) => k + 1);
    setShowForm(true);
  };

  const handleSaveAccount = async (
    data: AccountFormData,
  ): Promise<{ success: boolean; error?: string }> => {
    try {
      if (formMode === "add") {
        const created = await accountClient.create(data);
        if (!created.success) {
          return { success: false, error: created.error ?? "Unknown error" };
        }
        setShowForm(false);
        await loadData();
        if (data.authType === "login" && created.data) {
          // New AWS sign-in profile: go straight to the browser sign-in.
          void handleAwsLogin(created.data.id, {
            label: data.displayName || data.profileName,
          });
        }
        return { success: true };
      }
      const result = await accountClient.update(data);
      if (result.success) {
        setShowForm(false);
        await loadData();
        return { success: true };
      }
      return { success: false, error: result.error ?? "Unknown error" };
    } catch (error: unknown) {
      return { success: false, error: (error as Error).message };
    }
  };

  const handleDeleteAccount = async (accountId: string) => {
    try {
      const result = await accountClient.delete(accountId);

      if (result.success) {
        if (editingAccount?.id === accountId) {
          setShowForm(false);
          setEditingAccount(undefined);
          setFormMode("add");
        }
        await loadData();
      } else {
        console.error("Delete account failed:", result.error);
      }
    } catch (error: unknown) {
      console.error("Delete account failed:", error);
    }
  };

  const handleSetActive = async (account: Account) => {
    setSwitchNotice(null);
    try {
      const result = await accountClient.switch(account.id);
      const label = account.name || account.profileName;

      if (result.success) {
        await loadData();
        const message =
          result.verified && result.identity
            ? `Switched to ${label} — account ${result.identity.account}, ${result.identity.arn}`
            : `Switched to ${label}`;
        setSwitchNotice({ type: "success", message });
      } else if (result.requiresAwsLogin) {
        setSwitchNotice({
          type: "aws_login",
          accountId: account.id,
          message: result.error ?? "Sign in to use this profile.",
        });
      } else if (result.requiresSsoLogin) {
        setSwitchNotice({
          type: "sso_login",
          accountId: account.id,
          message: result.error ?? "SSO login required.",
        });
      } else {
        setSwitchNotice({
          type: "error",
          message: result.error ?? "Could not switch profile.",
        });
      }
    } catch (error: unknown) {
      setSwitchNotice({
        type: "error",
        message: (error as Error).message,
      });
    }
  };

  const handleSsoLogin = async (accountId: string) => {
    const acc = accounts.find((a) => a.id === accountId);
    const label = acc?.name || acc?.profileName || accountId;
    setSsoBanner(null);
    setSsoDevicePrompt(null);
    try {
      const result = await accountClient.ssoLogin(accountId);
      setSsoDevicePrompt(null);
      if (result.success) {
        const unchanged = result.accessExpiryUnchanged === true;
        setSsoBanner({
          kind: "ok",
          text: unchanged
            ? `Signed in: ${label}. “Until” is unchanged because IAM Identity Center reused your current OIDC access token (still valid until that time).`
            : `Signed in: ${label}`,
        });
        await loadData();
      } else {
        setSsoBanner({
          kind: "err",
          text: result.error ?? "SSO login failed",
        });
      }
    } catch (error: unknown) {
      setSsoDevicePrompt(null);
      setSsoBanner({ kind: "err", text: (error as Error).message });
    }
  };

  const handleRefresh = () => {
    void loadData();
  };

  const handleLaunchAtLoginChange = async (enabled: boolean) => {
    setLaunchAtLogin(enabled);
    try {
      const res = await api.app.setLaunchAtLogin(enabled);
      if (!res.success) {
        setSsoBanner({ kind: "err", text: res.error ?? "Start at login could not be changed." });
      }
      const next = await api.app.getLaunchAtLogin();
      setLaunchAtLogin(next.openAtLogin);
      setLaunchAtLoginOsApplies(next.osControlsApply);
    } catch (e) {
      console.error(e);
      const next = await api.app.getLaunchAtLogin();
      setLaunchAtLogin(next.openAtLogin);
    }
  };

  const showAccountGrid = mainTab === "profiles";

  if (loading) {
    return (
      <div style={styles.app}>
        <div style={styles.appShell}>
          <div style={styles.appShellInner}>
            <div style={styles.loading}>Loading…</div>
          </div>
        </div>
      </div>
    );
  }

  const activeAccount =
    activeAccountId !== null
      ? accounts.find((a) => a.id === activeAccountId) ?? null
      : null;

  const activeProfileLabel = activeAccount
    ? activeAccount.name || activeAccount.profileName
    : null;

  return (
    <div style={styles.app}>
      <div style={styles.appShell}>
        <div style={styles.appShellInner}>
          <AppHeader
            iconDataUrl={appIconDataUrl}
            title="AWS Profile Manager"
            subtitle="Switch the default AWS CLI profile with browser sign-in (AWS sign-in or IAM Identity Center). No long-lived keys."
            activeProfileLabel={activeProfileLabel}
          />
          <MainNav value={mainTab} onChange={setMainTab} />

          <main style={styles.main}>
            {launchPromptPending && (
              <div style={styles.switchBannerSso}>
                <div style={styles.switchBannerBody}>
                  <span>
                    Start AWS Profile Manager when you sign in to this computer? It stays in the
                    system tray until you open it. You can change this anytime in Settings.
                  </span>
                  <button
                    type="button"
                    style={styles.switchBannerCta}
                    onClick={() => {
                      setLaunchPromptPending(false);
                      void handleLaunchAtLoginChange(true);
                    }}
                  >
                    Yes
                  </button>
                  <button
                    type="button"
                    style={styles.switchBannerCta}
                    onClick={() => {
                      setLaunchPromptPending(false);
                      void handleLaunchAtLoginChange(false);
                    }}
                  >
                    No
                  </button>
                </div>
              </div>
            )}
            {storeLinkOffer && (
              <div style={styles.switchBannerOk}>
                <div style={styles.switchBannerBody}>
                  <span>AWS Profile Manager is also available in the Microsoft Store.</span>
                  <button
                    type="button"
                    style={styles.switchBannerCta}
                    onClick={() => {
                      setStoreLinkOffer(false);
                      void api.app.answerStoreLink(true);
                    }}
                  >
                    Open the Store
                  </button>
                </div>
                <button
                  type="button"
                  style={styles.ssoBannerDismiss}
                  onClick={() => {
                    setStoreLinkOffer(false);
                    void api.app.answerStoreLink(false);
                  }}
                  aria-label="Dismiss"
                  title="Dismiss"
                >
                  ×
                </button>
              </div>
            )}
            {updateVersion && !storeBuild && (
              <div style={styles.switchBannerOk}>
                <div style={styles.switchBannerBody}>
                  <span>Version {updateVersion} is available.</span>
                  <button
                    type="button"
                    style={styles.switchBannerCta}
                    disabled={updating}
                    onClick={() => void handleInstallUpdate()}
                  >
                    {updating ? "Updating…" : "Restart and update"}
                  </button>
                </div>
                <button
                  type="button"
                  style={styles.ssoBannerDismiss}
                  onClick={() => { setUpdateVersion(null); }}
                  aria-label="Later"
                  title="Later"
                >
                  ×
                </button>
              </div>
            )}
            {!encryptionOk && (
              <div style={styles.encWarning}>
                <strong>Secure storage unavailable.</strong> IAM Identity Center tokens
                cannot be saved safely on this system. {encryptionDebug}
              </div>
            )}
            {ssoBanner && (
              <div
                style={
                  ssoBanner.kind === "ok" ? styles.ssoBannerOk : styles.ssoBannerErr
                }
              >
                {ssoBanner.text}
                <button
                  type="button"
                  style={styles.ssoBannerDismiss}
                  onClick={() => { setSsoBanner(null); }}
                  aria-label="Dismiss"
                >
                  ×
                </button>
              </div>
            )}
            {switchNotice && (
              <div
                style={
                  switchNotice.type === "success"
                    ? styles.switchBannerOk
                    : switchNotice.type === "sso_login" || switchNotice.type === "aws_login"
                      ? styles.switchBannerSso
                      : styles.switchBannerErr
                }
              >
                <div style={styles.switchBannerBody}>
                  <span>{switchNotice.message}</span>
                  {switchNotice.type === "sso_login" && (
                    <button
                      type="button"
                      style={styles.switchBannerCta}
                      onClick={() => {
                        const id = switchNotice.accountId;
                        setSwitchNotice(null);
                        void handleSsoLogin(id);
                      }}
                    >
                      SSO Login
                    </button>
                  )}
                  {switchNotice.type === "aws_login" && (
                    <button
                      type="button"
                      style={styles.switchBannerCta}
                      onClick={() => {
                        const id = switchNotice.accountId;
                        setSwitchNotice(null);
                        void handleAwsLogin(id, { switchAfter: true });
                      }}
                    >
                      Sign in and switch
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  style={styles.ssoBannerDismiss}
                  onClick={() => { setSwitchNotice(null); }}
                  aria-label="Dismiss"
                >
                  ×
                </button>
              </div>
            )}
            {showAccountGrid ? (
              <AccountList
                accounts={accounts}
                activeAccountId={activeAccountId}
                onSetActive={handleSetActive}
                onEdit={handleEditAccount}
                onDelete={handleDeleteAccount}
                onAdd={handleAddAccount}
                onRefresh={handleRefresh}
                onSsoLogin={handleSsoLogin}
                onAwsLogin={(id) => void handleAwsLogin(id)}
                onOpenLegacy={() => { setSecurityNoticeOpen(true); }}
                onSignOut={(id) => void handleSignOut(id)}
                onSignOutAll={() => void handleSignOutAll()}
              />
            ) : null}
            {mainTab === "settings" && dataPaths ? (
              <SettingsPanel
                appDataDir={dataPaths.appDataDir}
                awsConfig={dataPaths.awsConfig}
                launchAtLogin={launchAtLogin}
                launchAtLoginOsApplies={launchAtLoginOsApplies}
                onOpenDataFolder={() => api.app.openDataFolder()}
                onOpenLogFolder={() => api.app.openLogFolder()}
                onLaunchAtLoginChange={(enabled) =>
                  void handleLaunchAtLoginChange(enabled)
                }
                legacyKeyCount={legacyAccounts.length}
                onOpenLegacy={() => { setSecurityNoticeOpen(true); }}
                signOutOnQuit={signOutOnQuit}
                onSignOutOnQuitChange={(enabled) => void handleSignOutOnQuitChange(enabled)}
                onSignOutAll={() => {
                  void confirmAction("Sign out of every profile?").then((ok) => {
  if (ok) {
    void handleSignOutAll();
  }
});
                }}
              />
            ) : null}
            {mainTab === "settings" && !dataPaths ? (
              <div style={styles.settingsLoading}>Loading settings…</div>
            ) : null}
          </main>

          <footer style={styles.statusBar}>
            <span style={styles.statusLeft}>
              {accounts.length} profile{accounts.length === 1 ? "" : "s"} configured
              <span style={styles.disclaimer}>
                {" · "}Not affiliated with AWS or Amazon.com, Inc.
              </span>
            </span>
            <span style={styles.statusRight}>
              {appVersion ? `v${appVersion}` : ""}
            </span>
          </footer>
        </div>
      </div>

      {ssoDevicePrompt && (
        <SsoLoginPrompt
          accountLabel={(() => {
            const row = accounts.find((a) => a.id === ssoDevicePrompt.accountId);
            return row?.name || row?.profileName || ssoDevicePrompt.accountId;
          })()}
          userCode={ssoDevicePrompt.userCode}
          verificationUri={ssoDevicePrompt.verificationUri}
        />
      )}

      {awsLoginPrompt && (
        <AwsLoginPrompt
          key={`${awsLoginPrompt.accountId}-${String(awsLoginPrompt.remote)}`}
          accountLabel={(() => {
            const row = accounts.find((a) => a.id === awsLoginPrompt.accountId);
            return row?.name || row?.profileName || "profile";
          })()}
          remote={awsLoginPrompt.remote}
          url={awsLoginPrompt.url}
          urlOpenable={awsLoginPrompt.openable}
          onSubmitCode={(code) =>
            accountClient.awsLoginSubmitCode(awsLoginPrompt.accountId, code)
          }
          onUseRemote={handleUseRemoteLogin}
          onCancel={handleCancelAwsLogin}
        />
      )}

      <ConfirmHost />

      {securityNoticeOpen && (
        <SecurityNoticeDialog
          legacyAccounts={legacyAccounts}
          onConvert={handleConvertLegacy}
          onRemove={handleRemoveLegacy}
          initialDontShowAgain={noticeDontShow}
          onClose={handleCloseSecurityNotice}
        />
      )}

      {showForm && (
        <AccountForm
          key={`${formMode}-${editingAccount?.id ?? "new"}-${formMountKey}`}
          mode={formMode}
          account={editingAccount}
          onSave={handleSaveAccount}
          onCancel={() => {
            setShowForm(false);
            setEditingAccount(undefined);
            setFormMode("add");
          }}
        />
      )}
    </div>
  );
};

const purple = {
  primary: "#7c3aed",
  bg: "#faf5ff",
  border: "#ede9fe",
  text: "#1f2937",
  muted: "#6b7280",
};

const styles = {
  app: {
    height: "100vh",
    display: "flex",
    flexDirection: "column",
    background: purple.bg,
    boxSizing: "border-box",
  } as React.CSSProperties,
  appShell: {
    flex: 1,
    minHeight: 0,
    width: "100%",
    maxWidth: "min(1520px, calc(100vw - 24px))",
    margin: "0 auto",
    padding: "10px 12px 16px",
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
  } as React.CSSProperties,
  appShellInner: {
    flex: 1,
    minHeight: 0,
    display: "flex",
    flexDirection: "column",
    background: "#fff",
    borderRadius: "14px",
    border: `1px solid ${purple.border}`,
    boxShadow: "0 8px 32px rgba(76, 29, 149, 0.07)",
    overflow: "hidden",
  } as React.CSSProperties,
  main: {
    flex: 1,
    minHeight: 0,
    overflow: "auto",
    background: "#fff",
  } as React.CSSProperties,
  encWarning: {
    margin: "12px 16px 0",
    padding: "12px 16px",
    background: "#fef2f2",
    border: "1px solid #fecaca",
    borderRadius: "8px",
    color: "#991b1b",
    fontSize: "13px",
  } as React.CSSProperties,
  ssoBannerOk: {
    margin: "12px 16px 0",
    padding: "10px 14px",
    background: "#ecfdf5",
    border: "1px solid #a7f3d0",
    borderRadius: "8px",
    color: "#065f46",
    fontSize: "13px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
  } as React.CSSProperties,
  ssoBannerErr: {
    margin: "12px 16px 0",
    padding: "10px 14px",
    background: "#fef2f2",
    border: "1px solid #fecaca",
    borderRadius: "8px",
    color: "#991b1b",
    fontSize: "13px",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
  } as React.CSSProperties,
  ssoBannerDismiss: {
    flexShrink: 0,
    border: "none",
    background: "transparent",
    fontSize: "20px",
    lineHeight: 1,
    cursor: "pointer",
    color: "inherit",
    opacity: 0.7,
    padding: "0 4px",
  } as React.CSSProperties,
  switchBannerOk: {
    margin: "12px 16px 0",
    padding: "10px 14px",
    background: "#ecfdf5",
    border: "1px solid #a7f3d0",
    borderRadius: "8px",
    color: "#065f46",
    fontSize: "13px",
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "12px",
  } as React.CSSProperties,
  switchBannerErr: {
    margin: "12px 16px 0",
    padding: "10px 14px",
    background: "#fef2f2",
    border: "1px solid #fecaca",
    borderRadius: "8px",
    color: "#991b1b",
    fontSize: "13px",
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "12px",
  } as React.CSSProperties,
  switchBannerSso: {
    margin: "12px 16px 0",
    padding: "10px 14px",
    background: "#fffbeb",
    border: "1px solid #fde68a",
    borderRadius: "8px",
    color: "#92400e",
    fontSize: "13px",
    display: "flex",
    alignItems: "flex-start",
    justifyContent: "space-between",
    gap: "12px",
  } as React.CSSProperties,
  switchBannerBody: {
    flex: 1,
    display: "flex",
    flexDirection: "column",
    gap: "10px",
    minWidth: 0,
  } as React.CSSProperties,
  switchBannerCta: {
    alignSelf: "flex-start",
    padding: "6px 14px",
    background: "#2563eb",
    color: "#fff",
    border: "none",
    borderRadius: "6px",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  } as React.CSSProperties,
  statusBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "12px",
    padding: "8px 18px",
    borderTop: `1px solid ${purple.border}`,
    background: "#f9fafb",
    fontSize: "11px",
    color: purple.muted,
  } as React.CSSProperties,
  statusLeft: {
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minWidth: 0,
  } as React.CSSProperties,
  statusRight: {
    flexShrink: 0,
    fontWeight: 600,
    color: "#9ca3af",
  } as React.CSSProperties,
  disclaimer: {
    opacity: 0.6,
    fontWeight: 400,
  } as React.CSSProperties,
  settingsLoading: {
    padding: "32px 20px",
    fontSize: "14px",
    color: purple.muted,
  } as React.CSSProperties,
  loading: {
    flex: 1,
    minHeight: 200,
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    fontSize: "15px",
    color: purple.muted,
  } as React.CSSProperties,
};

export default App;
