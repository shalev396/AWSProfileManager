const REPO = 'https://github.com/shalev396/AWSProfileManager';

export const PRIVACY_EFFECTIVE_DATE = 'December 11, 2026';

/** The standalone privacy policy at /legal/privacy (also used as the Microsoft Store privacy URL). */
export default function Privacy() {
  return (
    <div className="app">
      <header>
        <nav className="container">
          <a href="/" className="home-link">
            <img
              src="/logo.png"
              alt="AWS Profile Manager"
              className="header-logo"
              width={36}
              height={36}
            />
            <h1>AWS Profile Manager</h1>
          </a>
        </nav>
      </header>

      <main className="policy">
        <div className="container">
          <h2>Privacy Policy</h2>
          <p className="policy-date">Effective {PRIVACY_EFFECTIVE_DATE}</p>

          <p>
            AWS Profile Manager is a free, open-source desktop app for Windows, macOS and Linux
            that manages AWS CLI profiles. This page explains what the app and this website do
            with your information. The short version: <strong>the developer collects nothing</strong>.
            The app has no account, no analytics, no telemetry, no crash reporting and no ads, and
            it never sends anything to the developer. Everything it stores stays on your computer.
          </p>

          <h3>What the app stores on your computer</h3>
          <ul>
            <li>
              <strong>The app data folder</strong>, <code>com.shalev396.aws-profile-manager</code>:
              on Windows <code>%APPDATA%\com.shalev396.aws-profile-manager</code>, on macOS{' '}
              <code>~/Library/Application Support/com.shalev396.aws-profile-manager</code>, on Linux{' '}
              <code>~/.local/share/com.shalev396.aws-profile-manager</code>. (For the Microsoft Store
              build, Windows may keep this folder inside the app&apos;s own package data.) It holds:
              <ul>
                <li>
                  <code>app-data.sqlite</code>: the accounts you add (display name, profile name, AWS
                  account ID, role name, region, output format, and for IAM Identity Center the start
                  URL, SSO region and session name), the app&apos;s settings, and, for IAM Identity
                  Center accounts only, the sign-in tokens in encrypted form.
                </li>
                <li>
                  <code>logos/</code>: copies of the logo images you pick for your accounts.
                </li>
                <li>
                  <code>app-preferences.json</code>: display preferences.
                </li>
              </ul>
            </li>
            <li>
              <strong>An encryption key in your operating system&apos;s secure storage</strong>{' '}
              (Windows Credential Manager, macOS Keychain, or the Secret Service on Linux), under the
              name <code>com.shalev396.aws-profile-manager</code>. It encrypts the IAM Identity Center
              tokens above. The tokens are never shown to the app&apos;s window.
            </li>
            <li>
              <strong>Your AWS CLI files.</strong> The app reads and edits{' '}
              <code>~/.aws/config</code> and <code>~/.aws/credentials</code> (keeping a{' '}
              <code>.bak</code> backup) to add, change or remove the profiles you manage, and to
              set your default profile. When you sign in, the AWS CLI, or the app on its behalf,
              keeps short-lived sign-in tokens in its usual caches,{' '}
              <code>~/.aws/login/cache</code> and <code>~/.aws/sso/cache</code>. Signing out deletes
              them.
            </li>
            <li>
              <strong>Log files</strong> in your operating system&apos;s log folder for the app
              (open them from <em>Settings → Application logs</em>). They record what the app did
              and any errors, and are never uploaded.
            </li>
            <li>
              <strong>Start at login</strong>, if you turn it on: a standard entry in your
              operating system&apos;s startup settings.
            </li>
          </ul>
          <p>
            When you upgrade from version 1.x, the app copies your existing 1.x data from the old
            folder (<code>AWS Profile Manager</code>) into the new one on your computer.
          </p>

          <h3>No long-lived access keys</h3>
          <p>
            The app signs you in only with AWS sign-in (<code>aws login</code>) or IAM Identity
            Center, which give temporary credentials. It never creates or stores AWS access keys.
            Access-key accounts left over from version 1.x are only shown (with the key ID masked)
            so you can remove or convert them; keys you already have in your{' '}
            <code>~/.aws/credentials</code> file stay there until you remove them.
          </p>

          <h3>Network connections the app makes</h3>
          <ul>
            <li>
              <strong>AWS.</strong> To sign you in and check your accounts, the app runs your
              installed AWS CLI (<code>aws login</code>, <code>aws logout</code>,{' '}
              <code>aws sts get-caller-identity</code>) and, for IAM Identity Center, calls AWS
              directly (the IAM Identity Center sign-in and portal services and AWS STS in the region
              you chose). It may also ask AWS IAM how long your sign-in session lasts. Sign-in pages
              open in your browser. These requests go only to Amazon Web Services, with your own
              credentials, and are covered by the{' '}
              <a href="https://aws.amazon.com/privacy/" target="_blank" rel="noopener noreferrer">
                AWS Privacy Notice
              </a>
              .
            </li>
            <li>
              <strong>Updates, GitHub build.</strong> The version downloaded from GitHub or this
              website checks for new versions by downloading a small file from this project&apos;s
              GitHub releases, and downloads the update from GitHub if you install it. Every update
              is verified with the project&apos;s signing key before it is installed. GitHub sees
              these requests like any other download (see the{' '}
              <a
                href="https://docs.github.com/site-policy/privacy-policies/github-general-privacy-statement"
                target="_blank"
                rel="noopener noreferrer"
              >
                GitHub Privacy Statement
              </a>
              ).
            </li>
            <li>
              <strong>Updates, Microsoft Store build.</strong> This version never checks for
              updates itself; the Microsoft Store updates it, under{' '}
              <a
                href="https://privacy.microsoft.com/privacystatement"
                target="_blank"
                rel="noopener noreferrer"
              >
                Microsoft&apos;s Privacy Statement
              </a>
              .
            </li>
            <li>
              <strong>Links you click</strong> (help pages, this website, GitHub, the Microsoft
              Store) open in your browser.
            </li>
          </ul>
          <p>Nothing else: no analytics, telemetry, crash reports or ads, and no developer server.</p>

          <h3>This website</h3>
          <p>
            This website uses no cookies, analytics, trackers or ads, and has no forms. It is
            hosted on Amazon Web Services (Amazon S3 and Amazon CloudFront), which are not set up
            to keep access logs for it. AWS handles the network requests needed to serve the pages
            under the AWS Privacy Notice. The download buttons take you to GitHub or the Microsoft
            Store, which have their own privacy statements.
          </p>

          <h3>Children</h3>
          <p>
            The app is a tool for people who use AWS and is not aimed at children. It collects no
            personal information from anyone, including children.
          </p>

          <h3>Deleting your data</h3>
          <ul>
            <li>
              <strong>Sign out</strong> of an account in the app to delete its sign-in tokens (you
              can also have the app sign out of everything when it quits, in Settings).
            </li>
            <li>
              <strong>Remove an account</strong> in the app to delete it, its logo and its
              profile from your AWS CLI files.
            </li>
            <li>
              <strong>Uninstall</strong> the app, then delete the app data folder and the log
              folder listed above (Settings shows both), and the{' '}
              <code>com.shalev396.aws-profile-manager</code> entry in your operating system&apos;s
              secure storage. Uninstalling the Microsoft Store build also removes its package data.
            </li>
          </ul>
          <p>
            The developer holds no data about you, so there is nothing to request, correct or
            delete on the developer&apos;s side.
          </p>

          <h3>Security</h3>
          <p>
            Sign-in tokens are kept only in the AWS CLI&apos;s own caches or encrypted with a key
            in your operating system&apos;s secure storage. Inside the app, only AWS sign-in, console and
            documentation pages and this project&apos;s own links can be opened. The source code is public on{' '}
            <a href={REPO} target="_blank" rel="noopener noreferrer">
              GitHub
            </a>{' '}
            for anyone to check.
          </p>

          <h3>Changes to this policy</h3>
          <p>
            If the app or the website starts handling data differently, this page will be
            updated with a new effective date before or when that version is released. The
            history of this page is public in the project&apos;s GitHub repository.
          </p>

          <h3>Contact</h3>
          <p>
            Questions about privacy: open an issue on{' '}
            <a href={`${REPO}/issues`} target="_blank" rel="noopener noreferrer">
              GitHub
            </a>
            .
          </p>

          <p className="policy-back">
            <a href="/">← Back to AWS Profile Manager</a>
          </p>
        </div>
      </main>

      <footer>
        <div className="container">
          <p>&copy; 2026 AWS Profile Manager. Open Source Project.</p>
          <p className="disclaimer">
            Not affiliated with, endorsed by, or sponsored by Amazon Web Services (AWS) or
            Amazon.com, Inc.
          </p>
        </div>
      </footer>
    </div>
  );
}
