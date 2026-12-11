import { useId, useState } from "react";
import { api } from "../services/api";

/**
 * Shown only by the Windows build installed from GitHub (the backend decides): recommends
 * switching to the Microsoft Store build, which Microsoft signs.
 */
export default function StoreRecommendation({ onClose }: { onClose: () => void }) {
  const tipId = useId();
  const [tipOpen, setTipOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: "openStore" | "openInstalledApps" | "dontShowAgain") => {
    const res = await api.app.storeRecommendation(action);
    if (!res.success) {
      setError(res.error ?? "That did not work. Open Windows Settings → Apps → Installed apps.");
      return;
    }
    if (action === "dontShowAgain") {
      onClose();
    }
  };

  return (
    <div style={styles.banner} role="region" aria-label="Microsoft Store recommendation">
      <div style={styles.body}>
        <span>
          Even though sign-in changed, we recommend Windows users switch to the Microsoft Store
          build for security.{" "}
          <span style={styles.tipWrap}>
            <button
              type="button"
              style={styles.tipButton}
              aria-label="Why?"
              aria-describedby={tipId}
              aria-expanded={tipOpen}
              onClick={() => { setTipOpen((o) => !o); }}
              onMouseEnter={() => { setTipOpen(true); }}
              onMouseLeave={() => { setTipOpen(false); }}
              onFocus={() => { setTipOpen(true); }}
              onBlur={() => { setTipOpen(false); }}
              onKeyDown={(e) => { if (e.key === "Escape") {setTipOpen(false);} }}
            >
              ?
            </button>
            <span id={tipId} role="tooltip" style={{ ...styles.tip, display: tipOpen ? "block" : "none" }}>
              Earlier Windows versions were not code-signed, because a certificate costs more than
              a free app&apos;s budget, and the version on GitHub still is not. The Microsoft Store
              build is signed by Microsoft. We recommend uninstalling this version (Settings → Apps
              → Installed apps) and installing it again from the Microsoft Store.
            </span>
          </span>
        </span>
        <div style={styles.actions}>
          <button type="button" style={styles.cta} onClick={() => void run("openStore")}>
            Get it from the Microsoft Store
          </button>
          <button type="button" style={styles.secondary} onClick={() => void run("openInstalledApps")}>
            Open Installed apps
          </button>
          <button type="button" style={styles.link} onClick={onClose}>
            Remind me later
          </button>
          <button type="button" style={styles.link} onClick={() => void run("dontShowAgain")}>
            Don&apos;t show again
          </button>
        </div>
        {error && <span style={styles.error}>{error}</span>}
      </div>
    </div>
  );
}

const styles = {
  banner: {
    margin: "12px 16px 0",
    padding: "10px 14px",
    background: "#eff6ff",
    border: "1px solid #bfdbfe",
    borderRadius: "8px",
    color: "#1e3a8a",
    fontSize: "13px",
  },
  body: { display: "flex", flexDirection: "column", gap: "10px" },
  tipWrap: { position: "relative", display: "inline-block" },
  tipButton: {
    width: "18px",
    height: "18px",
    padding: 0,
    borderRadius: "50%",
    border: "1px solid currentColor",
    background: "transparent",
    color: "inherit",
    fontSize: "11px",
    fontWeight: 700,
    lineHeight: "16px",
    cursor: "help",
  },
  tip: {
    position: "absolute",
    top: "24px",
    left: "-120px",
    zIndex: 10,
    width: "300px",
    padding: "10px 12px",
    background: "#1f2937",
    color: "#fff",
    borderRadius: "6px",
    fontSize: "12px",
    lineHeight: 1.45,
    boxShadow: "0 8px 20px rgba(0,0,0,0.2)",
  },
  actions: { display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" },
  cta: {
    padding: "6px 14px",
    background: "#2563eb",
    color: "#fff",
    border: "none",
    borderRadius: "6px",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
  secondary: {
    padding: "6px 14px",
    background: "#fff",
    color: "#1e3a8a",
    border: "1px solid #bfdbfe",
    borderRadius: "6px",
    fontSize: "13px",
    fontWeight: 600,
    cursor: "pointer",
  },
  link: {
    padding: "6px 4px",
    background: "transparent",
    color: "#1e3a8a",
    border: "none",
    fontSize: "13px",
    textDecoration: "underline",
    cursor: "pointer",
  },
  error: { color: "#b91c1c" },
} satisfies Record<string, React.CSSProperties>;
