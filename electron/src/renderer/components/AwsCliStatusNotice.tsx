import React, { useEffect, useState } from "react";
import type { AwsCliStatus } from "../types";
import { accountClient } from "../services/accountClient";
import { LINKS, openLink } from "../links";

/**
 * Shows whether the AWS CLI needed for `aws login` (>= 2.32.0) is installed, with install
 * guidance when it is missing or too old.
 */
const AwsCliStatusNotice: React.FC<{ compact?: boolean }> = ({ compact = false }) => {
  const [status, setStatus] = useState<AwsCliStatus | null>(null);
  const [checking, setChecking] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const check = async (force: boolean) => {
    setChecking(true);
    setError(null);
    try {
      const res = await accountClient.cliStatus(force);
      if (res.success && res.data) {
        setStatus(res.data);
      } else {
        setError(res.error ?? "Could not check the AWS CLI.");
      }
    } finally {
      setChecking(false);
    }
  };

  useEffect(() => {
    void check(false);
  }, []);

  if (checking && !status) {
    return <div style={styles.info}>Checking for the AWS CLI…</div>;
  }
  if (error) {
    return <div style={styles.warn}>{error}</div>;
  }
  if (status?.installed && status.supported) {
    if (compact) {
      return null;
    }
    return (
      <div style={styles.ok}>
        AWS CLI {status.version} found ({status.path}).
      </div>
    );
  }
  return (
    <div style={styles.warn} role="alert">
      <div style={styles.title}>
        {status?.installed
          ? `AWS CLI ${status.version} is too old for AWS sign-in.`
          : "AWS CLI not found."}
      </div>
      <div>
        AWS sign-in runs <code style={styles.code}>aws login</code>, which needs AWS CLI v2{" "}
        <strong>{status?.minVersion ?? "2.32.0"}</strong> or newer. Install or update it, then
        check again.
      </div>
      <div style={styles.row}>
        <button type="button" style={styles.btn} onClick={() => { openLink(LINKS.awsCliInstall); }}>
          Install guide
        </button>
        <button
          type="button"
          style={styles.btnGhost}
          disabled={checking}
          onClick={() => void check(true)}
        >
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
    </div>
  );
};

const base: React.CSSProperties = {
  padding: "10px 12px",
  borderRadius: "8px",
  fontSize: "13px",
  lineHeight: 1.5,
  marginBottom: "16px",
};

const styles: Record<string, React.CSSProperties> = {
  info: { ...base, background: "#f8fafc", border: "1px solid #e2e8f0", color: "#475569" },
  ok: { ...base, background: "#ecfdf5", border: "1px solid #a7f3d0", color: "#065f46" },
  warn: { ...base, background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e" },
  title: { fontWeight: 700, marginBottom: "4px" },
  code: {
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    fontSize: "12px",
  },
  row: { display: "flex", gap: "8px", marginTop: "8px" },
  btn: {
    padding: "6px 12px",
    background: "#92400e",
    color: "#fff",
    border: "none",
    borderRadius: "6px",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
  btnGhost: {
    padding: "6px 12px",
    background: "#fff",
    color: "#92400e",
    border: "1px solid #fde68a",
    borderRadius: "6px",
    fontSize: "12px",
    fontWeight: 600,
    cursor: "pointer",
  },
};

export default AwsCliStatusNotice;
