pub mod agora;
pub mod api;
mod commands;
pub mod native;
#[cfg(not(target_os = "android"))]
pub mod p2p_share;
#[cfg(target_os = "android")]
#[path = "p2p_share_android.rs"]
pub mod p2p_share;
mod p2p_adaptive;
pub mod screen_share;
mod signaling;
mod voice_extras;

use commands::AppState;
use std::sync::Arc;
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
            let identity_path = app
                .path()
                .app_data_dir()
                .map(|dir| dir.join("identity.json"))
                .unwrap_or_else(|_| std::path::PathBuf::from("lume-identity.json"));
            let api = api::ApiClient::new(api::resolve_base_url());
            log::info!("Lume API base: {}", api.base_url());
            let screen = Arc::new(screen_share::ScreenShareManager::new(app.handle().clone()));
            app.manage(Arc::clone(&screen));
            let p2p = Arc::new(p2p_share::P2PShareManager::new(app.handle().clone()));
            app.manage(p2p);
            let state = AppState::new(api, identity_path, screen);
            let voice = state.voice_handle();
            app.manage(state);
            app.manage(voice_extras::VoiceExtrasState::new(app.handle().clone()));
            commands::spawn_voice_monitor(app.handle().clone(), voice);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::native_info,
            commands::native_self_test,
            commands::api_base_url,
            commands::app_config,
            commands::identity_get,
            commands::identity_set_name,
            commands::room_create,
            commands::room_get,
            commands::ws_connect,
            commands::ws_disconnect,
            commands::room_ws_send,
            commands::room_token,
            commands::voice_join,
            commands::voice_leave,
            commands::voice_set_muted,
            commands::voice_set_mic_volume,
            commands::voice_set_speaker_volume,
            commands::voice_set_user_volume,
            commands::voice_current,
            commands::voice_music_apps,
            commands::voice_music_status,
            commands::voice_music_start,
            commands::voice_music_stop,
            voice_extras::voice_prefs_get,
            voice_extras::voice_prefs_set,
            voice_extras::voice_prefs_clear,
            voice_extras::voice_set_noise_suppression,
            voice_extras::voice_audio_devices,
            voice_extras::voice_audio_select,
            voice_extras::voice_replay_record,
            voice_extras::voice_replay_confirm,
            voice_extras::voice_mic_test_start,
            voice_extras::voice_mic_test_stop,
            voice_extras::voice_recording_start,
            voice_extras::voice_recording_stop,
            voice_extras::voice_recording_status,
            voice_extras::voice_recording_reveal,
            voice_extras::voice_music_mode_set,
            screen_share::screen_sources,
            screen_share::screen_share_start,
            screen_share::screen_share_stop,
            screen_share::screen_share_state,
            screen_share::screen_share_pause,
            screen_share::screen_share_resume,
            screen_share::screen_share_switch_source,
            screen_share::screen_share_audio_suppress,
            screen_share::screen_share_set_snapshot_allowed,
            screen_share::screen_snapshot,
            screen_share::screen_snapshot_reveal,
            screen_share::screen_set_remote_quality,
            screen_share::screen_metrics_get,
            screen_share::screen_audio_apps,
            screen_share::screen_view_sync,
            screen_share::screen_view_clear,
            screen_share::screen_view_orientation,
            screen_share::screen_view_fullscreen,
            screen_share::screen_view_pip,
            p2p_share::p2p_sources,
            p2p_share::p2p_preview,
            p2p_share::p2p_share_start,
            p2p_share::p2p_share_stop,
            p2p_share::p2p_share_pause,
            p2p_share::p2p_signal,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Lume");
}
