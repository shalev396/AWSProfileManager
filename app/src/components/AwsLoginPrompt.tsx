import React, { useRef, useState } from "react";
import { useModal } from "../utils/useModal";
import { api } from "../services/api";

interface AwsLoginPromptProps {
  accountLabel: string;
  /** Remote (cross-device) mode: show the URL and ask for the authorization code. */
  remote: boolean;
  url: string | null;
  /** Main only opens allowlisted AWS sign-in hosts. */
  urlOpenable: boolean;
  onSubmitCode: (code: string) => Promise<{ success: boolean; error?: string }>;
  onUseRemote: () => void;
  onCancel: () => void;
}

/** Shown while `aws login` runs for an AWS sign-in profile. */
const AwsLoginPrompt: React.FC<AwsLoginPromptProps> = ({
  accountLabel,
  remote,
  url,
  urlOpenable,
  onSubmitCode,
  onUseRemote,
  onCancel,
}) => {
  const [code, setCode] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModal(dialogRef, true, onCancel);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    const res = await onSubmitCode(code.trim());
    if (res.success) {
      setSubmitted(true);
    } else {
      setError(res.error ?? "Could not submit the code");
    }
  };

  const copy = async () => {
    if (!url) {return;}
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div style={styles.backdrop} role="dialog" aria-modal="true" aria-labelledby="aws-login-title" ref={dialogRef} tabIndex={-1}>
      <div style={styles.card}>
        <h2 id="aws-login-title" style={styles.title}>
          Sign in to AWS
        </h2>
        {!remote ? (
          <>
            <p style={styles.lead}>
              Complete sign-in for <strong>{accountLabel}</strong> in your browser. Sign in to the
              AWS console as usual, then allow access for the AWS CLI.
            </p>
            {url ? (
              <p style={styles.uriHint}>
                If no browser opened:{" "}
                {urlOpenable ? (
                  <button
                    type="button"
                    style={styles.linkButton}
                    onClick={() => void api.app.openExternal(url)}
                  >
                    open the sign-in page
                  </button>
                ) : (
                  <span style={styles.mono}>{url}</span>
                )}
              </p>
            ) : null}
            <p style={styles.waiting}>Waiting for you to finish in the browser…</p>
          </>
        ) : (
          <>
            <p style={styles.lead}>
              Open this URL on any device, sign in to AWS for <strong>{accountLabel}</strong>, then
              paste the authorization code it shows.
            </p>
            {url ? (
              <div style={styles.urlBox}>
                <div style={styles.mono}>{url}</div>
                <div style={styles.row}>
                  <button type="button" style={styles.btnGhost} onClick={() => void copy()}>
                    {copied ? "Copied" : "Copy URL"}
                  </button>
                  {urlOpenable ? (
                    <button
                      type="button"
                      style={styles.btnGhost}
                      onClick={() => void api.app.openExternal(url)}
                    >
                      Open here
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              <p style={styles.waiting}>Starting sign-in…</p>
            )}
            {submitted ? (
              <p style={styles.waiting}>Checking the code…</p>
            ) : (
              <form onSubmit={(e) => void submit(e)} style={styles.form}>
                <label style={styles.label} htmlFor="aws-login-code">
                  Authorization code
                </label>
                <input
                  id="aws-login-code"
                  style={styles.input}
                  value={code}
                  onChange={(e) => { setCode(e.target.value); }}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={!url}
                />
                {error ? <div style={styles.error}>{error}</div> : null}
                <button type="submit" style={styles.btn} disabled={!url || code.trim() === ""}>
                  Submit code
                </button>
              </form>
            )}
          </>
        )}
        <div style={styles.footer}>
          {!remote ? (
            <button type="button" style={styles.linkButton} onClick={onUseRemote}>
              Use another device (paste a code) instead
            </button>
          ) : (
            <span />
          )}
          <button type="button" style={styles.btnGhost} onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
};

const purple = { primary: "#7c3aed", border: "#ede9fe", text: "#1f2937", muted: "#6b7280" };

const styles: Record<string, React.CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(17, 24, 39, 0.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 10001,
    padding: "24px",
  },
  card: {
    background: "#fff",
    borderRadius: "12px",
    border: `1px solid ${purple.border}`,
    boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
    maxWidth: "480px",
    width: "100%",
    padding: "24px 28px",
  },
  title: { margin: "0 0 12px", fontSize: "18px", fontWeight: 700, color: "#4c1d95" },
  lead: { margin: "0 0 16px", fontSize: "14px", lineHeight: 1.5, color: purple.text },
  uriHint: { margin: "0 0 16px", fontSize: "12px", lineHeight: 1.5, color: purple.muted },
  urlBox: {
    background: "#faf5ff",
    border: `1px solid ${purple.border}`,
    borderRadius: "8px",
    padding: "12px",
    marginBottom: "16px",
    wordBreak: "break-all",
  },
  mono: {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    fontSize: "11px",
    userSelect: "all",
  },
  row: { display: "flex", gap: "8px", marginTop: "10px" },
  form: { display: "flex", flexDirection: "column", gap: "8px" },
  label: { fontSize: "13px", fontWeight: 600, color: "#4c1d95" },
  input: {
    padding: "10px 12px",
    fontSize: "13px",
    border: `1px solid ${purple.border}`,
    borderRadius: "8px",
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
  },
  error: { fontSize: "12px", color: "#b91c1c" },
  waiting: { margin: "0 0 8px", fontSize: "13px", color: purple.primary, fontWeight: 600 },
  footer: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: "20px",
    gap: "12px",
  },
  btn: {
    alignSelf: "flex-start",
    padding: "8px 16px",
    background: purple.primary,
    color: "#fff",
    border: "none",
    borderRadius: "8px",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
  btnGhost: {
    padding: "6px 12px",
    background: "#fff",
    color: purple.primary,
    border: `1px solid ${purple.border}`,
    borderRadius: "8px",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
  linkButton: {
    background: "none",
    border: "none",
    padding: 0,
    color: purple.primary,
    textDecoration: "underline",
    cursor: "pointer",
    fontSize: "12px",
  },
};

export default AwsLoginPrompt;
