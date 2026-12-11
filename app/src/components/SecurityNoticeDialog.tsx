import React, { useRef, useState } from "react";
import { useModal } from "../utils/useModal";
import type { LegacyKeyAccount } from "../types";
import { AWS_REGIONS } from "../awsRegions";
import { LINKS, openLink } from "../links";
import AwsCliStatusNotice from "./AwsCliStatusNotice";
import { confirmAction } from "../services/confirm";

interface SecurityNoticeDialogProps {
  legacyAccounts: LegacyKeyAccount[];
  onConvert: (account: LegacyKeyAccount, region: string) => Promise<{ success: boolean; error?: string }>;
  onRemove: (account: LegacyKeyAccount) => Promise<{ success: boolean; error?: string; filesChanged?: string[] }>;
  /** Current "Don't show this again" choice (the only stored state). */
  initialDontShowAgain: boolean;
  /** Close; the checkbox value is persisted by the caller. */
  onClose: (dontShowAgain: boolean) => void;
}

/**
 * Shown on every launch until "Don't show this again" is ticked (and from Settings → Legacy
 * access keys): explains the keyless change in plain words and lets the user convert or remove
 * every legacy access-key profile.
 */
const SecurityNoticeDialog: React.FC<SecurityNoticeDialogProps> = ({
  legacyAccounts,
  onConvert,
  onRemove,
  initialDontShowAgain,
  onClose,
}) => {
  const [dontShowAgain, setDontShowAgain] = useState(initialDontShowAgain);
  const [regions, setRegions] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, { kind: "ok" | "err"; text: string }>>({});

  const dialogRef = useRef<HTMLDivElement>(null);
  useModal(dialogRef, true, () => {
    if (busy === null) {
      onClose(dontShowAgain);
    }
  });

  const regionFor = (a: LegacyKeyAccount) => regions[a.id] ?? a.region;

  const run = async (
    a: LegacyKeyAccount,
    action: "convert" | "remove",
  ) => {
    const what =
      action === "convert"
        ? `Convert "${a.profileName}" to AWS sign-in?\n\nIts access key will be removed from this computer (app database, ~/.aws/credentials and backups), then your browser opens to sign in. The key stays valid in AWS until you deactivate it in the IAM console.`
        : `Remove the access key for "${a.profileName}" from this computer?\n\nThis deletes it from the app database, ~/.aws/credentials (including [default] if it uses the same key) and the .bak backups, and removes the profile from the app. The key stays valid in AWS until you deactivate it in the IAM console.`;
    if (!(await confirmAction(what))) {
      return;
    }
    setBusy(a.id);
    setMessages((m) => Object.fromEntries(Object.entries(m).filter(([k]) => k !== a.id)));
    try {
      const res = action === "convert" ? await onConvert(a, regionFor(a)) : await onRemove(a);
      if (!res.success) {
        setMessages((m) => ({ ...m, [a.id]: { kind: "err", text: res.error ?? "Failed" } }));
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={styles.backdrop} role="dialog" aria-modal="true" aria-labelledby="sec-title" ref={dialogRef} tabIndex={-1}>
      <div style={styles.card}>
        <h2 id="sec-title" style={styles.title}>
          Same app, safer sign-in
        </h2>
        <p style={styles.reassure}>
          Everything works exactly the same as before. There is nothing to worry about.
        </p>
        <p style={styles.lead}>
          <strong>The only change:</strong> instead of a long-lived access key stored on this
          computer, each profile now uses a short-lived token. You sign in once in your browser,
          and the AWS CLI manages and refreshes the token for you automatically.
        </p>
        <p style={styles.lead}>
          <strong>Why:</strong> a stolen laptop or a leaked file no longer gives anyone lasting
          access to your AWS account.
        </p>
        <details style={styles.details}>
          <summary style={styles.summary}>What you need</summary>
          <ul style={styles.bullets}>
            <li>
              AWS CLI 2.32.0 or newer. The IAM user needs the AWS managed policy{" "}
              <strong>SignInLocalDevelopmentAccess</strong>.{" "}
              <button type="button" style={styles.linkButton} onClick={() => { openLink(LINKS.awsLoginDocs); }}>
                AWS docs
              </button>
            </li>
            <li>
              A sign-in lasts up to 12 hours; each card shows how long until you need to sign in
              again. Signing out leaves nothing usable on this computer.
            </li>
          </ul>
        </details>
        <AwsCliStatusNotice compact />

        {legacyAccounts.length > 0 ? (
          <>
            <h3 style={styles.subTitle}>These profiles still use an access key</h3>
            <p style={styles.leadSmall}>
              Convert each one to browser sign-in (it keeps its name and settings), or remove the
              key from this computer.
            </p>
            <ul style={styles.list}>
              {legacyAccounts.map((a) => (
                <li key={a.id} style={styles.item}>
                  <div style={styles.itemHead}>
                    <div>
                      <div style={styles.itemName}>{a.name}</div>
                      <div style={styles.itemMeta}>
                        profile <code style={styles.code}>{a.profileName}</code>
                        {a.accessKeyIdMasked ? (
                          <>
                            {" · key "}
                            <code style={styles.code}>{a.accessKeyIdMasked}</code>
                          </>
                        ) : null}
                        {a.keysOnDisk ? " · in ~/.aws files" : ""}
                        {a.isActive ? " · active" : ""}
                      </div>
                    </div>
                  </div>
                  <div style={styles.actions}>
                    <select
                      aria-label={`Region for ${a.profileName}`}
                      style={styles.select}
                      value={regionFor(a)}
                      onChange={(e) => {
                        const v = e.target.value;
                        setRegions((r) => ({ ...r, [a.id]: v }));
                      }}
                      disabled={busy !== null}
                    >
                      {AWS_REGIONS.some((r) => r.code === regionFor(a)) ? null : (
                        <option value={regionFor(a)}>{regionFor(a)}</option>
                      )}
                      {AWS_REGIONS.map((r) => (
                        <option key={r.code} value={r.code}>
                          {r.code}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      style={styles.btnPrimary}
                      disabled={busy !== null}
                      onClick={() => void run(a, "convert")}
                    >
                      Convert to AWS sign-in
                    </button>
                    <button
                      type="button"
                      style={styles.btnDanger}
                      disabled={busy !== null}
                      onClick={() => void run(a, "remove")}
                    >
                      Remove keys from this computer
                    </button>
                    <button
                      type="button"
                      style={styles.btnGhost}
                      onClick={() => { openLink(LINKS.iamSecurityCredentials); }}
                    >
                      Open AWS console to deactivate the key
                    </button>
                  </div>
                  {busy === a.id ? <div style={styles.info}>Working…</div> : null}
                  {messages[a.id] ? (
                    <div style={messages[a.id]?.kind === "ok" ? styles.info : styles.err}>
                      {messages[a.id]?.text}
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
            <p style={styles.note}>
              Removing a key from this computer does not disable it. Deactivate or delete it in
              the IAM console (Security credentials → Access keys) once nothing else uses it.
            </p>
          </>
        ) : (
          <p style={styles.allClear}>No access keys are stored by this app.</p>
        )}

        <div style={styles.footer}>
          <div style={styles.footLeft}>
            <label style={styles.checkLabel}>
              <input
                type="checkbox"
                checked={dontShowAgain}
                onChange={(e) => { setDontShowAgain(e.target.checked); }}
              />
              Don&apos;t show this again
            </label>
            <span style={styles.footHint}>You can reopen this from Settings → Legacy access keys.</span>
          </div>
          <button
            type="button"
            style={styles.btnPrimary}
            onClick={() => { onClose(dontShowAgain); }}
            disabled={busy !== null}
          >
            {legacyAccounts.length > 0 ? "Close" : "Got it"}
          </button>
        </div>
      </div>
    </div>
  );
};

const purple = { primary: "#7c3aed", border: "#ede9fe", text: "#1f2937", muted: "#6b7280" };

const btn: React.CSSProperties = {
  padding: "6px 12px",
  borderRadius: "8px",
  fontSize: "12px",
  fontWeight: 600,
  cursor: "pointer",
};

const styles: Record<string, React.CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(17, 24, 39, 0.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 9000,
    padding: "24px",
  },
  card: {
    background: "#fff",
    borderRadius: "12px",
    border: `1px solid ${purple.border}`,
    boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
    maxWidth: "720px",
    width: "100%",
    maxHeight: "90vh",
    overflow: "auto",
    padding: "24px 28px",
  },
  title: { margin: "0 0 12px", fontSize: "19px", fontWeight: 700, color: "#4c1d95" },
  subTitle: { margin: "20px 0 10px", fontSize: "15px", fontWeight: 700, color: purple.text },
  lead: { margin: "0 0 12px", fontSize: "14px", lineHeight: 1.55, color: purple.text },
  bullets: { margin: "0 0 16px 18px", fontSize: "13px", lineHeight: 1.55, color: purple.text },
  code: {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    fontSize: "12px",
  },
  list: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: "10px" },
  item: {
    border: "1px solid #fecaca",
    background: "#fff7f7",
    borderRadius: "10px",
    padding: "12px 14px",
  },
  itemHead: { display: "flex", justifyContent: "space-between", gap: "12px" },
  itemName: { fontSize: "14px", fontWeight: 700, color: purple.text },
  itemMeta: { fontSize: "12px", color: purple.muted, marginTop: "2px" },
  actions: { display: "flex", flexWrap: "wrap", gap: "8px", marginTop: "10px", alignItems: "center" },
  select: {
    padding: "6px 8px",
    fontSize: "12px",
    border: `1px solid ${purple.border}`,
    borderRadius: "8px",
  },
  btnPrimary: { ...btn, background: purple.primary, color: "#fff", border: "none" },
  btnDanger: { ...btn, background: "#fff", color: "#dc2626", border: "1px solid #fecaca" },
  btnGhost: { ...btn, background: "#fff", color: purple.primary, border: `1px solid ${purple.border}` },
  linkButton: {
    background: "none",
    border: "none",
    padding: 0,
    color: purple.primary,
    textDecoration: "underline",
    cursor: "pointer",
    fontSize: "13px",
  },
  info: { marginTop: "8px", fontSize: "12px", color: "#065f46" },
  err: { marginTop: "8px", fontSize: "12px", color: "#b91c1c", whiteSpace: "pre-wrap" },
  note: { margin: "14px 0 0", fontSize: "12px", lineHeight: 1.5, color: purple.muted },
  allClear: { margin: "8px 0 0", fontSize: "13px", color: "#065f46" },
  footer: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: "12px",
    marginTop: "20px",
    paddingTop: "16px",
    borderTop: `1px solid ${purple.border}`,
  },
  footHint: { fontSize: "12px", color: purple.muted },
  footLeft: { display: "flex", flexDirection: "column", gap: "4px" },
  checkLabel: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    fontSize: "13px",
    fontWeight: 600,
    color: purple.text,
    cursor: "pointer",
  },
  reassure: {
    margin: "0 0 12px",
    padding: "10px 12px",
    background: "#ecfdf5",
    border: "1px solid #a7f3d0",
    borderRadius: "8px",
    fontSize: "14px",
    fontWeight: 600,
    color: "#065f46",
  },
  leadSmall: { margin: "0 0 10px", fontSize: "13px", lineHeight: 1.5, color: purple.muted },
  details: { margin: "0 0 12px", fontSize: "13px", color: purple.text },
  summary: { cursor: "pointer", fontWeight: 600, marginBottom: "6px" },
};

export default SecurityNoticeDialog;
