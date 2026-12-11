//! AWS Profile Manager: Tauri backend.

mod accounts;
mod aws_cli;
mod aws_files;
mod commands;
mod db;
mod ini;
mod login_session;
mod prefs;
mod reauth;
mod secrets;
mod security;
mod sso;
mod time;
mod tray;

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::UpdaterExt;

use crate::commands::AppState;

/// Errors cross the IPC boundary as plain messages.
pub type Res<T> = Result<T, String>;

const APP_NAME: &str = "AWS Profile Manager";
/// Upper bound for "sign out when the app quits" before exiting anyway.
const QUIT_SIGN_OUT_TIMEOUT: Duration = Duration::from_secs(20);

/// The Electron app's data directory (`userData`), so existing accounts carry over. Development
/// builds may point it elsewhere with `APM_DEV_USER_DATA`.
fn data_dir(app: &AppHandle) -> PathBuf {
    if cfg!(debug_assertions) {
        if let Some(dir) = std::env::var_os("APM_DEV_USER_DATA").filter(|d| !d.is_empty()) {
            return PathBuf::from(dir);
        }
    }
    app.path()
        .config_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join(APP_NAME)
}

fn create_main_window(app: &AppHandle, visible: bool) -> tauri::Result<()> {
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

/// Quits, signing out of every profile first when "Sign out when the app quits" is on.
pub fn request_quit(app: &AppHandle) {
    if QUITTING.swap(true, Ordering::SeqCst) {
        return;
    }
    let svc = app.state::<AppState>().svc.clone();
    let sign_out = svc
        .db(|c| Ok(db::get_bool_setting(c, db::SETTING_SIGN_OUT_ON_QUIT)))
        .unwrap_or(false);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if sign_out {
            match tokio::time::timeout(QUIT_SIGN_OUT_TIMEOUT, svc.sign_out_all()).await {
                Ok(errors) if !errors.is_empty() => {
                    log::warn!("[quit] sign-out finished with errors: {errors:?}")
                }
                Ok(_) => {}
                Err(_) => log::warn!("[quit] sign-out timed out"),
            }
        }
        app.exit(0);
    });
}

/// First run of an installed build: ask whether to start at login (hidden, in the tray).
fn offer_open_at_login(app: &AppHandle, data_dir: PathBuf) {
    if prefs::load(&data_dir).open_at_login_prompt_completed {
        return;
    }
    if cfg!(debug_assertions) {
        prefs::update(&data_dir, |p| p.open_at_login_prompt_completed = true);
        return;
    }
    let handle = app.clone();
    app.dialog()
        .message("The app stays in the system tray; the window stays hidden until you open it. You can change this anytime in the app.")
        .title("Start AWS Profile Manager when you sign in to this computer?")
        .buttons(MessageDialogButtons::OkCancelCustom("Yes".into(), "No".into()))
        .show(move |yes| {
            prefs::update(&data_dir, |p| p.open_at_login_prompt_completed = true);
            commands::set_launch_at_login(&handle, &data_dir, yes);
        });
}

/// Signed updates (tauri-plugin-updater verifies every download against the minisign public key
/// in tauri.conf.json). Disabled until a real key is configured.
fn check_for_updates(app: &AppHandle) {
    if cfg!(debug_assertions) {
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
        let update = match update {
            Ok(Some(u)) => u,
            Ok(None) => return,
            Err(e) => {
                log::warn!("[updater] check failed: {e}");
                return;
            }
        };
        let version = update.version.clone();
        if let Err(e) = update.download_and_install(|_, _| {}, || {}).await {
            log::warn!("[updater] install failed: {e}");
            return;
        }
        let handle = app.clone();
        app.dialog()
            .message(format!(
                "Version {version} has been installed. Restart now?"
            ))
            .title("Update Ready")
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Restart Now".into(),
                "Later".into(),
            ))
            .show(move |restart| {
                if restart {
                    let svc = handle.state::<AppState>().svc.clone();
                    let sign_out = svc
                        .db(|c| Ok(db::get_bool_setting(c, db::SETTING_SIGN_OUT_ON_QUIT)))
                        .unwrap_or(false);
                    let handle = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        if sign_out {
                            let _ = tokio::time::timeout(QUIT_SIGN_OUT_TIMEOUT, svc.sign_out_all())
                                .await;
                        }
                        handle.restart();
                    });
                }
            });
    });
}

fn setup(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = data_dir(app);
    let conn = db::open(&data_dir.join("app-data.sqlite"))?;
    let files = aws_files::AwsFiles::new(aws_files::AwsEnv::from_process());
    files.ensure_aws_dir();
    let svc = accounts::AccountService::new(
        conn,
        files,
        aws_cli::AwsCli::system(),
        secrets::SecretStore::new(Box::new(secrets::KeyringKeySource)),
        data_dir.join("logos"),
    );
    app.manage(AppState {
        svc: Arc::new(svc),
        picked: security::PickedImages::default(),
        data_dir: data_dir.clone(),
    });

    let start_hidden = std::env::args().any(|a| a == "--hidden");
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

    offer_open_at_login(app, data_dir);
    check_for_updates(app);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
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
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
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
