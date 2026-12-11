// Stand-in for the Tauri IPC layer so the React UI runs in a plain browser for the
// accessibility tests. Loaded with page.addInitScript before the app; the scenario comes from
// window.__APM_SCENARIO__ (set by an earlier init script).
(() => {
  const scenario = window.__APM_SCENARIO__ || {};
  const callbacks = new Map();
  const listeners = new Map();
  let nextId = 1;
  const now = Date.now();
  const iso = (ms) => new Date(now + ms).toISOString();

  const accounts = scenario.accounts
    ? [
        {
          id: "a-login",
          name: "Production",
          profileName: "prod",
          authType: "login",
          region: "eu-west-1",
          output: "json",
          signedIn: true,
          sessionExpiresAt: iso(6 * 3600e3),
          sessionExpiryEstimated: true,
          sessionDurationSeconds: 43200,
          sessionDurationVerified: false,
          sessionDurationDetail: "AWS default of 12 hours",
          createdAt: iso(-86400e3),
          updatedAt: iso(-86400e3),
        },
        {
          id: "a-login-out",
          name: "Sandbox",
          profileName: "sandbox",
          authType: "login",
          region: "us-east-1",
          output: "json",
          signedIn: false,
          createdAt: iso(-86400e3),
          updatedAt: iso(-86400e3),
        },
        {
          id: "a-sso",
          name: "Staging (SSO)",
          profileName: "staging",
          authType: "sso",
          region: "us-east-1",
          output: "json",
          startUrl: "https://example.awsapps.com/start",
          awsAccountId: "123456789012",
          roleName: "AdministratorAccess",
          ssoRegion: "us-east-1",
          ssoSessionName: "example",
          expiresAt: iso(2 * 3600e3),
          createdAt: iso(-86400e3),
          updatedAt: iso(-86400e3),
        },
        {
          id: "a-legacy",
          name: "Old keys",
          profileName: "old",
          authType: "iam",
          region: "us-east-1",
          output: "json",
          legacy: true,
          createdAt: iso(-86400e3),
          updatedAt: iso(-86400e3),
        },
      ]
    : [];

  const legacyAccounts = scenario.legacy
    ? [
        {
          id: "a-legacy",
          name: "Old keys",
          profileName: "old",
          region: "us-east-1",
          accessKeyIdMasked: "AKIA…WXYZ",
          keysOnDisk: true,
          isActive: false,
        },
      ]
    : [];

  const emit = (event, payload) => {
    for (const [id, l] of listeners) {
      if (l.event === event) {
        const cb = callbacks.get(l.handler);
        if (cb) cb({ event, id, payload });
      }
    }
  };
  const pending = () => new Promise(() => {});

  const handlers = {
    accounts_list: () => ({ success: true, data: accounts }),
    accounts_get_active: () => ({ success: true, data: accounts.length ? "a-login" : null }),
    accounts_get_for_edit: ({ accountId }) => ({
      success: true,
      data: { summary: accounts.find((a) => a.id === accountId) },
    }),
    accounts_aws_login: ({ accountId }) => {
      setTimeout(() => {
        emit("accounts:awsLoginUrl", {
          accountId,
          url: "https://us-east-1.signin.aws.amazon.com/v1/authorize?x=1",
          openable: true,
        });
      }, 50);
      return pending();
    },
    accounts_sso_login: ({ accountId }) => {
      setTimeout(() => {
        emit("accounts:ssoDeviceAuthorization", {
          accountId,
          userCode: "ABCD-EFGH",
          verificationUri: "https://device.sso.us-east-1.amazonaws.com/",
          expiresIn: 600,
        });
      }, 50);
      return pending();
    },
    accounts_switch: () => ({ success: true, requiresSsoLogin: false, requiresAwsLogin: false, verified: true, identity: { account: "123456789012", arn: "arn:aws:iam::123456789012:user/alice" } }),
    app_get_data_paths: () => ({
      appDataDir: "C:\\Users\\alice\\AppData\\Roaming\\com.shalev396.aws-profile-manager",
      logosDir: "C:\\Users\\alice\\AppData\\Roaming\\com.shalev396.aws-profile-manager\\logos",
      awsCredentials: "C:\\Users\\alice\\.aws\\credentials",
      awsConfig: "C:\\Users\\alice\\.aws\\config",
    }),
    app_get_encryption_status: () => ({ available: true, debug: "" }),
    app_get_launch_at_login: () => ({
      openAtLogin: false,
      osControlsApply: false,
      promptPending: scenario.launchPrompt === true,
    }),
    app_get_app_version: () => ({
      version: "2.0.0",
      store: false,
      storeRecommendation: scenario.storeRecommendation === true,
    }),
    app_get_app_icon_data_url: () => null,
    app_get_logo_data_url: () => null,
    security_get_notice_state: () => ({
      success: true,
      data: { dontShowAgain: scenario.notice !== true, legacyAccounts },
    }),
    settings_get_sign_out_on_quit: () => ({ success: true, data: false }),
    aws_cli_status: () => ({
      success: true,
      data: { installed: true, version: "2.32.0", path: "C:\\Program Files\\Amazon\\AWSCLIV2\\aws.exe", supported: true, minVersion: "2.32.0" },
    }),
    "plugin:event|listen": ({ event, handler }) => {
      const id = nextId++;
      listeners.set(id, { event, handler });
      if (event === "app:updateAvailable" && scenario.update) {
        setTimeout(() => { emit(event, { version: "2.0.1" }); }, 50);
      }
      return id;
    },
    "plugin:event|unlisten": ({ eventId }) => {
      listeners.delete(eventId);
      return null;
    },
  };

  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    transformCallback: (cb, once) => {
      const id = nextId++;
      callbacks.set(id, (p) => { if (once) callbacks.delete(id); return cb(p); });
      return id;
    },
    unregisterCallback: (id) => { callbacks.delete(id); },
    invoke: async (cmd, args) => {
      const h = handlers[cmd];
      return h ? h(args || {}) : { success: true };
    },
    convertFileSrc: (p) => p,
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: (_event, id) => { listeners.delete(id); },
  };
})();
