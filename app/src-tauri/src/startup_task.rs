//! Start at login for the Microsoft Store (MSIX) build. Packaged apps cannot use the registry
//! Run key; they declare a `windows.startupTask` extension in AppxManifest.xml and switch it with
//! the StartupTask API. The task id must match `TaskId` in windows/msix/AppxManifest.xml. A
//! startup task cannot pass `--hidden`, so the app asks how it was activated instead.

use windows::core::HSTRING;
use windows::ApplicationModel::Activation::ActivationKind;
use windows::ApplicationModel::{AppInstance, StartupTask, StartupTaskState};

const TASK_ID: &str = "AwsProfileManagerStartup";

fn task() -> Result<StartupTask, String> {
    StartupTask::GetAsync(&HSTRING::from(TASK_ID))
        .and_then(|op| op.join())
        .map_err(|e| format!("Start at login is unavailable: {e}"))
}

fn is_on(state: StartupTaskState) -> bool {
    state == StartupTaskState::Enabled || state == StartupTaskState::EnabledByPolicy
}

pub fn is_enabled() -> Result<bool, String> {
    let state = task()?.State().map_err(|e| e.to_string())?;
    Ok(is_on(state))
}

/// Enabling never shows a prompt for a desktop app; it fails only when the user or a policy
/// turned the task off in Windows, which the app is not allowed to override.
pub fn set_enabled(enabled: bool) -> Result<(), String> {
    let task = task()?;
    if !enabled {
        return task.Disable().map_err(|e| e.to_string());
    }
    let state = task
        .RequestEnableAsync()
        .and_then(|op| op.join())
        .map_err(|e| e.to_string())?;
    if is_on(state) {
        Ok(())
    } else if state == StartupTaskState::DisabledByUser {
        Err("Start at login is turned off for this app in Windows Settings → Apps → Startup. Turn it on there.".into())
    } else {
        Err("Start at login is turned off by a Windows policy on this computer.".into())
    }
}

/// True when Windows started the app through the startup task (start at login).
pub fn launched_at_login() -> bool {
    AppInstance::GetActivatedEventArgs()
        .and_then(|args| args.Kind())
        .is_ok_and(|kind| kind == ActivationKind::StartupTask)
}
