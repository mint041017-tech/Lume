pub mod agora;
pub mod api;
mod commands;
pub mod native;

use commands::AppState;
use std::sync::Arc;
use tauri::Manager;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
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
            let state = AppState::new(api, session_path);
            let voice = state.voice_handle();
            app.manage(state);
            commands::spawn_voice_monitor(app.handle().clone(), Arc::clone(&voice));
            commands::spawn_voice_lease_monitor(app.handle().clone(), voice);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::native_info,
            commands::native_self_test,
            commands::api_base_url,
            commands::app_config,
            commands::auth_register,
            commands::auth_login,
    commands::auth_logout,
    commands::auth_delete_account,
            commands::auth_restore,
            commands::auth_profile,
            commands::auth_update_profile,
            commands::avatar_upload,
            commands::avatar_delete,
            commands::avatar_get,
            commands::group_icon_upload,
            commands::group_icon_delete,
            commands::group_icon_get,
            commands::auth_update_settings,
            commands::presence_get,
            commands::presence_update,
            commands::presence_heartbeat,
            commands::users_search,
            commands::user_profile,
            commands::friends_list,
            commands::friend_request_create,
            commands::friend_request_accept,
            commands::friend_request_reject,
            commands::friend_request_cancel,
            commands::friend_delete,
            commands::friend_rejection_delete,
            commands::friend_update,
            commands::friend_group_create,
            commands::friend_group_update,
            commands::friend_group_delete,
            commands::dm_threads,
    commands::channel_activity,
    commands::invite_friend_to_voice,
    commands::accept_voice_invite,
    commands::decline_voice_invite,
    commands::dm_messages,
    commands::dm_send,
    commands::dm_mark_read,
    commands::dm_block_user,
    commands::dm_unblock_user,
    commands::dm_report_user,
    commands::dm_notices,
    commands::dm_notice_read,
    commands::admin_dm_reports,
    commands::admin_dm_report_resolve,
            commands::dm_window_open,
            commands::dm_window_peer,
            commands::dm_window_pin,
            commands::dm_window_close,
            commands::groups_list,
            commands::groups_create,
            commands::group_set_retention,
            commands::groups_search,
            commands::group_detail,
            commands::group_schedule_dissolve,
            commands::group_cancel_dissolve,
            commands::group_archive_export,
            commands::channel_create,
            commands::invite_create,
            commands::invite_redeem,
            commands::groups_join,
            commands::groups_leave,
            commands::groups_transfer,
            commands::member_remove,
            commands::member_set_role,
            commands::member_mute,
            commands::member_unmute,
            commands::member_report,
            commands::group_moderation,
            commands::report_resolve,
            commands::moderation_note,
            commands::channel_rtc_token,
            commands::voice_join,
            commands::voice_leave,
            commands::voice_set_muted,
            commands::voice_current,
            commands::background_notify_sync,
            commands::chat_messages,
            commands::chat_send_message,
            commands::chat_download_attachment,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lume");
}
