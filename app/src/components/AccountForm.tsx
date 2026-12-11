import React, { useState, useEffect, useRef } from "react";
import { useModal } from "../utils/useModal";
import type { Account, AccountFormData, AuthType } from "../types";
import { AWS_REGIONS } from "../awsRegions";
import { accountClient } from "../services/accountClient";
import { api } from "../services/api";
import AwsCliStatusNotice from "./AwsCliStatusNotice";
import { LINKS, openLink } from "../links";
import { CheckIcon, CrossIcon, GlobeIcon, LinkIcon } from "./Icons";

interface SaveAccountResult { success: boolean; error?: string }

interface AccountFormProps {
  mode: "add" | "edit";
  account?: Account;
  onSave: (data: AccountFormData) => Promise<SaveAccountResult>;
  onCancel: () => void;
}

const PROFILE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function emptyForm(): AccountFormData {
  return {
    profileName: "",
    authType: "login",
    ssoStartUrl: "",
    ssoAccountId: "",
    ssoRoleName: "",
    ssoRegion: "",
    ssoSessionName: "",
    region: "us-east-1",
    output: "json",
    logoPath: "",
    displayName: "",
  };
}

/**
 * Add/edit a profile. Only keyless types exist: AWS sign-in (`aws login`) and IAM Identity
 * Center. There is no field for access keys.
 */
const AccountForm: React.FC<AccountFormProps> = ({
  mode,
  account,
  onSave,
  onCancel,
}) => {
  const [formData, setFormData] = useState(emptyForm());

  useEffect(() => {
    if (mode === "add") {
      setFormData(emptyForm());
      return;
    }
    if (!account?.id) {return;}

    setFormData({
      id: account.id,
      profileName: account.profileName,
      authType: account.authType,
      ssoStartUrl: account.startUrl || "",
      ssoAccountId: account.awsAccountId || "",
      ssoRoleName: account.roleName || "",
      ssoRegion: account.ssoRegion || "",
      ssoSessionName: account.ssoSessionName || "",
      region: account.region || "us-east-1",
      output: account.output || "json",
      logoPath: account.logoPath || "",
      displayName: account.name || "",
    });

    const editAccountId = account.id;
    let cancelled = false;
    void accountClient.getForEdit(editAccountId).then((res) => {
      if (cancelled || !res.success || !res.data) {return;}
      const s = res.data.summary as Account;
      setFormData((prev) => {
        if (prev.id !== editAccountId) {return prev;}
        return {
          ...prev,
          displayName: s.name || prev.displayName || "",
          region: s.region || prev.region,
          output: s.output || prev.output,
          logoPath: s.logoPath || prev.logoPath || "",
          ssoStartUrl: s.startUrl || prev.ssoStartUrl || "",
          ssoAccountId: s.awsAccountId || prev.ssoAccountId || "",
          ssoRoleName: s.roleName || prev.ssoRoleName || "",
          ssoRegion: s.ssoRegion || prev.ssoRegion || "",
          ssoSessionName: s.ssoSessionName || prev.ssoSessionName || "",
        };
      });
    });
    return () => {
      cancelled = true;
    };
  }, [mode, account?.id]);

  const [formError, setFormError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModal(dialogRef, true, onCancel);
  const [submitting, setSubmitting] = useState(false);

  const handleChange = (
    e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>,
  ) => {
    setFormError(null);
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const handleAuthTypeChange = (authType: AuthType) => {
    setFormError(null);
    setFormData((prev) => ({ ...prev, authType }));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!formData.profileName) {
      setFormError("Profile name is required");
      return;
    }

    if (mode === "add" && !PROFILE_NAME_RE.test(formData.profileName)) {
      setFormError(
        "Profile name can only contain letters, numbers, hyphens, and underscores, and must start with a letter or number",
      );
      return;
    }

    if (formData.authType === "login" && formData.profileName === "default") {
      setFormError('"default" is managed by the app when you activate a profile. Pick another name.');
      return;
    }

    if (formData.authType === "sso") {
      if (
        !formData.ssoStartUrl ||
        !formData.ssoAccountId ||
        !formData.ssoRoleName
      ) {
        setFormError("SSO Start URL, Account ID, and Role Name are required");
        return;
      }
    }

    setSubmitting(true);
    try {
      const result = await onSave(formData);
      if (!result.success) {
        setFormError(result.error ?? "Save failed");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<{ ok: boolean; text: string } | null>(null);

  const handleVerify = async () => {
    if (mode !== "edit" || !formData.id) {
      setFormError("Save the account first, then use Test Connection.");
      return;
    }

    setFormError(null);
    setVerifying(true);
    setVerifyResult(null);

    try {
      const result = await accountClient.verify(formData.id);

      if (result.success && result.identity) {
        setVerifyResult({
          ok: true,
          text: `Verified: ${result.identity.arn} (Account: ${result.identity.account})`,
        });
      } else {
        setVerifyResult({ ok: false, text: `Error: ${result.error ?? "unknown error"}` });
      }
    } catch (error: unknown) {
      setVerifyResult({ ok: false, text: `Error: ${(error as Error).message}` });
    } finally {
      setVerifying(false);
    }
  };

  const handleSelectLogo = async () => {
    setFormError(null);
    const result = await api.dialog.selectImageFile();
    if (!result.canceled && result.filePath) {
      setFormData((prev) => ({ ...prev, logoPath: result.filePath ?? "" }));
    }
  };

  const isSso = formData.authType === "sso";
  const isLogin = formData.authType === "login";

  return (
    <div style={styles.overlay}>
      <div
        style={styles.modal}
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-form-title"
        ref={dialogRef}
        tabIndex={-1}
      >
        <div style={styles.header}>
          <h2 id="account-form-title" style={styles.title}>
            {mode === "add" ? "Add Account" : "Edit Account"}
          </h2>
          <button type="button" style={styles.closeButton} onClick={onCancel} aria-label="Close">
            ×
          </button>
        </div>

        <form onSubmit={handleSubmit} style={styles.form}>
          {formError && (
            <div style={styles.formErrorBanner} role="alert">
              {formError}
            </div>
          )}
          <div style={styles.formGroup}>
            <label style={styles.label}>Sign-in method</label>
            <div style={styles.authToggle}>
              <button
                type="button"
                aria-pressed={isLogin}
                style={{
                  ...styles.authToggleBtn,
                  ...(isLogin ? styles.authToggleBtnActive : {}),
                }}
                onClick={() => { handleAuthTypeChange("login"); }}
                disabled={mode === "edit"}
              >
                <span style={styles.authIcon}>
                  <GlobeIcon />
                </span>{" "}
                AWS sign-in
              </button>
              <button
                type="button"
                aria-pressed={isSso}
                style={{
                  ...styles.authToggleBtn,
                  ...(isSso ? styles.authToggleBtnActiveSso : {}),
                }}
                onClick={() => { handleAuthTypeChange("sso"); }}
                disabled={mode === "edit"}
              >
                <span style={styles.authIcon}>
                  <LinkIcon />
                </span>{" "}
                IAM Identity Center (SSO)
              </button>
            </div>
            <small style={styles.hint}>
              Both methods sign in through your browser and give the CLI short-lived
              credentials. Long-lived access keys are not supported.
            </small>
          </div>

          {isLogin && (
            <>
              <AwsCliStatusNotice />
              <div style={styles.infoBox}>
                Uses <code style={styles.code}>aws login</code> with your AWS console
                session. Credentials last 15 minutes and refresh automatically for up to
                12 hours. The IAM user or role needs the AWS managed policy{" "}
                <strong>SignInLocalDevelopmentAccess</strong>.{" "}
                <button
                  type="button"
                  style={styles.linkButton}
                  onClick={() => { openLink(LINKS.awsLoginDocs); }}
                >
                  Learn more
                </button>
              </div>
            </>
          )}

          <div style={styles.formGroup}>
            <label style={styles.label} htmlFor="acct-profileName">
              Profile Name <span style={styles.required}>*</span>
            </label>
            <input
              type="text"
              id="acct-profileName"
              name="profileName"
              value={formData.profileName}
              onChange={handleChange}
              style={styles.input}
              disabled={mode === "edit"}
              placeholder="e.g., production, staging, dev"
            />
            <small style={styles.hint}>
              Letters, numbers, hyphens, and underscores; start with a letter or number
            </small>
          </div>

          <div style={styles.formGroup}>
            <label style={styles.label} htmlFor="acct-displayName">Display Name</label>
            <input
              type="text"
              id="acct-displayName"
              name="displayName"
              value={formData.displayName}
              onChange={handleChange}
              style={styles.input}
              placeholder="Friendly name (optional)"
            />
          </div>

          {isSso && (
            <>
              <div style={styles.formGroup}>
                <label style={styles.label} htmlFor="acct-ssoStartUrl">
                  SSO Start URL <span style={styles.required}>*</span>
                </label>
                <input
                  type="text"
                  id="acct-ssoStartUrl"
                  name="ssoStartUrl"
                  value={formData.ssoStartUrl || ""}
                  onChange={handleChange}
                  style={styles.input}
                  placeholder="https://my-org.awsapps.com/start"
                />
              </div>

              <div style={styles.formGroup}>
                <label style={styles.label} htmlFor="acct-ssoAccountId">
                  SSO Account ID <span style={styles.required}>*</span>
                </label>
                <input
                  type="text"
                  id="acct-ssoAccountId"
                  name="ssoAccountId"
                  value={formData.ssoAccountId || ""}
                  onChange={handleChange}
                  style={styles.input}
                  placeholder="123456789012"
                />
              </div>

              <div style={styles.formGroup}>
                <label style={styles.label} htmlFor="acct-ssoRoleName">
                  SSO Role Name <span style={styles.required}>*</span>
                </label>
                <input
                  type="text"
                  id="acct-ssoRoleName"
                  name="ssoRoleName"
                  value={formData.ssoRoleName || ""}
                  onChange={handleChange}
                  style={styles.input}
                  placeholder="AdministratorAccess"
                />
              </div>

              <div style={styles.formRow}>
                <div style={styles.formGroup}>
                  <label style={styles.label} htmlFor="acct-ssoRegion">SSO Region</label>
                  <select
                    id="acct-ssoRegion"
                    name="ssoRegion"
                    value={formData.ssoRegion || formData.region}
                    onChange={handleChange}
                    style={styles.input}
                  >
                    {AWS_REGIONS.map((r) => (
                      <option key={r.code} value={r.code}>
                        {r.code} — {r.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div style={styles.formGroup}>
                  <label style={styles.label} htmlFor="acct-ssoSessionName">SSO Session Name</label>
                  <input
                    type="text"
                    id="acct-ssoSessionName"
                    name="ssoSessionName"
                    value={formData.ssoSessionName || ""}
                    onChange={handleChange}
                    style={styles.input}
                    placeholder={
                      formData.profileName
                        ? `${formData.profileName}-session`
                        : "auto-generated"
                    }
                  />
                  <small style={styles.hint}>Leave blank to auto-generate</small>
                </div>
              </div>
            </>
          )}

          <div style={styles.formRow}>
            <div style={styles.formGroup}>
              <label style={styles.label} htmlFor="acct-region">
                Region {isLogin && <span style={styles.required}>*</span>}
              </label>
              <select
                id="acct-region"
                name="region"
                value={formData.region}
                onChange={handleChange}
                style={styles.input}
              >
                {AWS_REGIONS.some((r) => r.code === formData.region) ? null : (
                  <option value={formData.region}>{formData.region}</option>
                )}
                {AWS_REGIONS.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.code} — {r.name}
                  </option>
                ))}
              </select>
            </div>

            <div style={styles.formGroup}>
              <label style={styles.label} htmlFor="acct-output">Output</label>
              <select
                id="acct-output"
                name="output"
                value={formData.output}
                onChange={handleChange}
                style={styles.input}
              >
                <option value="json">json</option>
                <option value="text">text</option>
                <option value="table">table</option>
              </select>
            </div>
          </div>

          <div style={styles.formGroup}>
            <label style={styles.label} htmlFor="acct-logoPath">Logo</label>
            <div style={styles.fileInput}>
              <input
                type="text"
                id="acct-logoPath"
                name="logoPath"
                value={formData.logoPath}
                readOnly
                style={styles.input}
                placeholder="Choose an image with Browse (optional)"
              />
              <button
                type="button"
                style={styles.browseButton}
                onClick={handleSelectLogo}
              >
                Browse
              </button>
              {formData.logoPath ? (
                <button
                  type="button"
                  style={styles.browseButton}
                  onClick={() => { setFormData((prev) => ({ ...prev, logoPath: "" })); }}
                >
                  Clear
                </button>
              ) : null}
            </div>
          </div>

          {verifyResult && (
            <div
              style={{
                ...styles.verifyResult,
                ...(verifyResult.ok ? styles.verifySuccess : styles.verifyError),
              }}
            >
              {verifyResult.ok ? <CheckIcon /> : <CrossIcon />} {verifyResult.text}
            </div>
          )}

          <div style={styles.actions}>
            {mode === "edit" && (
              <button
                type="button"
                style={styles.verifyButton}
                onClick={handleVerify}
                disabled={verifying}
              >
                {verifying ? "Verifying..." : "Test Connection"}
              </button>
            )}
            <div style={styles.actionButtons}>
              <button
                type="button"
                style={styles.cancelButton}
                onClick={onCancel}
              >
                Cancel
              </button>
              <button
                type="submit"
                style={styles.saveButton}
                disabled={submitting}
              >
                {submitting
                  ? "Saving…"
                  : mode === "add"
                    ? isLogin
                      ? "Add & sign in"
                      : "Add Account"
                    : "Save Changes"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};

const styles = {
  overlay: {
    position: "fixed",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    background: "rgba(0, 0, 0, 0.5)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 1000,
  } as React.CSSProperties,
  modal: {
    background: "#fff",
    borderRadius: "12px",
    width: "90%",
    maxWidth: "600px",
    maxHeight: "90vh",
    overflow: "auto",
    boxShadow:
      "0 20px 25px -5px rgba(124, 58, 237, 0.15), 0 8px 10px -6px rgba(124, 58, 237, 0.1)",
    border: "1px solid #ede9fe",
  } as React.CSSProperties,
  authToggle: {
    display: "flex",
    gap: "0px",
    borderRadius: "8px",
    overflow: "hidden",
    border: "1px solid #ede9fe",
  } as React.CSSProperties,
  authToggleBtn: {
    flex: 1,
    padding: "10px 16px",
    fontSize: "14px",
    fontWeight: 600,
    cursor: "pointer",
    border: "none",
    background: "#faf5ff",
    color: "#6b7280",
    transition: "all 0.2s",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    gap: "6px",
  } as React.CSSProperties,
  authToggleBtnActive: {
    background: "#7c3aed",
    color: "#fff",
  } as React.CSSProperties,
  authToggleBtnActiveSso: {
    background: "#2563eb",
    color: "#fff",
  } as React.CSSProperties,
  authIcon: {
    fontSize: "16px",
  } as React.CSSProperties,
  infoBox: {
    padding: "10px 12px",
    marginBottom: "20px",
    background: "#faf5ff",
    border: "1px solid #ede9fe",
    borderRadius: "8px",
    fontSize: "13px",
    lineHeight: 1.5,
    color: "#4c1d95",
  } as React.CSSProperties,
  code: {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    fontSize: "12px",
  } as React.CSSProperties,
  linkButton: {
    background: "none",
    border: "none",
    padding: 0,
    color: "#7c3aed",
    textDecoration: "underline",
    cursor: "pointer",
    fontSize: "13px",
  } as React.CSSProperties,
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    padding: "20px 24px",
    borderBottom: "1px solid #ede9fe",
  } as React.CSSProperties,
  title: {
    fontSize: "20px",
    fontWeight: 700,
    color: "#4c1d95",
  } as React.CSSProperties,
  closeButton: {
    background: "none",
    border: "none",
    fontSize: "32px",
    color: "#999",
    cursor: "pointer",
    padding: 0,
    width: "32px",
    height: "32px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
  } as React.CSSProperties,
  form: {
    padding: "24px",
  } as React.CSSProperties,
  formErrorBanner: {
    padding: "12px 14px",
    marginBottom: "16px",
    background: "#fef2f2",
    border: "1px solid #fecaca",
    borderRadius: "8px",
    color: "#991b1b",
    fontSize: "14px",
  } as React.CSSProperties,
  formGroup: {
    marginBottom: "20px",
  } as React.CSSProperties,
  formRow: {
    display: "grid",
    gridTemplateColumns: "1fr 1fr",
    gap: "16px",
  } as React.CSSProperties,
  label: {
    display: "block",
    fontSize: "14px",
    fontWeight: 600,
    color: "#4c1d95",
    marginBottom: "8px",
  } as React.CSSProperties,
  required: {
    color: "#dc2626",
  } as React.CSSProperties,
  input: {
    width: "100%",
    padding: "10px 12px",
    fontSize: "14px",
    border: "1px solid #ede9fe",
    borderRadius: "8px",
    outline: "none",
  } as React.CSSProperties,
  hint: {
    display: "block",
    marginTop: "4px",
    fontSize: "12px",
    color: "#6b7280",
  } as React.CSSProperties,
  fileInput: {
    display: "flex",
    gap: "8px",
  } as React.CSSProperties,
  browseButton: {
    padding: "10px 16px",
    background: "#faf5ff",
    color: "#7c3aed",
    border: "1px solid #ede9fe",
    borderRadius: "8px",
    fontSize: "14px",
    fontWeight: 600,
    cursor: "pointer",
    whiteSpace: "nowrap",
  } as React.CSSProperties,
  verifyResult: {
    padding: "12px",
    borderRadius: "4px",
    fontSize: "13px",
    marginBottom: "20px",
  } as React.CSSProperties,
  verifySuccess: {
    background: "#ede9fe",
    color: "#5b21b6",
    border: "1px solid #a78bfa",
  } as React.CSSProperties,
  verifyError: {
    background: "#fef2f2",
    color: "#dc2626",
    border: "1px solid #fecaca",
  } as React.CSSProperties,
  actions: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "12px",
    marginTop: "24px",
    paddingTop: "20px",
    borderTop: "1px solid #ede9fe",
  } as React.CSSProperties,
  actionButtons: {
    display: "flex",
    gap: "12px",
  } as React.CSSProperties,
  verifyButton: {
    padding: "10px 20px",
    background: "#faf5ff",
    color: "#7c3aed",
    border: "1px solid #a78bfa",
    borderRadius: "8px",
    fontSize: "14px",
    fontWeight: 600,
    cursor: "pointer",
  } as React.CSSProperties,
  cancelButton: {
    padding: "10px 20px",
    background: "#faf5ff",
    color: "#4c1d95",
    border: "1px solid #ede9fe",
    borderRadius: "8px",
    fontSize: "14px",
    fontWeight: 600,
    cursor: "pointer",
  } as React.CSSProperties,
  saveButton: {
    padding: "10px 20px",
    background: "#7c3aed",
    color: "#fff",
    border: "none",
    borderRadius: "8px",
    fontSize: "14px",
    fontWeight: 600,
    cursor: "pointer",
  } as React.CSSProperties,
};

export default AccountForm;
