//! AWS Profile Manager: Tauri backend.

mod accounts;
mod aws_cli;
mod aws_files;
mod commands;
mod db;
mod ini;
mod login_session;
mod migrate;
mod prefs;
mod reauth;
mod secrets;
mod security;
mod session_duration;
mod sso;
#[cfg(all(windows, feature = "store"))]
mod startup_task;
mod time;
mod tray;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt as _;
use tauri_plugin_updater::UpdaterExt;

use crate::commands::AppState;

/// Errors cross the IPC boundary as plain messages.
pub type Res<T> = Result<T, String>;

const APP_NAME: &str = "AWS Profile Manager";
/// Upper bound for "sign out when the app quits" before exiting anyway.
const QUIT_SIGN_OUT_TIMEOUT: Duration = Duration::from_secs(20);
/// Written by the Windows installer when it removed the 1.x start-at-login entry, so the app
/// registers its own (see windows/hooks.nsh).
const ENABLE_AUTOSTART_MARKER: &str = "enable-autostart";

/// App data (`<app data dir>/<bundle identifier>`). Development builds may point it elsewhere
/// with `APM_DEV_USER_DATA`.
fn data_dir(app: &AppHandle) -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(dir) = std::env::var_os("APM_DEV_USER_DATA").filter(|d| !d.is_empty()) {
            return PathBuf::from(dir);
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

/// Where the Electron (1.x) build kept its data: Electron `userData`.
fn electron_data_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .config_dir()
        .ok()
        .map(|d| d.join(migrate::ELECTRON_DATA_DIR_NAME))
}

fn create_main_window(app: &AppHandle, visible: bool) -> tauri::Result<()> {
    // Native decorations (the OS title bar); no custom chrome.
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(APP_NAME)
        .inner_size(960.0, 740.0)
        .min_inner_size(420.0, 520.0)
        .visible(visible)
        // No navigation away from the bundled UI; links go through `app_open_external`.
        .on_navigation(|url| {
            let allowed = security::is_app_url(url);
            if !allowed {
                log::warn!("[security] blocked navigation to {url}");
            }
            allowed
        })
        .build()?;
    let w = window.clone();
    window.on_window_event(move |event| {
        // Closing the window only hides it; the app keeps running in the tray.
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = w.hide();
        }
    });
    Ok(())
}

static QUITTING: AtomicBool = AtomicBool::new(false);

/// Signs out of every profile when "Sign out when the app quits" is on (bounded by a timeout).
async fn sign_out_if_configured(app: &AppHandle) {
    let svc = app.state::<AppState>().svc.clone();
    let sign_out = svc
        .db(|c| Ok(db::get_bool_setting(c, db::SETTING_SIGN_OUT_ON_QUIT)))
        .unwrap_or(false);
    if !sign_out {
        return;
    }
    match tokio::time::timeout(QUIT_SIGN_OUT_TIMEOUT, svc.sign_out_all()).await {
        Ok(errors) if !errors.is_empty() => {
            log::warn!("[quit] sign-out finished with errors: {errors:?}")
        }
        Ok(_) => {}
        Err(_) => log::warn!("[quit] sign-out timed out"),
    }
}

/// Quits, signing out of every profile first when "Sign out when the app quits" is on.
pub fn request_quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        sign_out_if_configured(&app).await;
        app.exit(0);
    });
}

/// Start-at-login carried over from 1.x by the Windows installer.
fn apply_autostart_marker(app: &AppHandle, data_dir: &Path) {
    let marker = data_dir.join(ENABLE_AUTOSTART_MARKER);
    if !marker.exists() {
        return;
    }
    let _ = std::fs::remove_file(&marker);
    // The Store build never comes from the NSIS installer that writes the marker.
    if cfg!(debug_assertions) || cfg!(feature = "store") {
        return;
    }
    match app.autolaunch().enable() {
        Ok(()) => {
            prefs::update(data_dir, |p| {
                p.open_at_login = true;
                p.open_at_login_prompt_completed = true;
            });
        }
        Err(e) => log::warn!("[autostart] could not carry over start at login: {e}"),
    }
}

/// Signed updates (tauri-plugin-updater verifies every download against the minisign public key
/// in tauri.conf.json). Disabled until a real key is configured. A found update is offered in
/// the window (`app:updateAvailable`); nothing is installed until the user asks. The Store build
/// never updates itself (Store policy; the Store updates it).
fn check_for_updates(app: &AppHandle) {
    if cfg!(debug_assertions) || cfg!(feature = "store") {
        return;
    }
    let configured = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("pubkey"))
        .and_then(|k| k.as_str())
        .is_some_and(|k| !k.trim().is_empty() && !k.starts_with("REPLACE"));
    if !configured {
        log::info!("[updater] disabled: no update signing public key configured");
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let update = match app.updater() {
            Ok(updater) => updater.check().await,
            Err(e) => Err(e),
        };
        match update {
            Ok(Some(update)) => {
                let version = update.version.clone();
                if let Ok(mut pending) = app.state::<AppState>().pending_update.lock() {
                    *pending = Some(update);
                }
                let _ = app.emit(
                    "app:updateAvailable",
                    serde_json::json!({ "version": version }),
                );
            }
            Ok(None) => {}
            Err(e) => log::warn!("[updater] check failed: {e}"),
        }
    });
}

/// Downloads and installs the pending update, then restarts (on Windows the installer closes
/// the app itself and starts the new version).
pub async fn install_pending_update(app: &AppHandle) -> Res<()> {
    let update = app
        .state::<AppState>()
        .pending_update
        .lock()
        .map_err(|_| "Update state unavailable".to_string())?
        .take()
        .ok_or("No update is available.")?;
    sign_out_if_configured(app).await;
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| e.to_string())?;
    app.restart();
}

#[cfg(all(windows, feature = "store"))]
fn launched_by_startup_task() -> bool {
    startup_task::launched_at_login()
}

#[cfg(not(all(windows, feature = "store")))]
fn launched_by_startup_task() -> bool {
    false
}

fn setup(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = data_dir(app);
    if let Some(electron_dir) = electron_data_dir(app) {
        match migrate::import_electron_data(&electron_dir, &data_dir) {
            Ok(migrate::ImportOutcome::Imported { accounts }) => log::info!(
                "[migrate] imported {accounts} profile(s) from {}",
                electron_dir.display()
            ),
            Ok(_) => {}
            Err(e) => log::error!("[migrate] could not import 1.x data: {e}"),
        }
    }
    if cfg!(debug_assertions) {
        // The OS start-up entry is never touched in development; skip the first-run question.
        prefs::update(&data_dir, |p| p.open_at_login_prompt_completed = true);
    }
    apply_autostart_marker(app, &data_dir);

    let conn = db::open(&data_dir.join(migrate::DB_FILE))?;
    let files = aws_files::AwsFiles::new(aws_files::AwsEnv::from_process());
    files.ensure_aws_dir();
    let svc = Arc::new(accounts::AccountService::new(
        conn,
        files,
        aws_cli::AwsCli::system(),
        secrets::SecretStore::new(Box::new(secrets::KeyringKeySource)),
        data_dir.join("logos"),
    ));
    // A background check read the session length from IAM: refresh the window and the tray.
    let handle = app.clone();
    svc.attach(move || commands::notify_state_changed(&handle));
    app.manage(AppState {
        svc,
        picked: security::PickedImages::default(),
        data_dir,
        pending_update: Mutex::new(None),
    });

    // Started at login: by the autostart entry (`--hidden`) or, in the Store build, the StartupTask.
    let start_hidden = std::env::args().any(|a| a == "--hidden") || launched_by_startup_task();
    create_main_window(app, !start_hidden)?;
    if let Err(e) = tray::create(app) {
        log::warn!("[tray] unavailable: {e}");
    }

    // Keeps the "re-authenticate in …" countdown in the tray menu current.
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        tick.tick().await;
        loop {
            tick.tick().await;
            tray::refresh(&handle);
        }
    });

    check_for_updates(app);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // Must be first: a second launch focuses the running instance instead.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            tray::show_main_window(app);
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .target(tauri_plugin_log::Target::new(
                    tauri_plugin_log::TargetKind::LogDir { file_name: None },
                ))
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init());
    #[cfg(not(feature = "store"))]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    let app = builder
        .setup(|app| setup(app.handle()))
        .invoke_handler(tauri::generate_handler![
            commands::accounts_list,
            commands::accounts_get_active,
            commands::accounts_get_for_edit,
            commands::accounts_create_login,
            commands::accounts_update_login,
            commands::accounts_create_sso,
            commands::accounts_update_sso,
            commands::accounts_delete,
            commands::accounts_switch,
            commands::accounts_verify,
            commands::accounts_sso_login,
            commands::accounts_aws_login,
            commands::accounts_aws_login_submit_code,
            commands::accounts_aws_login_cancel,
            commands::accounts_sign_out,
            commands::accounts_sign_out_all,
            commands::settings_get_sign_out_on_quit,
            commands::settings_set_sign_out_on_quit,
            commands::aws_cli_status,
            commands::security_get_notice_state,
            commands::security_set_dont_show_again,
            commands::security_remove_legacy_keys,
            commands::security_convert_legacy,
            commands::dialog_select_image,
            commands::app_get_data_paths,
            commands::app_open_data_folder,
            commands::app_open_log_folder,
            commands::app_get_logo_data_url,
            commands::app_get_encryption_status,
            commands::app_get_launch_at_login,
            commands::app_set_launch_at_login,
            commands::app_get_app_version,
            commands::app_get_app_icon_data_url,
            commands::app_open_external,
            commands::app_install_update,
            commands::app_store_recommendation,
        ])
        .build(tauri::generate_context!())
        .expect("error while building the app");

    app.run(|app, event| match event {
        // e.g. Cmd+Q on macOS: run the same quit path as the tray (optional sign-out).
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            request_quit(app);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::show_main_window(app),
        _ => {}
    });
}
