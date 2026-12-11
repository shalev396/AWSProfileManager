//! Commands the webview may call (each one is also listed in build.rs and granted in
//! capabilities/default.json). Results keep the `{ success, data?, error? }` shapes of the
//! Electron IPC handlers, so the React code did not change.

use std::fmt::Display;
use std::path::PathBuf;
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::accounts::{AccountService, LoginInput, SsoInput, SsoLoginHooks};
use crate::aws_cli::{assert_profile_name, assert_region};
use crate::db;
use crate::security::{check_logo_path, is_allowed_external_url, PickedImages};
use crate::{prefs, Res};

pub struct AppState {
    pub svc: Arc<AccountService>,
    pub picked: PickedImages,
    pub data_dir: PathBuf,
    /// Found by the updater; installed only when the user asks (`app_install_update`).
    pub pending_update: std::sync::Mutex<Option<tauri_plugin_updater::Update>>,
}

fn ok() -> Value {
    json!({ "success": true })
}

fn ok_data<T: Serialize>(data: T) -> Value {
    json!({ "success": true, "data": data })
}

fn fail(e: impl Display) -> Value {
    json!({ "success": false, "error": e.to_string() })
}

fn reply<T: Serialize>(r: Res<T>) -> Value {
    r.map_or_else(fail, ok_data)
}

/// Refresh the tray and tell the webview to reload its data.
pub fn notify_state_changed(app: &AppHandle) {
    crate::tray::refresh(app);
    let _ = app.emit("app:stateChanged", ());
}

/// Logo input from the webview: `None` = leave unchanged, `""` = clear, otherwise it must pass
/// the logo policy (picked with the dialog or already in the logo store).
fn resolve_logo(state: &AppState, logo: Option<String>) -> Res<Option<String>> {
    match logo {
        None => Ok(None),
        Some(p) if p.is_empty() => Ok(Some(String::new())),
        Some(p) => {
            let (real, _) = check_logo_path(&p, &state.svc.logos_dir, &state.picked)?;
            Ok(Some(real.display().to_string()))
        }
    }
}

fn or_default(v: Option<String>, fallback: &str) -> String {
    v.filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginPayload {
    id: Option<String>,
    profile_name: Option<String>,
    display_name: Option<String>,
    #[serde(default)]
    region: String,
    output: Option<String>,
    logo_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SsoPayload {
    id: Option<String>,
    profile_name: Option<String>,
    display_name: Option<String>,
    #[serde(default)]
    sso_start_url: String,
    #[serde(default)]
    sso_account_id: String,
    #[serde(default)]
    sso_role_name: String,
    sso_region: Option<String>,
    sso_session_name: Option<String>,
    region: Option<String>,
    output: Option<String>,
    logo_path: Option<String>,
}

impl SsoPayload {
    fn into_input(self, logo_path: Option<String>) -> SsoInput {
        let region = or_default(self.region, "us-east-1");
        SsoInput {
            profile_name: self.profile_name.unwrap_or_default(),
            display_name: self.display_name,
            sso_start_url: self.sso_start_url.trim().to_string(),
            sso_account_id: self.sso_account_id.trim().to_string(),
            sso_role_name: self.sso_role_name.trim().to_string(),
            sso_region: or_default(self.sso_region, &region),
            sso_session_name: self.sso_session_name,
            region,
            output: or_default(self.output, "json"),
            logo_path,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub fn accounts_list(state: State<'_, AppState>) -> Value {
    reply(state.svc.list_summaries())
}

#[tauri::command]
pub fn accounts_get_active(state: State<'_, AppState>) -> Value {
    reply(state.svc.active_account_id())
}

#[tauri::command]
pub fn accounts_get_for_edit(state: State<'_, AppState>, account_id: String) -> Value {
    reply(
        state
            .svc
            .public_edit_fields(&account_id)
            .map(|summary| json!({ "summary": summary })),
    )
}

#[tauri::command]
pub fn accounts_create_login(
    app: AppHandle,
    state: State<'_, AppState>,
    data: LoginPayload,
) -> Value {
    let result = (|| {
        let profile_name = data.profile_name.unwrap_or_default();
        assert_profile_name(&profile_name)?;
        assert_region(&data.region)?;
        let logo_path = resolve_logo(&state, data.logo_path)?;
        state.svc.create_login_account(LoginInput {
            profile_name,
            display_name: data.display_name,
            region: data.region,
            output: or_default(data.output, "json"),
            logo_path,
        })
    })();
    if result.is_ok() {
        notify_state_changed(&app);
    }
    reply(result.map(|id| json!({ "id": id })))
}

#[tauri::command]
pub fn accounts_update_login(
    app: AppHandle,
    state: State<'_, AppState>,
    data: LoginPayload,
) -> Value {
    let result = (|| {
        assert_region(&data.region)?;
        let logo_path = resolve_logo(&state, data.logo_path)?;
        state.svc.update_login_account(
            &data.id.unwrap_or_default(),
            LoginInput {
                profile_name: String::new(),
                display_name: data.display_name,
                region: data.region,
                output: or_default(data.output, "json"),
                logo_path,
            },
        )
    })();
    if result.is_ok() {
        notify_state_changed(&app);
    }
    result.map_or_else(fail, |()| ok())
}

#[tauri::command]
pub fn accounts_create_sso(app: AppHandle, state: State<'_, AppState>, data: SsoPayload) -> Value {
    let result = (|| {
        let logo_path = resolve_logo(&state, data.logo_path.clone())?;
        state.svc.create_sso_account(data.into_input(logo_path))
    })();
    if result.is_ok() {
        notify_state_changed(&app);
    }
    reply(result.map(|id| json!({ "id": id })))
}

#[tauri::command]
pub fn accounts_update_sso(app: AppHandle, state: State<'_, AppState>, data: SsoPayload) -> Value {
    let result = (|| {
        let logo_path = resolve_logo(&state, data.logo_path.clone())?;
        let id = data.id.clone().unwrap_or_default();
        state
            .svc
            .update_sso_account(&id, data.into_input(logo_path))
    })();
    if result.is_ok() {
        notify_state_changed(&app);
    }
    result.map_or_else(fail, |()| ok())
}

#[tauri::command]
pub async fn accounts_delete(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Value, ()> {
    let r = state.svc.delete_account(&account_id).await;
    notify_state_changed(&app);
    Ok(r.map_or_else(fail, |()| ok()))
}

#[tauri::command]
pub async fn accounts_switch(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Value, ()> {
    let r = state.svc.switch_account(&account_id).await;
    notify_state_changed(&app);
    Ok(match r.error {
        Some(error) => {
            let mut v = json!({ "success": false, "error": error });
            if r.requires_sso_login {
                v["requiresSsoLogin"] = json!(true);
            }
            if r.requires_aws_login {
                v["requiresAwsLogin"] = json!(true);
            }
            v
        }
        None => {
            let mut v = json!({ "success": true, "verified": r.verified });
            if let Some(identity) = r.identity {
                v["identity"] = json!(identity);
            }
            v
        }
    })
}

#[tauri::command]
pub async fn accounts_verify(state: State<'_, AppState>, account_id: String) -> Result<Value, ()> {
    Ok(match state.svc.verify_account_identity(&account_id).await {
        Ok(identity) => json!({ "success": true, "identity": identity }),
        Err(e) => fail(if e.is_empty() {
            "Failed to verify credentials".into()
        } else {
            e
        }),
    })
}

#[tauri::command]
pub async fn accounts_sso_login(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Value, ()> {
    let emitter = app.clone();
    let opener = app.clone();
    let id = account_id.clone();
    let hooks = SsoLoginHooks {
        on_started: Box::new(move |info| {
            let mut payload = json!(info);
            payload["accountId"] = json!(id);
            let _ = emitter.emit("accounts:ssoDeviceAuthorization", payload);
        }),
        open_url: Box::new(move |url| {
            if is_allowed_external_url(url) {
                let _ = opener.opener().open_url(url, None::<&str>);
            } else {
                log::warn!("[sso] not opening unexpected verification URL {url}");
            }
        }),
    };
    let r = state.svc.sso_login(&account_id, &hooks).await;
    notify_state_changed(&app);
    Ok(match r {
        Ok(unchanged) => json!({ "success": true, "accessExpiryUnchanged": unchanged }),
        Err(e) => {
            log::error!("[accounts:ssoLogin] {e}");
            fail(if e.is_empty() {
                "SSO login failed".into()
            } else {
                e
            })
        }
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AwsLoginUrlEvent {
    account_id: String,
    url: String,
    openable: bool,
}

#[tauri::command]
pub async fn accounts_aws_login(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    remote: bool,
) -> Result<Value, ()> {
    let emitter = app.clone();
    let id = account_id.clone();
    let on_url = Arc::new(move |url: String| {
        let openable = is_allowed_external_url(&url);
        let _ = emitter.emit(
            "accounts:awsLoginUrl",
            AwsLoginUrlEvent {
                account_id: id.clone(),
                url,
                openable,
            },
        );
    });
    let r = state.svc.aws_sign_in(&account_id, remote, on_url).await;
    notify_state_changed(&app);
    Ok(match r {
        Ok(identity) => {
            let mut v = ok();
            if let Some(identity) = identity {
                v["identity"] = json!(identity);
            }
            v
        }
        Err(e) => {
            log::error!("[accounts:awsLogin] {e}");
            fail(if e.is_empty() {
                "Sign-in failed".into()
            } else {
                e
            })
        }
    })
}

#[tauri::command]
pub fn accounts_aws_login_submit_code(
    state: State<'_, AppState>,
    account_id: String,
    code: String,
) -> Value {
    state
        .svc
        .submit_aws_login_code(&account_id, &code)
        .map_or_else(fail, |()| ok())
}

#[tauri::command]
pub async fn accounts_aws_login_cancel(
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Value, ()> {
    state.svc.cancel_aws_sign_in(&account_id).await;
    Ok(ok())
}

#[tauri::command]
pub async fn accounts_sign_out(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Result<Value, ()> {
    let r = state.svc.sign_out(&account_id).await;
    notify_state_changed(&app);
    Ok(r.map_or_else(fail, |()| ok()))
}

#[tauri::command]
pub async fn accounts_sign_out_all(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Value, ()> {
    let errors = state.svc.sign_out_all().await;
    notify_state_changed(&app);
    Ok(if errors.is_empty() {
        ok()
    } else {
        fail(errors.join("\n"))
    })
}

// ---------------------------------------------------------------------------------------------
// Settings, AWS CLI and the security notice
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub fn settings_get_sign_out_on_quit(state: State<'_, AppState>) -> Value {
    reply(
        state
            .svc
            .db(|c| Ok(db::get_bool_setting(c, db::SETTING_SIGN_OUT_ON_QUIT))),
    )
}

#[tauri::command]
pub fn settings_set_sign_out_on_quit(state: State<'_, AppState>, enabled: bool) -> Value {
    state
        .svc
        .db(|c| db::set_bool_setting(c, db::SETTING_SIGN_OUT_ON_QUIT, enabled))
        .map_or_else(fail, |()| ok())
}

#[tauri::command]
pub async fn aws_cli_status(state: State<'_, AppState>, force: bool) -> Result<Value, ()> {
    Ok(ok_data(state.svc.aws_cli_status(force).await))
}

#[tauri::command]
pub fn security_get_notice_state(state: State<'_, AppState>) -> Value {
    let dont_show = state
        .svc
        .db(|c| {
            Ok(db::get_bool_setting(
                c,
                db::SETTING_SECURITY_NOTICE_DONT_SHOW,
            ))
        })
        .unwrap_or(false);
    reply(
        state
            .svc
            .list_legacy_key_accounts()
            .map(|legacy| json!({ "dontShowAgain": dont_show, "legacyAccounts": legacy })),
    )
}

#[tauri::command]
pub fn security_set_dont_show_again(state: State<'_, AppState>, dont_show: bool) -> Value {
    state
        .svc
        .db(|c| db::set_bool_setting(c, db::SETTING_SECURITY_NOTICE_DONT_SHOW, dont_show))
        .map_or_else(fail, |()| ok())
}

#[tauri::command]
pub fn security_remove_legacy_keys(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
) -> Value {
    let r = state.svc.remove_legacy_keys(&account_id);
    notify_state_changed(&app);
    reply(r.map(|files| json!({ "filesChanged": files })))
}

#[tauri::command]
pub fn security_convert_legacy(
    app: AppHandle,
    state: State<'_, AppState>,
    account_id: String,
    region: String,
) -> Value {
    let r = assert_region(&region)
        .and_then(|()| state.svc.convert_legacy_to_login(&account_id, &region));
    notify_state_changed(&app);
    reply(r.map(|files| json!({ "filesChanged": files })))
}

// ---------------------------------------------------------------------------------------------
// App helpers
// ---------------------------------------------------------------------------------------------

#[tauri::command]
pub async fn dialog_select_image(app: AppHandle, state: State<'_, AppState>) -> Result<Value, ()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app
        .dialog()
        .file()
        .add_filter("Images", &["png", "jpg", "jpeg", "gif", "webp"]);
    if let Some(window) = app.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    dialog.pick_file(move |picked| {
        let _ = tx.send(picked);
    });
    let picked = rx.await.ok().flatten().and_then(|p| p.into_path().ok());
    Ok(match picked {
        Some(path) => {
            state.picked.remember(&path);
            json!({ "canceled": false, "filePath": path.display().to_string() })
        }
        None => json!({ "canceled": true }),
    })
}

#[tauri::command]
pub fn app_get_data_paths(state: State<'_, AppState>) -> Value {
    let p = state.svc.files.paths();
    json!({
        "appDataDir": state.data_dir.display().to_string(),
        "logosDir": state.svc.logos_dir.display().to_string(),
        "awsCredentials": p.credentials.display().to_string(),
        "awsConfig": p.config.display().to_string(),
    })
}

#[tauri::command]
pub fn app_open_data_folder(app: AppHandle, state: State<'_, AppState>) {
    let _ = app
        .opener()
        .open_path(state.data_dir.display().to_string(), None::<&str>);
}

#[tauri::command]
pub fn app_open_log_folder(app: AppHandle) {
    if let Ok(dir) = app.path().app_log_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = app
            .opener()
            .open_path(dir.display().to_string(), None::<&str>);
    }
}

#[tauri::command]
pub fn app_get_logo_data_url(state: State<'_, AppState>, logo_path: String) -> Option<String> {
    let (real, mime) = check_logo_path(&logo_path, &state.svc.logos_dir, &state.picked).ok()?;
    let bytes = std::fs::read(real).ok()?;
    Some(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

#[tauri::command]
pub fn app_get_encryption_status(state: State<'_, AppState>) -> Value {
    let (available, debug) = state.svc.secrets.status();
    json!({ "available": available, "debug": debug })
}

/// Development builds never register the dev binary with the OS; the choice is only saved.
fn os_controls_launch_at_login() -> bool {
    !cfg!(debug_assertions)
}

/// The OS start-up entry: the StartupTask declared in the MSIX manifest for the Store build, the
/// registry Run key / LaunchAgent / XDG autostart entry otherwise.
#[cfg(all(windows, feature = "store"))]
fn os_launch_at_login(_app: &AppHandle) -> Res<bool> {
    crate::startup_task::is_enabled()
}

#[cfg(all(windows, feature = "store"))]
fn set_os_launch_at_login(_app: &AppHandle, enabled: bool) -> Res<()> {
    crate::startup_task::set_enabled(enabled)
}

#[cfg(not(all(windows, feature = "store")))]
fn os_launch_at_login(app: &AppHandle) -> Res<bool> {
    use tauri_plugin_autostart::ManagerExt as _;
    app.autolaunch().is_enabled().map_err(|e| e.to_string())
}

#[cfg(not(all(windows, feature = "store")))]
fn set_os_launch_at_login(app: &AppHandle, enabled: bool) -> Res<()> {
    use tauri_plugin_autostart::ManagerExt as _;
    let autolaunch = app.autolaunch();
    if enabled {
        autolaunch.enable()
    } else {
        autolaunch.disable()
    }
    .map_err(|e| e.to_string())
}

/// Any explicit choice also answers the first-run "start at login?" question.
pub fn set_launch_at_login(app: &AppHandle, data_dir: &std::path::Path, enabled: bool) -> Res<()> {
    prefs::update(data_dir, |p| {
        p.open_at_login = enabled;
        p.open_at_login_prompt_completed = true;
    });
    if os_controls_launch_at_login() {
        set_os_launch_at_login(app, enabled).inspect_err(|e| log::warn!("[autostart] {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn app_get_launch_at_login(app: AppHandle, state: State<'_, AppState>) -> Value {
    let open_at_login = if os_controls_launch_at_login() {
        os_launch_at_login(&app).unwrap_or(false)
    } else {
        prefs::load(&state.data_dir).open_at_login
    };
    let prompt_pending = !prefs::load(&state.data_dir).open_at_login_prompt_completed;
    json!({
        "openAtLogin": open_at_login,
        "osControlsApply": os_controls_launch_at_login(),
        "promptPending": prompt_pending,
    })
}

#[tauri::command]
pub fn app_set_launch_at_login(app: AppHandle, state: State<'_, AppState>, enabled: bool) -> Value {
    set_launch_at_login(&app, &state.data_dir, enabled).map_or_else(fail, |()| ok())
}

/// Downloads, installs and restarts into the update announced by `app:updateAvailable`.
#[tauri::command]
pub async fn app_install_update(app: AppHandle) -> Result<Value, ()> {
    Ok(crate::install_pending_update(&app)
        .await
        .map_or_else(fail, |()| ok()))
}

/// Microsoft Store product id from Partner Center, baked in at build time
/// (`APM_MS_STORE_PRODUCT_ID`, repository variable `MS_STORE_PRODUCT_ID` in CI). Unset: no link.
const STORE_PRODUCT_ID: Option<&str> = option_env!("APM_MS_STORE_PRODUCT_ID");

/// Store product ids are 12 letters and digits (e.g. 9NBLGGH4R32N).
fn store_page_url(product_id: &str) -> Option<String> {
    let id = product_id.trim();
    (id.len() == 12 && id.chars().all(|c| c.is_ascii_alphanumeric()))
        .then(|| format!("ms-windows-store://pdp/?productid={id}"))
}

/// Store page for the "switch to the Microsoft Store build" recommendation. Only the Windows
/// build installed from GitHub (NSIS, also the 1.x update path) shows it, and only once a product
/// id is configured: never the Store build, macOS or Linux.
fn store_link() -> Option<String> {
    if cfg!(feature = "store") || !cfg!(windows) {
        return None;
    }
    STORE_PRODUCT_ID.and_then(store_page_url)
}

/// Windows Settings → Apps → Installed apps, where the user uninstalls the GitHub build.
const INSTALLED_APPS_URL: &str = "ms-settings:appsfeatures";

#[tauri::command]
pub fn app_get_app_version(app: AppHandle, state: State<'_, AppState>) -> Value {
    let dismissed = state
        .svc
        .db(|c| {
            Ok(db::get_bool_setting(
                c,
                db::SETTING_STORE_RECOMMENDATION_DISMISSED,
            ))
        })
        .unwrap_or(true);
    json!({
        "version": app.package_info().version.to_string(),
        "store": cfg!(feature = "store"),
        "storeRecommendation": store_link().is_some() && !dismissed,
    })
}

/// The Store recommendation's buttons: `openStore`, `openInstalledApps` or `dontShowAgain`.
/// "Remind me later" needs no call: the recommendation shows again on the next launch.
#[tauri::command]
pub fn app_store_recommendation(
    app: AppHandle,
    state: State<'_, AppState>,
    action: String,
) -> Value {
    let Some(store_url) = store_link() else {
        return fail("The Microsoft Store build is not available here.");
    };
    let url = match action.as_str() {
        "openStore" => store_url,
        "openInstalledApps" => INSTALLED_APPS_URL.to_string(),
        "dontShowAgain" => {
            return state
                .svc
                .db(|c| db::set_bool_setting(c, db::SETTING_STORE_RECOMMENDATION_DISMISSED, true))
                .map_or_else(fail, |()| ok());
        }
        _ => return fail("Unknown action"),
    };
    json!({ "success": app.opener().open_url(&url, None::<&str>).is_ok() })
}

#[tauri::command]
pub fn app_get_app_icon_data_url() -> String {
    const ICON: &[u8] = include_bytes!("../icons/128x128@2x.png");
    format!("data:image/png;base64,{}", STANDARD.encode(ICON))
}

/// Opens an allowlisted https URL (AWS docs/console, project site) in the OS browser.
#[tauri::command]
pub fn app_open_external(app: AppHandle, url: String) -> Value {
    if !is_allowed_external_url(&url) {
        log::warn!("[app:openExternal] refused URL {url}");
        return json!({ "success": false });
    }
    let opened = app.opener().open_url(&url, None::<&str>).is_ok();
    json!({ "success": opened })
}

#[cfg(test)]
mod store_link_tests {
    use super::store_page_url;

    #[test]
    fn builds_store_page_url_only_for_valid_product_ids() {
        assert_eq!(
            store_page_url(" 9NBLGGH4R32N ").as_deref(),
            Some("ms-windows-store://pdp/?productid=9NBLGGH4R32N")
        );
        for bad in [
            "",
            "REPLACE",
            "9NBLGGH4R32N1",
            "9NBLGGH4R32&",
            "9nbl/gh4r32n",
        ] {
            assert_eq!(store_page_url(bad), None, "{bad}");
        }
    }
}
