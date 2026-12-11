//! System tray: active profile, re-authentication countdown, profile switching.

use std::path::Path;

use tauri::image::Image;
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, Wry};
use tauri_plugin_notification::NotificationExt;

use crate::accounts::AccountSummary;
use crate::commands::{notify_state_changed, AppState};
use crate::db::AuthType;
use crate::reauth::{reauth_state, ReauthState};
use crate::time::now_ms;

const TRAY_ID: &str = "main";
const ICON_SIZE: u32 = 32;

fn label(s: &AccountSummary) -> &str {
    if s.name.is_empty() {
        &s.profile_name
    } else {
        &s.name
    }
}

/// e.g. "Re-authenticate in 2h 59m", shown under the active profile.
pub fn reauth_text(s: &AccountSummary, now: i64) -> Option<String> {
    const SIGNED_OUT: &str = "Signed out – open the app to sign in";
    match s.auth_type {
        Some(AuthType::Iam) | None => None,
        Some(AuthType::Login) if s.signed_in != Some(true) => Some(SIGNED_OUT.into()),
        Some(auth) => {
            let (exp, estimated) = if auth == AuthType::Login {
                (
                    s.session_expires_at.as_deref(),
                    s.session_expiry_estimated == Some(true),
                )
            } else {
                (s.expires_at.as_deref(), false)
            };
            match reauth_state(exp, now, estimated) {
                ReauthState::Unknown => None,
                ReauthState::Expired => Some(SIGNED_OUT.into()),
                ReauthState::Ok(c) => Some(format!("Re-authenticate in {c}")),
                ReauthState::Warn(c) => Some(format!("⚠ Re-authenticate in {c}")),
            }
        }
    }
}

fn build_menu(
    app: &AppHandle,
    accounts: &[AccountSummary],
    active: Option<&str>,
) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::new(app)?;
    let disabled = |id: &str, text: &str| MenuItem::with_id(app, id, text, false, None::<&str>);
    match active.and_then(|id| accounts.iter().find(|a| a.id == id)) {
        Some(acc) => {
            menu.append(&disabled("active", &format!("Active: {}", label(acc)))?)?;
            if let Some(text) = reauth_text(acc, now_ms()) {
                menu.append(&disabled("reauth", &text)?)?;
            }
        }
        None => menu.append(&disabled("active", "No active profile")?)?,
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    if !accounts.is_empty() {
        for acc in accounts {
            let is_active = active == Some(acc.id.as_str());
            let item = if acc.auth_type == Some(AuthType::Iam) {
                // Legacy access-key profiles can no longer be activated.
                disabled(
                    &format!("acct:{}", acc.id),
                    &format!("{} (legacy keys, disabled)", label(acc)),
                )?
            } else {
                let suffix =
                    if acc.auth_type == Some(AuthType::Login) && acc.signed_in == Some(false) {
                        " (signed out)"
                    } else {
                        ""
                    };
                let text = format!(
                    "{}{}{suffix}",
                    if is_active { "✓ " } else { "" },
                    label(acc)
                );
                MenuItem::with_id(app, format!("acct:{}", acc.id), text, true, None::<&str>)?
            };
            menu.append(&item)?;
        }
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    menu.append(&MenuItem::with_id(
        app,
        "manage",
        "Manage Accounts...",
        true,
        None::<&str>,
    )?)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?)?;
    Ok(menu)
}

/// The active profile's logo, scaled for the tray; `None` falls back to the app icon.
fn logo_icon(path: &Path) -> Option<Image<'static>> {
    let img = image::open(path).ok()?;
    let rgba = img
        .resize(ICON_SIZE, ICON_SIZE, image::imageops::FilterType::Lanczos3)
        .to_rgba8();
    let (w, h) = rgba.dimensions();
    Some(Image::new_owned(rgba.into_raw(), w, h))
}

fn default_icon(app: &AppHandle) -> Option<Image<'static>> {
    app.default_window_icon().map(|i| i.clone().to_owned())
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("AWS Profile Manager")
        .on_menu_event(on_menu_event);
    if let Some(icon) = default_icon(app) {
        builder = builder.icon(icon);
    }
    builder.build(app)?;
    refresh(app);
    Ok(())
}

/// Rebuilds the menu, icon and tooltip from the current accounts.
pub fn refresh(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let state = app.state::<AppState>();
    let accounts = state.svc.list_summaries().unwrap_or_default();
    let active = state.svc.active_account_id().ok().flatten();
    match build_menu(app, &accounts, active.as_deref()) {
        Ok(menu) => {
            let _ = tray.set_menu(Some(menu));
        }
        Err(e) => log::warn!("[tray] could not build menu: {e}"),
    }
    let active_acc = active
        .as_deref()
        .and_then(|id| accounts.iter().find(|a| a.id == id));
    let icon = active_acc
        .and_then(|a| a.logo_path.as_deref())
        .and_then(|p| logo_icon(Path::new(p)))
        .or_else(|| default_icon(app));
    let _ = tray.set_icon(icon);
    let tooltip = match active_acc {
        Some(a) => format!("AWS Active: {}", label(a)),
        None => "AWS Profile Manager - No active profile".into(),
    };
    let _ = tray.set_tooltip(Some(tooltip));
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn notify(app: &AppHandle, title: &str, body: &str) {
    // `silent` only changes iOS; the desktop backends have no per-notification mute, so the OS
    // notification settings decide whether a sound plays.
    let _ = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .silent()
        .show();
}

fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref().to_string();
    match id.as_str() {
        "manage" => show_main_window(app),
        "quit" => crate::request_quit(app),
        _ => {
            let Some(account_id) = id.strip_prefix("acct:").map(str::to_string) else {
                return;
            };
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let svc = app.state::<AppState>().svc.clone();
                if svc.active_account_id().ok().flatten().as_deref() == Some(account_id.as_str()) {
                    return;
                }
                let name = svc
                    .list_summaries()
                    .ok()
                    .and_then(|l| l.into_iter().find(|a| a.id == account_id))
                    .map(|a| label(&a).to_string())
                    .unwrap_or_else(|| account_id.clone());
                let r = svc.switch_account(&account_id).await;
                match r.error {
                    Some(e) if r.requires_sso_login => notify(
                        &app,
                        "Error",
                        &format!("{e} Open the app and use SSO Login."),
                    ),
                    Some(e) if r.requires_aws_login => {
                        notify(&app, "Error", &format!("{e} Open the app to sign in."))
                    }
                    Some(e) => notify(&app, "Error", &e),
                    None => notify(
                        &app,
                        "AWS Profile Switched",
                        &format!("Active profile: {name}"),
                    ),
                }
                notify_state_changed(&app);
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::time::iso_from_ms;

    #[test]
    fn reauth_lines() {
        let now = 1_797_019_200_000;
        let login = AccountSummary {
            auth_type: Some(AuthType::Login),
            signed_in: Some(true),
            session_expires_at: Some(iso_from_ms(now + 3 * 3_600_000)),
            session_expiry_estimated: Some(true),
            ..Default::default()
        };
        assert_eq!(
            reauth_text(&login, now).as_deref(),
            Some("Re-authenticate in ~3h 0m")
        );
        let signed_out = AccountSummary {
            signed_in: Some(false),
            ..login.clone()
        };
        assert_eq!(
            reauth_text(&signed_out, now).as_deref(),
            Some("Signed out – open the app to sign in")
        );
        let sso = AccountSummary {
            auth_type: Some(AuthType::Sso),
            expires_at: Some(iso_from_ms(now + 10 * 60_000)),
            ..Default::default()
        };
        assert_eq!(
            reauth_text(&sso, now).as_deref(),
            Some("⚠ Re-authenticate in 10m")
        );
        let legacy = AccountSummary {
            auth_type: Some(AuthType::Iam),
            ..Default::default()
        };
        assert_eq!(reauth_text(&legacy, now), None);
    }
}
