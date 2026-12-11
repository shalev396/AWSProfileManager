import { useId, useState } from "react";
import { RefreshCw, Palette, Lock, Zap } from "lucide-react";
import {
  installedAppsUrl,
  linuxDownloads,
  macDownload,
  signingKeyFingerprint,
  signingKeyUrl,
  storeLinks,
  verifyDownloadUrl,
  windowsGithubDownload,
  type Platform,
} from "./config";

function detectPlatformFromUserAgent(): Platform | null {
  const userAgent = navigator.userAgent.toLowerCase();
  if (userAgent.includes("mac")) {
    return "mac";
  }
  if (userAgent.includes("win")) {
    return "windows";
  }
  if (userAgent.includes("linux")) {
    return "linux";
  }
  return null;
}

function App() {
  const [detectedPlatform] = useState<Platform | null>(detectPlatformFromUserAgent);
  const store = storeLinks();

  return (
    <div className="app">
      <header>
        <nav className="container">
          <img
            src="/logo.png"
            alt="AWS Profile Manager"
            className="header-logo"
            width={36}
            height={36}
          />
          <h1>AWS Profile Manager</h1>
        </nav>
      </header>

      <main>
        <section className="hero">
          <div className="container">
            <img
              src="/logo.png"
              alt=""
              className="hero-logo"
              aria-hidden
              width={96}
              height={96}
            />
            <h2>Download for your platform</h2>
            <p className="tagline">
              Switch AWS profiles from your system tray—no{" "}
              <code>--profile</code> flags needed.
            </p>
          </div>
        </section>

        <section className="downloads">
          <div className="container">
            <h3>Download for Your Platform</h3>
            <div className="download-cards">
              <div className={`download-card ${detectedPlatform === "mac" ? "detected" : ""}`}>
                <div className="platform-icon">
                  <img src="/apple.svg" alt="" width={80} height={80} aria-hidden />
                </div>
                <h4>macOS</h4>
                <p className="platform-desc">Intel &amp; Apple Silicon</p>
                <a href={macDownload.url} className="download-btn">
                  <span className="btn-text">{macDownload.label}</span>
                </a>
                <p className="compatibility">macOS 10.15+</p>
              </div>

              <div className={`download-card ${detectedPlatform === "windows" ? "detected" : ""}`}>
                <div className="platform-icon">
                  <img src="/windows.svg" alt="" width={80} height={80} aria-hidden />
                </div>
                <h4>Windows</h4>
                {store ? (
                  <>
                    <p className="platform-desc">Microsoft Store, signed by Microsoft</p>
                    <a href={store.install} className="download-btn">
                      <span className="btn-text">Get it from Microsoft Store</span>
                    </a>
                    <p className="secondary-links">
                      <a href={store.page} target="_blank" rel="noopener noreferrer">
                        View in Microsoft Store
                      </a>
                    </p>
                    {detectedPlatform === "windows" && <StoreNotice storePage={store.page} />}
                  </>
                ) : (
                  <>
                    <p className="platform-desc">64-bit</p>
                    <a href={windowsGithubDownload.url} className="download-btn">
                      <span className="btn-text">{windowsGithubDownload.label}</span>
                    </a>
                  </>
                )}
                <p className="compatibility">Windows 10+</p>
              </div>

              <div className={`download-card ${detectedPlatform === "linux" ? "detected" : ""}`}>
                <div className="platform-icon">
                  <img src="/linux.svg" alt="" width={80} height={80} aria-hidden />
                </div>
                <h4>Linux</h4>
                <p className="platform-desc">AppImage or Debian / Ubuntu package</p>
                <div className="download-btn-row">
                  {linuxDownloads.map((file) => (
                    <a key={file.url} href={file.url} className="download-btn">
                      <span className="btn-text">{file.label}</span>
                    </a>
                  ))}
                </div>
                <p className="secondary-links">
                  <a href={verifyDownloadUrl} target="_blank" rel="noopener noreferrer">
                    Verify this download
                  </a>
                  {" · "}
                  <a href={signingKeyUrl} download>
                    Signing key
                  </a>
                </p>
                <p className="fingerprint">
                  Key fingerprint: <code>{signingKeyFingerprint}</code>
                </p>
                <p className="compatibility">Ubuntu 22.04+, Debian 12+, Fedora 38+</p>
              </div>
            </div>
            <p className="downloads-privacy">
              Free and open source. No account, no analytics, no telemetry:{" "}
              <a href="/legal/privacy">Privacy Policy</a>
            </p>
          </div>
        </section>

        <section className="features">
          <div className="container">
            <h3>Features</h3>
            <div className="feature-grid">
              <div className="feature">
                <div className="feature-icon">
                  <RefreshCw size={40} strokeWidth={2} />
                </div>
                <h4>Quick Switching</h4>
                <p>
                  Switch between AWS profiles instantly from your system tray
                </p>
              </div>
              <div className="feature">
                <div className="feature-icon">
                  <Palette size={40} strokeWidth={2} />
                </div>
                <h4>Custom Logos</h4>
                <p>
                  Set custom logos for each account for easy visual
                  identification
                </p>
              </div>
              <div className="feature">
                <div className="feature-icon">
                  <Lock size={40} strokeWidth={2} />
                </div>
                <h4>Secure Storage</h4>
                <p>
                  Uses standard AWS credentials files with automatic backups
                </p>
              </div>
              <div className="feature">
                <div className="feature-icon">
                  <Zap size={40} strokeWidth={2} />
                </div>
                <h4>No CLI Flags</h4>
                <p>
                  No need to use <code>--profile</code> flags with every command
                </p>
              </div>
            </div>
          </div>
        </section>
        <section className="privacy" id="privacy">
          <div className="container">
            <h3>Privacy</h3>
            <p>
              AWS Profile Manager collects no personal data and has no analytics or telemetry.
              Your profiles, settings and logos stay on your computer. The app connects only to
              AWS (to sign you in, through your AWS CLI and AWS&apos;s sign-in pages) and, for
              updates, to GitHub or the Microsoft Store. Sign-in tokens stay in the AWS CLI&apos;s
              own cache, or are encrypted with a key kept in your operating system&apos;s secure
              storage. This
              website uses no cookies or tracking.{" "}
              <a href="/legal/privacy">Read the full privacy policy</a>.
            </p>
          </div>
        </section>
      </main>

      <footer>
        <div className="container">
          <p>&copy; 2026 AWS Profile Manager. Open Source Project.</p>
          <p>
            <a
              href="https://github.com/shalev396/AWSProfileManager"
              target="_blank"
              rel="noopener noreferrer"
            >
              GitHub
            </a>
            {" · "}
            <a
              href="https://github.com/shalev396/AWSProfileManager/issues"
              target="_blank"
              rel="noopener noreferrer"
            >
              Report Issue
            </a>
            {" · "}
            <a href="/legal/privacy">Privacy Policy</a>
          </p>
          <p className="disclaimer">
            Not affiliated with, endorsed by, or sponsored by Amazon Web
            Services (AWS) or Amazon.com, Inc.
          </p>
        </div>
      </footer>
    </div>
  );
}

/**
 * For Windows visitors only, once the Store listing exists: recommends the Store build. The (?)
 * opens on hover, keyboard focus or tap, and closes with Escape.
 */
function StoreNotice({ storePage }: { storePage: string }) {
  const [open, setOpen] = useState(false);
  const popId = useId();
  return (
    <div className="store-notice">
      <span>
        Even though sign-in changed, we recommend Windows users switch to the Microsoft Store
        build for security.
      </span>
      <span
        className={`help ${open ? "open" : ""}`}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setOpen(false);
          }
        }}
      >
        <button
          type="button"
          className="help-btn"
          aria-label="Why switch to the Microsoft Store build?"
          aria-expanded={open}
          aria-controls={popId}
          onClick={() => {
            setOpen((o) => !o);
          }}
        >
          ?
        </button>
        <span id={popId} role="note" className="help-pop">
          Earlier Windows versions were not code-signed, because a certificate costs more than a
          free app&apos;s budget, and the version on GitHub still is not. The Microsoft Store
          build is signed by Microsoft. We recommend uninstalling the current version and
          reinstalling it from the Microsoft Store:
          <span className="help-steps">
            1. <a href={installedAppsUrl}>Open Installed apps</a> (works only on Windows; or go to
            Settings → Apps → Installed apps) and uninstall AWS Profile Manager.
            <br />
            2.{" "}
            <a href={storePage} target="_blank" rel="noopener noreferrer">
              Install it from the Microsoft Store
            </a>
            .
          </span>
        </span>
      </span>
    </div>
  );
}

export default App;
