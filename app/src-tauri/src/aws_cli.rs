//! AWS CLI integration for the keyless "AWS sign-in" account type (`aws login`, CLI >= 2.32.0).
//!
//! SECURITY RULES
//! - The CLI is always started with `std::process::Command` and an argument list. Nothing is
//!   ever passed through a shell, and every user-controlled value is validated first (profile
//!   names with `is_valid_profile_name`, regions with `is_valid_region`).
//! - The process runner is a trait so tests can replace it.
//! - The app never sees AWS credentials here: `aws login` keeps them in the CLI's own cache, and
//!   `sts get-caller-identity` only returns the caller's ARN.

use std::cmp::Ordering;
use std::path::Path;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, Notify};

use crate::Res;

pub const MIN_AWS_CLI_VERSION: &str = "2.32.0";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const SHORT_TIMEOUT: Duration = Duration::from_secs(60);
const VERSION_TIMEOUT: Duration = Duration::from_secs(15);

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/// 1-64 letters, digits, `-` or `_`, starting with a letter or digit so a name can never be
/// parsed as a CLI option (e.g. `--debug`).
pub fn is_valid_profile_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    name.len() <= 64
        && first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// AWS region codes: `us-east-1`, `eu-central-2`, `us-gov-west-1`, `cn-north-1`,
/// `us-iso-east-1`, `us-isob-east-1`, ... (`^[a-z]{2}(-(gov|iso[a-z]?))?-[a-z]+-[0-9]{1,2}$`).
pub fn is_valid_region(region: &str) -> bool {
    let lower = |s: &str| !s.is_empty() && s.chars().all(|c| c.is_ascii_lowercase());
    let number = |s: &str| (1..=2).contains(&s.len()) && s.chars().all(|c| c.is_ascii_digit());
    let parts: Vec<&str> = region.split('-').collect();
    match parts.as_slice() {
        [cc, word, num] => cc.len() == 2 && lower(cc) && lower(word) && number(num),
        [cc, qualifier, word, num] => {
            let qualifier_ok = *qualifier == "gov"
                || *qualifier == "iso"
                || (qualifier.len() == 4 && qualifier.starts_with("iso") && lower(qualifier));
            cc.len() == 2 && lower(cc) && qualifier_ok && lower(word) && number(num)
        }
        _ => false,
    }
}

pub fn assert_profile_name(name: &str) -> Res<()> {
    if is_valid_profile_name(name) {
        Ok(())
    } else {
        Err("Profile name must be 1-64 letters, numbers, hyphens, or underscores, starting with a letter or number".into())
    }
}

pub fn assert_region(region: &str) -> Res<()> {
    if is_valid_region(region) {
        Ok(())
    } else {
        Err("Invalid AWS region (expected something like us-east-1)".into())
    }
}

// ---------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------

/// Extracts `2.32.1` from `aws-cli/2.32.1 Python/3.13.9 Windows/11 exe/AMD64`.
pub fn parse_aws_cli_version(output: &str) -> Option<String> {
    for (idx, _) in output.match_indices("aws-cli/") {
        let rest = &output[idx + "aws-cli/".len()..];
        let mut nums = Vec::new();
        let mut cursor = rest;
        for i in 0..3 {
            let digits: String = cursor.chars().take_while(char::is_ascii_digit).collect();
            if digits.is_empty() {
                break;
            }
            cursor = &cursor[digits.len()..];
            nums.push(digits);
            if i < 2 {
                match cursor.strip_prefix('.') {
                    Some(c) => cursor = c,
                    None => break,
                }
            }
        }
        if nums.len() == 3 {
            return Some(nums.join("."));
        }
    }
    None
}

/// Like JavaScript `parseInt(x, 10) || 0`: leading digits, else 0.
fn leading_int(s: &str) -> u64 {
    let digits: String = s
        .trim_start()
        .chars()
        .take_while(char::is_ascii_digit)
        .collect();
    digits.parse().unwrap_or(0)
}

/// Numeric semver-ish compare. Missing parts count as 0.
pub fn compare_versions(a: &str, b: &str) -> Ordering {
    let pa: Vec<u64> = a.split('.').map(leading_int).collect();
    let pb: Vec<u64> = b.split('.').map(leading_int).collect();
    for i in 0..pa.len().max(pb.len()) {
        let x = pa.get(i).copied().unwrap_or(0);
        let y = pb.get(i).copied().unwrap_or(0);
        match x.cmp(&y) {
            Ordering::Equal => continue,
            other => return other,
        }
    }
    Ordering::Equal
}

pub fn is_supported_aws_cli_version(version: &str) -> bool {
    compare_versions(version, MIN_AWS_CLI_VERSION) != Ordering::Less
}

// ---------------------------------------------------------------------------------------------
// Argument builders (validated; always arrays)
// ---------------------------------------------------------------------------------------------

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

pub fn build_version_args() -> Vec<String> {
    strings(&["--version"])
}

#[derive(Debug, Clone, Default)]
pub struct LoginArgs {
    pub profile: String,
    pub region: String,
    /// Cross-device flow: the CLI prints a URL and reads the authorization code from stdin.
    pub remote: bool,
    /// Fixed localhost callback port (1024-65535).
    pub redirect_port: Option<u32>,
}

pub fn build_login_args(input: &LoginArgs) -> Res<Vec<String>> {
    assert_profile_name(&input.profile)?;
    assert_region(&input.region)?;
    let mut args = strings(&[
        "login",
        "--profile",
        &input.profile,
        "--region",
        &input.region,
    ]);
    if input.remote {
        args.push("--remote".into());
    }
    if let Some(port) = input.redirect_port {
        if !(1024..=65535).contains(&port) {
            return Err("Redirect port must be an integer between 1024 and 65535".into());
        }
        args.push("--redirect-port".into());
        args.push(port.to_string());
    }
    Ok(args)
}

pub fn build_logout_args(profile: &str) -> Res<Vec<String>> {
    assert_profile_name(profile)?;
    Ok(strings(&["logout", "--profile", profile]))
}

pub fn build_logout_all_args() -> Vec<String> {
    strings(&["logout", "--all"])
}

pub fn build_verify_args(profile: &str) -> Res<Vec<String>> {
    assert_profile_name(profile)?;
    Ok(strings(&[
        "sts",
        "get-caller-identity",
        "--profile",
        profile,
        "--output",
        "json",
        "--no-cli-pager",
    ]))
}

/// IAM role names: `[\w+=,.@-]{1,64}`.
pub fn is_valid_role_name(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_+=,.@-".contains(c))
}

/// `iam get-login-profile` without `--user-name` reads the caller's own login profile.
pub fn build_get_login_profile_args(profile: &str) -> Res<Vec<String>> {
    assert_profile_name(profile)?;
    Ok(strings(&[
        "iam",
        "get-login-profile",
        "--profile",
        profile,
        "--output",
        "json",
        "--no-cli-pager",
    ]))
}

pub fn build_get_role_args(profile: &str, role_name: &str) -> Res<Vec<String>> {
    assert_profile_name(profile)?;
    if !is_valid_role_name(role_name) {
        return Err("Invalid IAM role name.".into());
    }
    // `--role-name=<name>` so a name starting with "-" can never be read as an option.
    let role_arg = format!("--role-name={role_name}");
    Ok(strings(&[
        "iam",
        "get-role",
        &role_arg,
        "--profile",
        profile,
        "--output",
        "json",
        "--no-cli-pager",
    ]))
}

/// Environment for CLI children: drop variables that would override the profile we pass (static
/// keys in the environment take precedence for some tools) and disable pagers/prompts.
pub fn build_child_env(base: impl IntoIterator<Item = (String, String)>) -> Vec<(String, String)> {
    const DROP: [&str; 7] = [
        "AWS_PROFILE",
        "AWS_DEFAULT_PROFILE",
        "AWS_ACCESS_KEY_ID",
        "AWS_SECRET_ACCESS_KEY",
        "AWS_SESSION_TOKEN",
        "AWS_CLI_AUTO_PROMPT",
        "AWS_PAGER",
    ];
    let mut env: Vec<(String, String)> = base
        .into_iter()
        .filter(|(k, _)| !DROP.contains(&k.to_ascii_uppercase().as_str()))
        .collect();
    env.push(("AWS_PAGER".into(), String::new()));
    env.push(("AWS_CLI_AUTO_PROMPT".into(), "off".into()));
    env
}

/// Where to look for `aws`: absolute install locations first (GUI apps on macOS do not inherit
/// the shell PATH; on Windows this avoids an `aws.exe` in the current directory), then the bare
/// name resolved through PATH.
pub fn default_aws_candidates() -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(base) = std::env::var(var) {
                out.push(format!("{base}\\Amazon\\AWSCLIV2\\aws.exe"));
            }
        }
        out.push("C:\\Program Files\\Amazon\\AWSCLIV2\\aws.exe".into());
        // Per-user MSI install ("Install just for me"); also covers an app started before the
        // installer ran that still has the old PATH.
        if let Ok(base) = std::env::var("LOCALAPPDATA") {
            out.push(format!("{base}\\Programs\\Amazon\\AWSCLIV2\\aws.exe"));
        }
    } else if cfg!(target_os = "macos") {
        out.push("/usr/local/bin/aws".into());
        out.push("/opt/homebrew/bin/aws".into());
    } else {
        out.push("/usr/local/bin/aws".into());
        out.push("/usr/bin/aws".into());
    }
    out.push("aws".into());
    let mut seen = std::collections::HashSet::new();
    out.retain(|c| seen.insert(c.clone()));
    out
}

/// Remote-mode authorization codes are base64 (`state=...&code=...`); reject anything else.
pub fn is_plausible_auth_code(code: &str) -> bool {
    (8..=4096).contains(&code.len())
        && code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '_' | '-'))
}

fn is_url_char(c: char) -> bool {
    !c.is_whitespace() && !matches!(c, '"' | '\'' | '<' | '>')
}

/// First complete https URL in CLI output: it must be followed by whitespace, so a URL split
/// across output chunks is not reported early.
pub fn find_complete_https_url(text: &str) -> Option<String> {
    for (idx, _) in text.match_indices("https://") {
        let rest = &text[idx..];
        let len: usize = rest
            .chars()
            .take_while(|c| is_url_char(*c))
            .map(char::len_utf8)
            .sum();
        if len > "https://".len() && rest[len..].starts_with(char::is_whitespace) {
            return Some(rest[..len].to_string());
        }
    }
    None
}

// ---------------------------------------------------------------------------------------------
// Process runner
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunResult {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
    /// Set when the process could not be started (e.g. not installed).
    pub spawn_error: Option<String>,
    pub killed: bool,
}

pub type OutputSink = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone, Default)]
pub struct RunOptions {
    pub env: Vec<(String, String)>,
    pub timeout: Option<Duration>,
    /// Called with every stdout/stderr chunk.
    pub on_output: Option<OutputSink>,
}

/// Control over a running process.
pub trait ProcessControl: Send + Sync {
    fn write_stdin(&self, text: &str);
    fn kill(&self);
}

pub struct Running {
    pub result: oneshot::Receiver<RunResult>,
    pub control: Arc<dyn ProcessControl>,
}

pub trait Runner: Send + Sync {
    fn run(&self, file: &str, args: &[String], opts: RunOptions) -> Running;
}

/// Default runner: `std::process::Command` with an argument list (never a shell), driven by
/// tokio so output can be streamed and the process killed.
pub struct SpawnRunner;

struct SpawnControl {
    stdin: mpsc::UnboundedSender<String>,
    kill: Arc<Notify>,
    killed: Arc<AtomicBool>,
}

impl ProcessControl for SpawnControl {
    fn write_stdin(&self, text: &str) {
        let _ = self.stdin.send(text.to_string());
    }

    fn kill(&self) {
        self.killed.store(true, AtomicOrdering::SeqCst);
        self.kill.notify_one();
    }
}

async fn pump<R: tokio::io::AsyncRead + Unpin>(mut reader: R, sink: Option<OutputSink>) -> String {
    let mut all = Vec::new();
    let mut buf = [0u8; 4096];
    loop {
        match reader.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                all.extend_from_slice(&buf[..n]);
                if let Some(sink) = &sink {
                    sink(&String::from_utf8_lossy(&buf[..n]));
                }
            }
        }
    }
    String::from_utf8_lossy(&all).into_owned()
}

impl Runner for SpawnRunner {
    fn run(&self, file: &str, args: &[String], opts: RunOptions) -> Running {
        let (tx, rx) = oneshot::channel();
        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        let kill = Arc::new(Notify::new());
        let killed = Arc::new(AtomicBool::new(false));
        let control = Arc::new(SpawnControl {
            stdin: stdin_tx,
            kill: kill.clone(),
            killed: killed.clone(),
        });

        let mut std_cmd = std::process::Command::new(file);
        std_cmd
            .args(args)
            .env_clear()
            .envs(opts.env.iter().map(|(k, v)| (k, v)))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            std_cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut cmd = tokio::process::Command::from(std_cmd);
        cmd.kill_on_drop(true);

        let child = cmd.spawn();
        tokio::spawn(async move {
            let mut child = match child {
                Ok(c) => c,
                Err(e) => {
                    let code = match e.kind() {
                        std::io::ErrorKind::NotFound => "ENOENT".to_string(),
                        std::io::ErrorKind::PermissionDenied => "EACCES".to_string(),
                        _ => e.to_string(),
                    };
                    let _ = tx.send(RunResult {
                        spawn_error: Some(code),
                        ..RunResult::default()
                    });
                    return;
                }
            };
            if let Some(mut stdin) = child.stdin.take() {
                tokio::spawn(async move {
                    while let Some(text) = stdin_rx.recv().await {
                        // EPIPE if the CLI exits before reading stdin: ignore.
                        if stdin.write_all(text.as_bytes()).await.is_err() {
                            break;
                        }
                        let _ = stdin.flush().await;
                    }
                });
            }
            let out = tokio::spawn(pump(
                child.stdout.take().expect("piped"),
                opts.on_output.clone(),
            ));
            let err = tokio::spawn(pump(
                child.stderr.take().expect("piped"),
                opts.on_output.clone(),
            ));
            let timeout = opts.timeout.unwrap_or(Duration::from_secs(24 * 3600));
            let mut timed_out = false;
            let status = tokio::select! {
                s = child.wait() => s.ok(),
                () = kill.notified() => {
                    let _ = child.start_kill();
                    child.wait().await.ok()
                }
                () = tokio::time::sleep(timeout) => {
                    timed_out = true;
                    let _ = child.start_kill();
                    child.wait().await.ok()
                }
            };
            let stdout = out.await.unwrap_or_default();
            let stderr = err.await.unwrap_or_default();
            let _ = tx.send(RunResult {
                code: status.and_then(|s| s.code()),
                stdout,
                stderr,
                timed_out,
                spawn_error: None,
                killed: killed.load(AtomicOrdering::SeqCst),
            });
        });
        Running {
            result: rx,
            control,
        }
    }
}

async fn finish(running: Running) -> RunResult {
    running.result.await.unwrap_or_else(|_| RunResult {
        spawn_error: Some("process runner stopped".into()),
        ..RunResult::default()
    })
}

fn describe_failure(r: &RunResult, what: &str) -> String {
    if let Some(e) = &r.spawn_error {
        return format!("Could not run the AWS CLI ({e}).");
    }
    if r.timed_out {
        return format!("{what} timed out.");
    }
    let source = if r.stderr.trim().is_empty() {
        r.stdout.trim()
    } else {
        r.stderr.trim()
    };
    let lines: Vec<&str> = source.lines().collect();
    let text = lines[lines.len().saturating_sub(6)..].join("\n");
    let mut msg = if text.is_empty() {
        format!(
            "{what} failed (exit code {}).",
            r.code.map_or_else(|| "null".to_string(), |c| c.to_string())
        )
    } else {
        text.clone()
    };
    let lower = text.to_ascii_lowercase();
    let denied = lower.contains("accessdenied")
        || lower.contains("not authorized")
        || lower.contains("insufficient permission")
        || lower.contains("insufficient_permission")
        || lower.contains("insufficientpermission");
    if denied {
        msg.push_str(
            "\n\nThe IAM principal needs the AWS managed policy SignInLocalDevelopmentAccess \
             (signin:AuthorizeOAuth2Access, signin:CreateOAuth2Token).",
        );
    }
    msg
}

// ---------------------------------------------------------------------------------------------
// High-level CLI wrapper
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AwsCliStatus {
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub supported: Option<bool>,
    pub min_version: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CallerIdentity {
    pub account: String,
    pub arn: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_id: Option<String>,
}

/// Lets the UI cancel `aws login` or feed it the remote-mode authorization code.
#[derive(Clone)]
pub struct LoginControl {
    control: Arc<dyn ProcessControl>,
}

impl LoginControl {
    pub fn submit_code(&self, code: &str) -> Res<()> {
        let c = code.trim();
        if !is_plausible_auth_code(c) {
            return Err("That does not look like an AWS sign-in authorization code.".into());
        }
        self.control.write_stdin(&format!("{c}\n"));
        Ok(())
    }

    pub fn cancel(&self) {
        self.control.kill();
    }
}

type FileExists = Box<dyn Fn(&Path) -> bool + Send + Sync>;

pub struct AwsCli {
    runner: Arc<dyn Runner>,
    candidates: Vec<String>,
    env: Vec<(String, String)>,
    file_exists: FileExists,
    resolved: Mutex<Option<(String, String)>>,
}

impl AwsCli {
    pub fn new(
        runner: Arc<dyn Runner>,
        candidates: Vec<String>,
        env: Vec<(String, String)>,
        file_exists: FileExists,
    ) -> Self {
        Self {
            runner,
            candidates,
            env,
            file_exists,
            resolved: Mutex::new(None),
        }
    }

    pub fn system() -> Self {
        Self::new(
            Arc::new(SpawnRunner),
            default_aws_candidates(),
            build_child_env(std::env::vars()),
            Box::new(|p: &Path| p.is_file()),
        )
    }

    fn status(path: String, version: String) -> AwsCliStatus {
        AwsCliStatus {
            installed: true,
            supported: Some(is_supported_aws_cli_version(&version)),
            version: Some(version),
            path: Some(path),
            min_version: MIN_AWS_CLI_VERSION.into(),
        }
    }

    fn opts(&self, timeout: Duration) -> RunOptions {
        RunOptions {
            env: self.env.clone(),
            timeout: Some(timeout),
            on_output: None,
        }
    }

    /// Finds the AWS CLI and its version. Prefers the first candidate that meets the minimum
    /// version; otherwise reports the newest one found so the UI can say "too old".
    pub async fn detect(&self, force: bool) -> AwsCliStatus {
        if !force {
            if let Some((path, version)) = self.resolved.lock().expect("lock").clone() {
                return Self::status(path, version);
            }
        }
        *self.resolved.lock().expect("lock") = None;
        let mut best: Option<(String, String)> = None;
        for candidate in &self.candidates {
            if Path::new(candidate).is_absolute() && !(self.file_exists)(Path::new(candidate)) {
                continue;
            }
            let r = finish(self.runner.run(
                candidate,
                &build_version_args(),
                self.opts(VERSION_TIMEOUT),
            ))
            .await;
            if r.spawn_error.is_some() || r.code != Some(0) {
                continue;
            }
            let Some(version) = parse_aws_cli_version(&format!("{}\n{}", r.stdout, r.stderr))
            else {
                continue;
            };
            if is_supported_aws_cli_version(&version) {
                best = Some((candidate.clone(), version));
                break;
            }
            let newer = best
                .as_ref()
                .is_none_or(|(_, v)| compare_versions(&version, v) == Ordering::Greater);
            if newer {
                best = Some((candidate.clone(), version));
            }
        }
        match best {
            None => AwsCliStatus {
                installed: false,
                version: None,
                path: None,
                supported: None,
                min_version: MIN_AWS_CLI_VERSION.into(),
            },
            Some((path, version)) => {
                if is_supported_aws_cli_version(&version) {
                    *self.resolved.lock().expect("lock") = Some((path.clone(), version.clone()));
                }
                Self::status(path, version)
            }
        }
    }

    async fn require_supported(&self) -> Res<String> {
        let st = self.detect(false).await;
        if !st.installed {
            return Err(format!(
                "AWS CLI not found. Install AWS CLI v2 ({MIN_AWS_CLI_VERSION} or newer) to use AWS sign-in."
            ));
        }
        if st.supported != Some(true) {
            return Err(format!(
                "AWS CLI {} is too old for \"aws login\". Update to {MIN_AWS_CLI_VERSION} or newer.",
                st.version.unwrap_or_default()
            ));
        }
        Ok(st.path.unwrap_or_default())
    }

    /// `aws login --profile P --region R [--remote]`. In normal mode the CLI opens the browser
    /// and waits for the localhost callback. In remote mode it prints a URL (passed to `on_url`)
    /// and waits for the code on stdin (`LoginControl::submit_code`).
    ///
    /// Returns the control handle and a future that resolves when the CLI exits.
    pub async fn login(
        &self,
        input: &LoginArgs,
        on_url: Option<Arc<dyn Fn(String) + Send + Sync>>,
    ) -> Res<(
        LoginControl,
        impl std::future::Future<Output = Res<()>> + Send + 'static,
    )> {
        let args = build_login_args(input)?;
        let exe = self.require_supported().await?;
        let buffered = Arc::new(Mutex::new((String::new(), false)));
        let sink: OutputSink = Arc::new(move |chunk: &str| {
            let mut state = buffered.lock().expect("lock");
            if state.1 {
                return;
            }
            state.0.push_str(chunk);
            if let Some(url) = find_complete_https_url(&state.0) {
                state.1 = true;
                if let Some(cb) = &on_url {
                    cb(url);
                }
            }
        });
        let running = self.runner.run(
            &exe,
            &args,
            RunOptions {
                env: self.env.clone(),
                timeout: Some(LOGIN_TIMEOUT),
                on_output: Some(sink),
            },
        );
        let control = LoginControl {
            control: running.control.clone(),
        };
        let done = async move {
            let r = finish(running).await;
            if r.killed {
                return Err("Sign-in cancelled.".to_string());
            }
            if r.code != Some(0) {
                return Err(describe_failure(&r, "aws login"));
            }
            Ok(())
        };
        Ok((control, done))
    }

    pub async fn logout(&self, profile: &str) -> Res<()> {
        let args = build_logout_args(profile)?;
        let exe = self.require_supported().await?;
        let r = finish(self.runner.run(&exe, &args, self.opts(SHORT_TIMEOUT))).await;
        if r.code != Some(0) {
            return Err(describe_failure(&r, "aws logout"));
        }
        Ok(())
    }

    pub async fn logout_all(&self) -> Res<()> {
        let exe = self.require_supported().await?;
        let r = finish(
            self.runner
                .run(&exe, &build_logout_all_args(), self.opts(SHORT_TIMEOUT)),
        )
        .await;
        if r.code != Some(0) {
            return Err(describe_failure(&r, "aws logout --all"));
        }
        Ok(())
    }

    pub async fn get_caller_identity(&self, profile: &str) -> Res<CallerIdentity> {
        let args = build_verify_args(profile)?;
        let exe = self.require_supported().await?;
        let r = finish(self.runner.run(&exe, &args, self.opts(SHORT_TIMEOUT))).await;
        if r.code != Some(0) {
            return Err(describe_failure(&r, "aws sts get-caller-identity"));
        }
        let unexpected = || "Unexpected output from aws sts get-caller-identity".to_string();
        let parsed: serde_json::Value =
            serde_json::from_str(&r.stdout).map_err(|_| unexpected())?;
        let account = parsed
            .get("Account")
            .and_then(|v| v.as_str())
            .ok_or_else(unexpected)?;
        let arn = parsed
            .get("Arn")
            .and_then(|v| v.as_str())
            .ok_or_else(unexpected)?;
        Ok(CallerIdentity {
            account: account.into(),
            arn: arn.into(),
            user_id: parsed
                .get("UserId")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        })
    }

    /// Runs a read-only AWS CLI command and returns its parsed JSON output.
    async fn read_json(&self, args: Vec<String>, what: &str) -> Res<serde_json::Value> {
        let exe = self.require_supported().await?;
        let r = finish(self.runner.run(&exe, &args, self.opts(SHORT_TIMEOUT))).await;
        if r.code != Some(0) {
            return Err(describe_failure(&r, what));
        }
        serde_json::from_str(&r.stdout).map_err(|_| format!("Unexpected output from {what}"))
    }
}

impl crate::session_duration::SessionDurationLookup for AwsCli {
    async fn caller_arn(&self, profile: &str) -> Res<String> {
        Ok(self.get_caller_identity(profile).await?.arn)
    }

    async fn own_login_profile(&self, profile: &str) -> Res<serde_json::Value> {
        self.read_json(
            build_get_login_profile_args(profile)?,
            "aws iam get-login-profile",
        )
        .await
    }

    async fn role(&self, profile: &str, role_name: &str) -> Res<serde_json::Value> {
        self.read_json(build_get_role_args(profile, role_name)?, "aws iam get-role")
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::future::Future;
    use std::pin::Pin;

    #[test]
    fn parses_aws_version_output() {
        assert_eq!(
            parse_aws_cli_version("aws-cli/2.32.1 Python/3.13.9 Windows/11 exe/AMD64").as_deref(),
            Some("2.32.1")
        );
        assert_eq!(
            parse_aws_cli_version("aws-cli/1.18.69 Python/2.7.18 Linux/5.4 botocore/1.16.19")
                .as_deref(),
            Some("1.18.69")
        );
        assert_eq!(parse_aws_cli_version("command not found"), None);
        assert_eq!(
            parse_aws_cli_version("aws-cli/2.x aws-cli/2.40.0").as_deref(),
            Some("2.40.0")
        );
    }

    #[test]
    fn compares_versions_numerically() {
        assert_eq!(compare_versions("2.32.0", "2.32.0"), Ordering::Equal);
        assert_eq!(compare_versions("2.31.99", "2.32.0"), Ordering::Less);
        assert_eq!(compare_versions("2.100.0", "2.32.0"), Ordering::Greater);
        assert_eq!(compare_versions("3.0.0", "2.32.0"), Ordering::Greater);
        assert_eq!(compare_versions("2.32", "2.32.0"), Ordering::Equal);
        assert!(is_supported_aws_cli_version("2.32.0"));
        assert!(!is_supported_aws_cli_version("2.31.40"));
        assert!(!is_supported_aws_cli_version("1.40.0"));
    }

    #[test]
    fn builds_plain_argument_arrays() {
        let login = |profile: &str, region: &str, remote: bool, port: Option<u32>| {
            build_login_args(&LoginArgs {
                profile: profile.into(),
                region: region.into(),
                remote,
                redirect_port: port,
            })
        };
        assert_eq!(
            login("dev", "eu-west-1", false, None).unwrap(),
            strings(&["login", "--profile", "dev", "--region", "eu-west-1"])
        );
        assert_eq!(
            login("dev_2", "us-gov-west-1", true, Some(8400)).unwrap(),
            strings(&[
                "login",
                "--profile",
                "dev_2",
                "--region",
                "us-gov-west-1",
                "--remote",
                "--redirect-port",
                "8400"
            ])
        );
        assert_eq!(
            build_logout_args("dev").unwrap(),
            strings(&["logout", "--profile", "dev"])
        );
        assert_eq!(build_logout_all_args(), strings(&["logout", "--all"]));
        assert_eq!(
            build_verify_args("dev").unwrap(),
            strings(&[
                "sts",
                "get-caller-identity",
                "--profile",
                "dev",
                "--output",
                "json",
                "--no-cli-pager"
            ])
        );
    }

    #[test]
    fn rejects_anything_that_could_smuggle_arguments_or_shell_syntax() {
        let long = "x".repeat(65);
        for profile in [
            "",
            "dev prod",
            "dev;calc",
            "--debug",
            "a&b",
            "$(id)",
            long.as_str(),
            "dev\n",
            "-x",
        ] {
            let args = LoginArgs {
                profile: profile.into(),
                region: "us-east-1".into(),
                ..Default::default()
            };
            assert!(
                build_login_args(&args)
                    .unwrap_err()
                    .contains("Profile name"),
                "{profile}"
            );
            assert!(build_logout_args(profile).is_err());
            assert!(build_verify_args(profile).is_err());
        }
        for region in [
            "",
            "us-east-1 --debug",
            "US-EAST-1",
            "us-east",
            "../x",
            "us-east-1;",
            "us-east-123",
            "usa-east-1",
        ] {
            let args = LoginArgs {
                profile: "dev".into(),
                region: region.into(),
                ..Default::default()
            };
            assert!(
                build_login_args(&args).unwrap_err().contains("region"),
                "{region}"
            );
        }
        let bad_port = LoginArgs {
            profile: "dev".into(),
            region: "us-east-1".into(),
            remote: false,
            redirect_port: Some(80),
        };
        assert!(build_login_args(&bad_port).unwrap_err().contains("port"));
        for ok in [
            "us-east-1",
            "eu-central-2",
            "ap-southeast-4",
            "cn-north-1",
            "us-isob-east-1",
            "il-central-1",
            "us-gov-west-1",
            "eu-isoe-west-1",
        ] {
            assert!(is_valid_region(ok), "{ok}");
        }
        assert!(is_valid_profile_name(&"a".repeat(64)));
    }

    #[test]
    fn child_environment_drops_static_credentials_and_profile_overrides() {
        let env = build_child_env(
            [
                ("PATH", "/bin"),
                ("AWS_ACCESS_KEY_ID", "x"),
                ("AWS_SECRET_ACCESS_KEY", "y"),
                ("AWS_SESSION_TOKEN", "z"),
                ("AWS_PROFILE", "p"),
                ("aws_profile", "lower"),
                ("AWS_PAGER", "less"),
            ]
            .map(|(k, v)| (k.to_string(), v.to_string())),
        );
        let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("PATH"), Some("/bin"));
        for k in [
            "AWS_ACCESS_KEY_ID",
            "AWS_SECRET_ACCESS_KEY",
            "AWS_SESSION_TOKEN",
            "AWS_PROFILE",
            "aws_profile",
        ] {
            assert_eq!(get(k), None, "{k}");
        }
        assert_eq!(get("AWS_PAGER"), Some(""));
        assert_eq!(get("AWS_CLI_AUTO_PROMPT"), Some("off"));
    }

    #[test]
    fn finds_only_complete_urls() {
        assert_eq!(
            find_complete_https_url("visit https://a.signin.aws/x?y=1"),
            None
        );
        assert_eq!(
            find_complete_https_url("visit https://a.signin.aws/x?y=1\n").as_deref(),
            Some("https://a.signin.aws/x?y=1")
        );
        assert_eq!(find_complete_https_url("\"https://\" "), None);
    }

    #[test]
    fn accepts_only_plausible_authorization_codes() {
        assert!(is_plausible_auth_code("c3RhdGU9YWJjJmNvZGU9MTIz"));
        assert!(!is_plausible_auth_code("abc def"));
        assert!(!is_plausible_auth_code("$(whoami)xxxx"));
        assert!(!is_plausible_auth_code("short"));
    }

    // -----------------------------------------------------------------------------------------
    // Fake runner
    // -----------------------------------------------------------------------------------------

    #[derive(Debug, Clone, Default)]
    struct Call {
        file: String,
        args: Vec<String>,
    }

    type Script = Arc<
        dyn Fn(Call, OutputSink) -> Pin<Box<dyn Future<Output = RunResult> + Send>> + Send + Sync,
    >;

    struct FakeControl {
        stdin: Arc<Mutex<Vec<String>>>,
        killed: Arc<AtomicBool>,
    }

    impl ProcessControl for FakeControl {
        fn write_stdin(&self, text: &str) {
            self.stdin.lock().unwrap().push(text.to_string());
        }
        fn kill(&self) {
            self.killed.store(true, AtomicOrdering::SeqCst);
        }
    }

    struct FakeRunner {
        script: Script,
        calls: Arc<Mutex<Vec<Call>>>,
        stdin: Arc<Mutex<Vec<String>>>,
    }

    impl Runner for FakeRunner {
        fn run(&self, file: &str, args: &[String], opts: RunOptions) -> Running {
            let call = Call {
                file: file.into(),
                args: args.to_vec(),
            };
            self.calls.lock().unwrap().push(call.clone());
            let killed = Arc::new(AtomicBool::new(false));
            let (tx, rx) = oneshot::channel();
            let sink: OutputSink = opts.on_output.unwrap_or_else(|| Arc::new(|_: &str| {}));
            let fut = (self.script)(call, sink);
            let k = killed.clone();
            tokio::spawn(async move {
                let mut r = fut.await;
                r.killed = k.load(AtomicOrdering::SeqCst);
                let _ = tx.send(r);
            });
            Running {
                result: rx,
                control: Arc::new(FakeControl {
                    stdin: self.stdin.clone(),
                    killed,
                }),
            }
        }
    }

    type Fake = (AwsCli, Arc<Mutex<Vec<Call>>>, Arc<Mutex<Vec<String>>>);

    fn ok(stdout: &str) -> RunResult {
        RunResult {
            code: Some(0),
            stdout: stdout.into(),
            ..Default::default()
        }
    }

    fn fake<F, Fut>(f: F) -> Fake
    where
        F: Fn(Call, OutputSink) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = RunResult> + Send + 'static,
    {
        fake_with(f, vec!["aws".into()])
    }

    fn fake_with<F, Fut>(f: F, candidates: Vec<String>) -> Fake
    where
        F: Fn(Call, OutputSink) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = RunResult> + Send + 'static,
    {
        let calls = Arc::new(Mutex::new(Vec::new()));
        let stdin = Arc::new(Mutex::new(Vec::new()));
        let script: Script = Arc::new(move |c, s| Box::pin(f(c, s)));
        let runner = FakeRunner {
            script,
            calls: calls.clone(),
            stdin: stdin.clone(),
        };
        let cli = AwsCli::new(
            Arc::new(runner),
            candidates,
            vec![],
            Box::new(|_: &Path| true),
        );
        (cli, calls, stdin)
    }

    #[tokio::test]
    async fn reports_a_missing_cli() {
        let (cli, _, _) = fake(|_, _| async {
            RunResult {
                spawn_error: Some("ENOENT".into()),
                ..Default::default()
            }
        });
        let st = cli.detect(false).await;
        assert!(!st.installed);
        assert_eq!(
            serde_json::to_value(&st).unwrap(),
            serde_json::json!({"installed": false, "minVersion": "2.32.0"})
        );
    }

    #[tokio::test]
    async fn reports_a_cli_that_is_too_old_and_refuses_to_log_in() {
        let (cli, _, _) =
            fake(|_, _| async { ok("aws-cli/2.15.0 Python/3.11.6 Linux/6 exe/x86_64\n") });
        let st = cli.detect(false).await;
        assert!(st.installed);
        assert_eq!(st.supported, Some(false));
        let args = LoginArgs {
            profile: "dev".into(),
            region: "us-east-1".into(),
            ..Default::default()
        };
        let err = cli.login(&args, None).await.err().unwrap();
        assert!(err.contains("too old"));
    }

    #[tokio::test]
    async fn prefers_the_first_candidate_that_meets_the_minimum_version() {
        let (cli, _, _) = fake_with(
            |call, _| async move {
                ok(if call.file == "/old/aws" {
                    "aws-cli/2.10.0 x"
                } else {
                    "aws-cli/2.33.4 x"
                })
            },
            vec!["/old/aws".into(), "/new/aws".into()],
        );
        let st = cli.detect(false).await;
        assert_eq!(st.supported, Some(true));
        assert_eq!(st.path.as_deref(), Some("/new/aws"));
    }

    #[tokio::test]
    async fn runs_aws_login_with_an_argument_array_and_forwards_the_remote_code() {
        let gate = Arc::new(Notify::new());
        let g = gate.clone();
        let (cli, calls, stdin) = fake(move |call, emit| {
            let g = g.clone();
            async move {
                if call.args[0] == "--version" {
                    return ok("aws-cli/2.32.3 Python/3.13 Darwin/24 exe/arm64");
                }
                emit("Browser will not be automatically opened.\nPlease visit the following URL:\n\nhttps://us-east-1.signin.aws.amazon.com/v1/authorize?x=1&y=2\n");
                g.notified().await;
                ok("")
            }
        });
        let urls = Arc::new(Mutex::new(Vec::<String>::new()));
        let u = urls.clone();
        let args = LoginArgs {
            profile: "dev".into(),
            region: "eu-west-1".into(),
            remote: true,
            redirect_port: None,
        };
        let (control, done) = cli
            .login(
                &args,
                Some(Arc::new(move |url| u.lock().unwrap().push(url))),
            )
            .await
            .unwrap();
        for _ in 0..50 {
            if !urls.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(
            *urls.lock().unwrap(),
            vec!["https://us-east-1.signin.aws.amazon.com/v1/authorize?x=1&y=2".to_string()]
        );
        let login_call = calls
            .lock()
            .unwrap()
            .iter()
            .find(|c| c.args[0] == "login")
            .cloned()
            .unwrap();
        assert_eq!(login_call.file, "aws");
        assert_eq!(
            login_call.args,
            strings(&[
                "login",
                "--profile",
                "dev",
                "--region",
                "eu-west-1",
                "--remote"
            ])
        );
        assert!(control
            .submit_code("not a code; rm -rf /")
            .unwrap_err()
            .contains("authorization code"));
        control.submit_code("  c3RhdGU9YWJjJmNvZGU9MTIz  ").unwrap();
        assert_eq!(
            *stdin.lock().unwrap(),
            vec!["c3RhdGU9YWJjJmNvZGU9MTIz\n".to_string()]
        );
        gate.notify_one();
        done.await.unwrap();
    }

    #[tokio::test]
    async fn cancelling_aws_login_reports_cancelled() {
        let gate = Arc::new(Notify::new());
        let g = gate.clone();
        let (cli, _, _) = fake(move |call, _| {
            let g = g.clone();
            async move {
                if call.args[0] == "--version" {
                    return ok("aws-cli/2.32.0 x");
                }
                g.notified().await;
                RunResult {
                    code: None,
                    ..Default::default()
                }
            }
        });
        let args = LoginArgs {
            profile: "dev".into(),
            region: "us-east-1".into(),
            ..Default::default()
        };
        let (control, done) = cli.login(&args, None).await.unwrap();
        control.cancel();
        gate.notify_one();
        assert_eq!(done.await.unwrap_err(), "Sign-in cancelled.");
    }

    #[tokio::test]
    async fn adds_the_iam_policy_hint_when_sign_in_is_denied() {
        let (cli, _, _) = fake(|call, _| async move {
            if call.args[0] == "--version" {
                ok("aws-cli/2.32.0 x")
            } else {
                RunResult {
                    code: Some(255),
                    stderr: "An error occurred (AccessDeniedException): INSUFFICIENT_PERMISSIONS"
                        .into(),
                    ..Default::default()
                }
            }
        });
        let args = LoginArgs {
            profile: "dev".into(),
            region: "us-east-1".into(),
            ..Default::default()
        };
        let (_, done) = cli.login(&args, None).await.unwrap();
        assert!(done
            .await
            .unwrap_err()
            .contains("SignInLocalDevelopmentAccess"));
    }

    #[tokio::test]
    async fn parses_sts_get_caller_identity() {
        let (cli, calls, _) = fake(|call, _| async move {
            if call.args[0] == "--version" {
                ok("aws-cli/2.32.0 x")
            } else {
                ok(
                    r#"{"UserId":"AIDA","Account":"123456789012","Arn":"arn:aws:iam::123456789012:user/alice"}"#,
                )
            }
        });
        assert_eq!(
            cli.get_caller_identity("dev").await.unwrap(),
            CallerIdentity {
                account: "123456789012".into(),
                arn: "arn:aws:iam::123456789012:user/alice".into(),
                user_id: Some("AIDA".into()),
            }
        );
        assert_eq!(
            calls.lock().unwrap().last().unwrap().args,
            build_verify_args("dev").unwrap()
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_runner_passes_arguments_verbatim_without_a_shell() {
        let tricky = "a;echo INJECTED && echo $HOME | %PATH%";
        let r = finish(SpawnRunner.run(
            "/bin/echo",
            &[tricky.to_string()],
            RunOptions {
                timeout: Some(Duration::from_secs(20)),
                ..Default::default()
            },
        ))
        .await;
        assert_eq!(r.code, Some(0));
        assert_eq!(r.stdout, format!("{tricky}\n"));
    }

    #[tokio::test]
    async fn spawn_runner_reports_a_missing_executable_instead_of_failing() {
        let r = finish(SpawnRunner.run(
            "definitely-not-a-real-binary-apm",
            &build_version_args(),
            RunOptions::default(),
        ))
        .await;
        assert!(r.spawn_error.is_some());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn spawn_runner_streams_stdin_and_can_be_killed() {
        let running = SpawnRunner.run("/bin/cat", &[], RunOptions::default());
        running.control.write_stdin("hello\n");
        tokio::time::sleep(Duration::from_millis(200)).await;
        running.control.kill();
        let r = finish(running).await;
        assert!(r.killed);
        assert_eq!(r.stdout, "hello\n");
    }
}

#[cfg(test)]
mod iam_arg_tests {
    use super::*;

    #[test]
    fn builds_iam_lookup_args() {
        assert_eq!(
            build_get_login_profile_args("dev").unwrap().join(" "),
            "iam get-login-profile --profile dev --output json --no-cli-pager"
        );
        assert_eq!(
            build_get_role_args("dev", "Admin+Ops@x").unwrap().join(" "),
            "iam get-role --role-name=Admin+Ops@x --profile dev --output json --no-cli-pager"
        );
        assert!(build_get_role_args("dev", "--debug x").is_err());
        assert!(build_get_role_args("dev", &"a".repeat(65)).is_err());
        assert!(build_get_role_args("dev", "").is_err());
        assert!(build_get_login_profile_args("-x").is_err());
    }
}
