/// Every command the frontend may call. Declaring them in an app manifest means none is callable
/// by default: each one must also be granted in `capabilities/default.json`.
const COMMANDS: &[&str] = &[
    "accounts_list",
    "accounts_get_active",
    "accounts_get_for_edit",
    "accounts_create_login",
    "accounts_update_login",
    "accounts_create_sso",
    "accounts_update_sso",
    "accounts_delete",
    "accounts_switch",
    "accounts_verify",
    "accounts_sso_login",
    "accounts_aws_login",
    "accounts_aws_login_submit_code",
    "accounts_aws_login_cancel",
    "accounts_sign_out",
    "accounts_sign_out_all",
    "settings_get_sign_out_on_quit",
    "settings_set_sign_out_on_quit",
    "aws_cli_status",
    "security_get_notice_state",
    "security_set_dont_show_again",
    "security_remove_legacy_keys",
    "security_convert_legacy",
    "dialog_select_image",
    "app_get_data_paths",
    "app_open_data_folder",
    "app_open_log_folder",
    "app_get_logo_data_url",
    "app_get_encryption_status",
    "app_get_launch_at_login",
    "app_set_launch_at_login",
    "app_get_app_version",
    "app_get_app_icon_data_url",
    "app_open_external",
    "app_install_update",
    "app_store_recommendation",
];

fn main() {
    // Microsoft Store product id for the switch-to-the-Store recommendation (commands.rs).
    println!("cargo:rerun-if-env-changed=APM_MS_STORE_PRODUCT_ID");
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)),
    )
    .expect("failed to run tauri-build");
}
