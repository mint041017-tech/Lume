pub mod api;
mod commands;
pub mod native;

use commands::AppState;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            log::info!(
                "Lume {} starting on {}/{}",
                env!("CARGO_PKG_VERSION"),
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            let session_path = app
                .path()
                .app_data_dir()
                .ok()
                .map(|dir| dir.join("session.json"));
            let api = api::ApiClient::new(api::resolve_base_url());
            log::info!("Lume API base: {}", api.base_url());
            app.manage(AppState::new(api, session_path));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::native_info,
            commands::native_self_test,
            commands::api_base_url,
            commands::auth_register,
            commands::auth_login,
            commands::auth_logout,
            commands::auth_restore,
            commands::groups_list,
            commands::groups_create,
            commands::groups_search,
            commands::group_detail,
            commands::channel_create,
            commands::invite_create,
            commands::invite_redeem,
            commands::groups_join,
            commands::groups_leave,
            commands::groups_transfer,
            commands::member_remove,
            commands::member_set_role,
            commands::channel_rtc_token,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lume");
}
