import React, { useEffect, useRef, useState } from "react";

import { registerConfirmHost, type ConfirmRequest } from "../services/confirm";
import { useModal } from "../utils/useModal";

/** Mount once (in App). */
export const ConfirmHost: React.FC = () => {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useModal(dialogRef, request !== null, () => {
    request?.resolve(false);
    setRequest(null);
  });

  useEffect(() => {
    return registerConfirmHost((r) => {
      setRequest((prev) => {
        prev?.resolve(false);
        return r;
      });
    });
  }, []);

  if (!request) {
    return null;
  }
  const [title, ...rest] = request.message.split("\n\n");
  const close = (ok: boolean) => {
    request.resolve(ok);
    setRequest(null);
  };

  return (
    <div
      style={styles.backdrop}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="confirm-title"
      ref={dialogRef}
      tabIndex={-1}
    >
      <div style={styles.card}>
        <h2 id="confirm-title" style={styles.title}>
          {title}
        </h2>
        {rest.length > 0 ? <p style={styles.body}>{rest.join("\n\n")}</p> : null}
        <div style={styles.actions}>
          <button type="button" style={styles.cancel} onClick={() => { close(false); }}>
            Cancel
          </button>
          <button
            type="button"
            style={styles.confirm}
            autoFocus
            onClick={() => { close(true); }}
          >
            {request.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
};

const styles: Record<string, React.CSSProperties> = {
  backdrop: {
    position: "fixed",
    inset: 0,
    background: "rgba(15, 23, 42, 0.45)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: 2000,
    padding: "16px",
  },
  card: {
    background: "#fff",
    borderRadius: "12px",
    boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
    maxWidth: "440px",
    width: "100%",
    padding: "20px 22px 16px",
  },
  title: {
    margin: 0,
    fontSize: "16px",
    fontWeight: 700,
    color: "#0f172a",
  },
  body: {
    margin: "10px 0 0",
    fontSize: "13px",
    lineHeight: 1.5,
    color: "#475569",
    whiteSpace: "pre-line",
  },
  actions: {
    display: "flex",
    justifyContent: "flex-end",
    gap: "8px",
    marginTop: "18px",
  },
  cancel: {
    padding: "8px 14px",
    borderRadius: "8px",
    border: "1px solid #cbd5e1",
    background: "#fff",
    color: "#334155",
    fontWeight: 600,
    cursor: "pointer",
  },
  confirm: {
    padding: "8px 14px",
    borderRadius: "8px",
    border: "none",
    background: "#dc2626",
    color: "#fff",
    fontWeight: 600,
    cursor: "pointer",
  },
};
