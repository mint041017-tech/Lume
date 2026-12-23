//! Screen sharing state and native video overlay management.
//!
//! Real screen frames never pass through Rust or Vue: the Agora SDK renders
//! directly into child HWND overlays that sit above the WebView2 surface. This
//! module owns the share state machine (start/stop), maps Agora video status
//! events into screen-share events for the UI, and binds the projected regions
//! reported by the frontend (`screen_view_sync`) to native overlay windows.
//!
//! - Windows: full implementation using the Agora Windows SDK and Win32 child
//!   windows (see `native/src/lume_agora.cpp`).
//! - Android / other platforms: explicit `screen_share_unsupported` errors so
//!   the shared frontend contract stays stable while the feature is Windows-only.

use std::sync::Arc;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agora::AgoraEvent;
use crate::api::ApiError;
use crate::commands::AppState;

/// One shareable display or top-level window, as seen by the UI picker.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSource {
    pub id: String,
    /// `"screen"` for a display, `"window"` for a top-level window.
    pub kind: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_id: Option<u32>,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
    /// Owning process id for window sources (absent for displays).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub process_id: Option<u32>,
    /// Owning process image name for window sources (absent for displays).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_name: Option<String>,
    /// Optional preview image for the picker. We do not synthesize thumbnails
    /// in the native layer; the field stays omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_data_url: Option<String>,
}

/// Optional screen-share audio selection (`screen_share_start.options.audio`).
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenShareAudioOptions {
    /// `"none"` (default), `"system"` (loopback) or `"app"`.
    pub mode: String,
    pub app_process_id: Option<u32>,
    pub app_name: Option<String>,
}

impl Default for ScreenShareAudioOptions {
    fn default() -> Self {
        Self {
            mode: "none".to_owned(),
            app_process_id: None,
            app_name: None,
        }
    }
}

/// Optional capture tuning supplied by the frontend (`screen_share_start`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ScreenShareOptions {
    pub fps: u32,
    pub max_width: u32,
    pub max_height: u32,
    pub capture_cursor: bool,
    pub audio: Option<ScreenShareAudioOptions>,
}

impl Default for ScreenShareOptions {
    fn default() -> Self {
        Self {
            fps: 15,
            max_width: 1920,
            max_height: 1080,
            capture_cursor: true,
            audio: None,
        }
    }
}

/// Public state snapshot of the local user's screen share.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenShareState {
    pub active: bool,
    pub sharing: bool,
    pub source_id: Option<String>,
    pub source_title: Option<String>,
    /// `"screen"` or `"window"` while sharing.
    pub source_name: Option<String>,
    pub started_at: Option<i64>,
    /// Local Agora uid once the join has completed.
    pub uid: Option<u32>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// Paused shares keep the share entry alive but stop media transport.
    pub paused: bool,
    /// `"none"` | `"system"` | `"app"`.
    pub audio_mode: String,
    pub audio_active: bool,
    pub switching: bool,
    pub allow_remote_snapshot: bool,
}

impl ScreenShareState {
    pub fn inactive() -> Self {
        Self {
            active: false,
            sharing: false,
            source_id: None,
            source_title: None,
            source_name: None,
            started_at: None,
            uid: None,
            width: None,
            height: None,
            paused: false,
            audio_mode: "none".to_owned(),
            audio_active: false,
            switching: false,
            allow_remote_snapshot: true,
        }
    }
}

/// Payload of the `screen-event` Tauri event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(windows), allow(dead_code))]
struct ScreenShareEventPayload {
    kind: &'static str,
    uid: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    stream_type: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    state: Option<ScreenShareState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    user_account: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    allow_snapshot: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    paused: Option<bool>,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl ScreenShareEventPayload {
    fn base(kind: &'static str, uid: u32) -> Self {
        Self {
            kind,
            uid,
            stream_type: None,
            message: None,
            state: None,
            user_account: None,
            code: None,
            allow_snapshot: None,
            paused: None,
        }
    }
}

/// One row of the `screen-metrics` event payload.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenViewMetrics {
    pub uid: Option<u32>,
    pub local: bool,
    pub stream_type: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub rtt_ms: Option<u32>,
    pub loss_rate: Option<f32>,
    pub quality: String,
    pub auto_low: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenMetricsPayload {
    pub views: Vec<ScreenViewMetrics>,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenSnapshotResult {
    pub path: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ShareOk {
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenAudioApp {
    pub process_id: u32,
    pub app_name: String,
}

#[cfg_attr(not(windows), allow(dead_code))]
fn emit_event(app: &AppHandle, payload: ScreenShareEventPayload) {
    if let Err(error) = app.emit("screen-event", payload) {
        log::warn!("failed to emit screen-event: {error}");
    }
}

/// Forward Agora events into the screen-share state machine. Called on the
/// voice monitor thread for every native SDK event.
pub fn handle_agora_event(app: &AppHandle, event: &AgoraEvent) {
    if let Some(manager) = app.try_state::<Arc<ScreenShareManager>>() {
        manager.handle_agora_event(event);
    }
}

// ---------------------------------------------------------------------------
// Tauri commands (stable frontend contract)
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn screen_sources(
    manager: State<'_, Arc<ScreenShareManager>>,
) -> Result<Vec<ScreenSource>, ApiError> {
    manager.sources()
}

#[tauri::command]
pub async fn screen_share_start(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
    source_id: String,
    options: Option<ScreenShareOptions>,
) -> Result<ScreenShareState, ApiError> {
    manager.start(
        state.active_engine(),
        &source_id,
        options.unwrap_or_default(),
    )
}

#[tauri::command]
pub async fn screen_share_stop(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
) -> Result<ScreenShareState, ApiError> {
    manager.stop(state.active_engine())
}

#[tauri::command]
pub fn screen_share_state(
    manager: State<'_, Arc<ScreenShareManager>>,
) -> Result<ScreenShareState, ApiError> {
    manager.state()
}

#[tauri::command]
pub fn screen_share_pause(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
) -> Result<ShareOk, ApiError> {
    manager.pause(state.active_engine())?;
    Ok(ShareOk { ok: true })
}

#[tauri::command]
pub fn screen_share_resume(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
) -> Result<ShareOk, ApiError> {
    manager.resume(state.active_engine())?;
    Ok(ShareOk { ok: true })
}

#[tauri::command]
pub fn screen_share_switch_source(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
    source_id: String,
    options: Option<ScreenShareOptions>,
) -> Result<ShareOk, ApiError> {
    manager.switch_source(state.active_engine(), &source_id, options)?;
    Ok(ShareOk { ok: true })
}

#[tauri::command]
pub fn screen_share_audio_suppress(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
    suppressed: bool,
) -> Result<ShareOk, ApiError> {
    manager.audio_suppress(state.active_engine(), suppressed)?;
    Ok(ShareOk { ok: true })
}

#[tauri::command]
pub fn screen_share_set_snapshot_allowed(
    manager: State<'_, Arc<ScreenShareManager>>,
    allowed: bool,
) -> Result<ShareOk, ApiError> {
    manager.set_snapshot_allowed(allowed)?;
    Ok(ShareOk { ok: true })
}

#[tauri::command]
pub fn screen_snapshot(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
    view_id: String,
    label: Option<String>,
) -> Result<ScreenSnapshotResult, ApiError> {
    manager.snapshot(state.active_engine(), &view_id, label.as_deref())
}

#[tauri::command]
pub fn screen_snapshot_reveal(
    manager: State<'_, Arc<ScreenShareManager>>,
    path: String,
) -> Result<ShareOk, ApiError> {
    manager.reveal_snapshot(&path)?;
    Ok(ShareOk { ok: true })
}

#[tauri::command]
pub fn screen_set_remote_quality(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
    uid: u32,
    quality: String,
) -> Result<ShareOk, ApiError> {
    manager.set_remote_quality(state.active_engine(), uid, &quality)?;
    Ok(ShareOk { ok: true })
}

#[tauri::command]
pub fn screen_metrics_get(
    manager: State<'_, Arc<ScreenShareManager>>,
) -> Result<ScreenMetricsPayload, ApiError> {
    manager.metrics()
}

#[tauri::command]
pub fn screen_audio_apps(
    manager: State<'_, Arc<ScreenShareManager>>,
) -> Result<Vec<ScreenAudioApp>, ApiError> {
    manager.audio_apps()
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn screen_view_sync(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
    view_id: String,
    uid: Option<u32>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    visible: bool,
    stream_type: Option<String>,
    zoom: Option<f64>,
    pan_x: Option<f64>,
    pan_y: Option<f64>,
    fullscreen: Option<bool>,
    corner_radius: Option<f64>,
    holes: Option<Vec<[f64; 4]>>,
) -> Result<(), ApiError> {
    let holes = holes.unwrap_or_default();
    manager.sync_view(
        state.active_engine(),
        &view_id,
        uid,
        x,
        y,
        width,
        height,
        visible,
        stream_type.as_deref(),
        zoom.unwrap_or(1.0),
        pan_x.unwrap_or(0.0),
        pan_y.unwrap_or(0.0),
        fullscreen.unwrap_or(false),
        corner_radius.unwrap_or(0.0),
        &holes,
    )
}

#[tauri::command]
pub fn screen_view_clear(
    state: State<'_, AppState>,
    manager: State<'_, Arc<ScreenShareManager>>,
    view_id: String,
) -> Result<(), ApiError> {
    manager.clear_view(state.active_engine(), &view_id)
}

/// Rotate the Android activity for the screen-share viewer.
///
/// `mode`: "auto" (system default), "portrait", "landscape".
/// Watching a remote screen is the one place where landscape matters; the
/// call is ignored on desktop, where the window manager owns orientation.
#[tauri::command]
pub fn screen_view_orientation(mode: String) -> Result<(), ApiError> {
    let code = match mode.as_str() {
        "portrait" => 1,
        "landscape" => 2,
        _ => 0,
    };
    #[cfg(target_os = "android")]
    {
        set_activity_orientation(code).map_err(|error| {
            ApiError::new("screen_orientation_failed", format!("切换屏幕方向失败：{error}"))
        })?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = code;
    }
    Ok(())
}

#[cfg(target_os = "android")]
fn set_activity_orientation(code: i32) -> Result<(), String> {
    use jni::objects::{JClass, JObject, JValue};

    let context = ndk_context::android_context();
    // SAFETY: ndk-context hands out the process-wide JavaVM and application
    // context; both outlive any call made here.
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }.map_err(|e| e.to_string())?;
    let mut env = vm
        .attach_current_thread_permanently()
        .map_err(|e| e.to_string())?;
    env.with_local_frame(8, |env| -> jni::errors::Result<()> {
        // Native threads resolve classes through the system loader, which
        // cannot see the app's Kotlin classes: ask the app loader instead.
        let jctx = unsafe { JObject::from_raw(context.context().cast()) };
        let loader = env
            .call_method(&jctx, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let name = env.new_string("com.lume.client.MainActivity")?;
        let class = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&name)],
            )?
            .l()?;
        env.call_static_method(
            JClass::from(class),
            "setScreenOrientation",
            "(I)V",
            &[JValue::Int(code)],
        )?;
        Ok(())
    })
    .map_err(|e| e.to_string())
}

/// Enter/leave Android immersive fullscreen for the screen-share viewer.
///
/// On desktop the window fullscreen is handled by the webview (`setFullscreen`),
/// so this command is a no-op there.
#[tauri::command]
pub fn screen_view_fullscreen(on: bool) -> Result<(), ApiError> {
    #[cfg(target_os = "android")]
    {
        set_activity_immersive(on).map_err(|error| {
            ApiError::new("screen_fullscreen_failed", format!("切换全屏失败：{error}"))
        })?;
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = on;
    }
    Ok(())
}

#[cfg(target_os = "android")]
fn set_activity_immersive(on: bool) -> Result<(), String> {
    use jni::objects::{JClass, JObject, JValue};

    let context = ndk_context::android_context();
    // SAFETY: ndk-context hands out the process-wide JavaVM and application
    // context; both outlive any call made here.
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }.map_err(|e| e.to_string())?;
    let mut env = vm
        .attach_current_thread_permanently()
        .map_err(|e| e.to_string())?;
    env.with_local_frame(8, |env| -> jni::errors::Result<()> {
        let jctx = unsafe { JObject::from_raw(context.context().cast()) };
        let loader = env
            .call_method(&jctx, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let name = env.new_string("com.lume.client.MainActivity")?;
        let class = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::Object(&name)],
            )?
            .l()?;
        env.call_static_method(
            JClass::from(class),
            "setImmersiveFullscreen",
            "(Z)V",
            &[JValue::Bool(on as u8)],
        )?;
        Ok(())
    })
    .map_err(|e| e.to_string())
}

/// Open the Android system picture-in-picture window for the current screen share.
#[tauri::command]
pub fn screen_view_pip() -> Result<(), ApiError> {
    #[cfg(target_os = "android")]
    {
        enter_android_pip().map_err(|error| {
            ApiError::new("screen_pip_failed", format!("打开画中画失败：{error}"))
        })?;
    }
    Ok(())
}

#[cfg(target_os = "android")]
fn enter_android_pip() -> Result<(), String> {
    use jni::objects::{JClass, JObject};

    let context = ndk_context::android_context();
    // SAFETY: ndk-context hands out the process-wide JavaVM and application
    // context; both outlive any call made here.
    let vm = unsafe { jni::JavaVM::from_raw(context.vm().cast()) }.map_err(|e| e.to_string())?;
    let mut env = vm
        .attach_current_thread_permanently()
        .map_err(|e| e.to_string())?;
    env.with_local_frame(8, |env| -> jni::errors::Result<()> {
        let jctx = unsafe { JObject::from_raw(context.context().cast()) };
        let loader = env
            .call_method(&jctx, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let name = env.new_string("com.lume.client.MainActivity")?;
        let class = env
            .call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[jni::objects::JValue::Object(&name)],
            )?
            .l()?;
        env.call_static_method(JClass::from(class), "enterPictureInPicture", "()V", &[])?;
        Ok(())
    })
    .map_err(|e| e.to_string())
}

#[cfg(windows)]
mod imp {
    use std::collections::{HashMap, HashSet};
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    use tauri::{AppHandle, Emitter, Manager};

    use super::{
        emit_event, ScreenAudioApp, ScreenMetricsPayload, ScreenShareEventPayload,
        ScreenShareOptions, ScreenShareState, ScreenSnapshotResult, ScreenSource, ScreenViewMetrics,
    };
    use crate::agora::{self, AgoraEngine, AgoraEvent, AgoraEventKind, ScreenSourceRecord};
    use crate::api::ApiError;
    use crate::commands::AppState;

    fn now_ms() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis() as i64)
            .unwrap_or(0)
    }

    fn sanitize_options(options: &ScreenShareOptions) -> (i32, i32, i32, bool) {
        let fps = options.fps.clamp(5, 60) as i32;
        let max_width = options.max_width.clamp(320, 3840) as i32;
        let max_height = options.max_height.clamp(240, 2160) as i32;
        (fps, max_width, max_height, options.capture_cursor)
    }

    fn map_source(record: &ScreenSourceRecord) -> ScreenSource {
        let is_window = record.kind == 1;
        ScreenSource {
            id: record.id.clone(),
            kind: if is_window { "window" } else { "screen" }.to_owned(),
            title: record.title.clone(),
            display_id: if is_window {
                None
            } else {
                Some(record.display_id.max(0) as u32)
            },
            width: record.width.max(0) as u32,
            height: record.height.max(0) as u32,
            primary: record.primary,
            process_id: if is_window && record.process_id > 0 {
                Some(record.process_id as u32)
            } else {
                None
            },
            app_name: if is_window && !record.app_name.is_empty() {
                Some(record.app_name.clone())
            } else {
                None
            },
            thumbnail_data_url: None,
        }
    }

    fn parse_window_handle(source_id: &str) -> Option<u64> {
        source_id.strip_prefix("window:")?.parse::<u64>().ok()
    }

    fn ensure_source(
        inner: &mut Inner,
        source_id: &str,
    ) -> Result<ScreenSourceRecord, ApiError> {
        if let Some(record) = inner.sources.get(source_id) {
            return Ok(record.clone());
        }
        let records = agora::enumerate_screen_sources().map_err(|error| {
            ApiError::new(
                "screen_sources_failed",
                format!("获取屏幕源失败：{error}"),
            )
        })?;
        inner.sources = records
            .iter()
            .map(|record| (record.id.clone(), record.clone()))
            .collect();
        inner.sources.get(source_id).cloned().ok_or_else(|| {
            ApiError::new("screen_source_not_found", "屏幕源已不存在，请重新选择")
        })
    }

    /// Parse the optional audio selection into the native enum code and a
    /// normalized mode string stored in `ScreenShareState.audio_mode`.
    fn parse_audio_mode(options: &ScreenShareOptions) -> Result<(i32, String), ApiError> {
        let mode = options
            .audio
            .as_ref()
            .map(|audio| audio.mode.trim().to_ascii_lowercase())
            .unwrap_or_else(|| "none".to_owned());
        let code = match mode.as_str() {
            "none" | "" => 0,
            "system" => 1,
            "app" => 2,
            _ => {
                return Err(ApiError::new(
                    "screen_share_audio_invalid",
                    "无效的共享音频模式",
                ))
            }
        };
        Ok((code, if mode.is_empty() { "none".to_owned() } else { mode }))
    }

    /// Screen-space geometry for an overlay view. `zoom` enlarges the window
    /// around the centre of the view rect and the window region clips it back
    /// to the rect, so zoomed content never covers UI outside the view.
    fn layout_for_view(
        entry: &ViewEntry,
        origin_x: i32,
        origin_y: i32,
    ) -> (i32, i32, i32, i32, i32, i32, i32, i32) {
        let zoom = if entry.zoom.is_finite() {
            entry.zoom.clamp(1.0, 5.0)
        } else {
            1.0
        };
        let w = (entry.width as f64 * zoom).round().max(1.0) as i32;
        let h = (entry.height as f64 * zoom).round().max(1.0) as i32;
        let screen_x = origin_x + entry.x;
        let screen_y = origin_y + entry.y;
        if zoom <= 1.001 {
            return (screen_x, screen_y, w, h, 0, 0, w, h);
        }
        let sx = screen_x + entry.width / 2 - w / 2 + entry.pan_x;
        let sy = screen_y + entry.height / 2 - h / 2 + entry.pan_y;
        let left = (screen_x - sx).max(0);
        let top = (screen_y - sy).max(0);
        let right = (screen_x + entry.width - sx).min(w);
        let bottom = (screen_y + entry.height - sy).min(h);
        if right <= left || bottom <= top {
            return (sx, sy, w, h, 0, 0, 0, 0);
        }
        (sx, sy, w, h, left, top, right, bottom)
    }

    /// Translate the entry's viewport-space holes into window-local rects of
    /// the overlay HWND, clipped to the overlay surface.
    fn overlay_region_holes(
        entry: &ViewEntry,
        origin_x: i32,
        origin_y: i32,
        sx: i32,
        sy: i32,
        width: i32,
        height: i32,
    ) -> Vec<[i32; 4]> {
        let mut out = Vec::new();
        for hole in &entry.holes {
            let x1 = (origin_x + hole[0] - sx).clamp(0, width);
            let y1 = (origin_y + hole[1] - sy).clamp(0, height);
            let x2 = (origin_x + hole[2] - sx).clamp(0, width);
            let y2 = (origin_y + hole[3] - sy).clamp(0, height);
            if x2 - x1 >= 2 && y2 - y1 >= 2 {
                out.push([x1, y1, x2, y2]);
            }
        }
        out
    }

    fn flatten_holes(holes: &[[i32; 4]]) -> Vec<i32> {
        holes.iter().flatten().copied().collect()
    }

    struct ActiveShare {
        source_id: String,
        source_title: String,
        source_name: &'static str,
        started_at: i64,
        width: u32,
        height: u32,
        options: ScreenShareOptions,
        audio_mode: String,
        audio_active: bool,
        paused: bool,
        switching: bool,
        allow_remote_snapshot: bool,
    }

    #[derive(Debug, Clone)]
    struct RemoteShare {
        first_frame: bool,
        /// The remote stream reached DECODING (or delivered a frame) in the
        /// current publishing generation. Used to emit `first-frame` only
        /// once a view is actually bound to the remote canvas.
        decoded: bool,
        account: Option<String>,
        stream_type: &'static str,
        paused: bool,
        switching: bool,
        allow_snapshot: bool,
    }

    #[derive(Debug, Clone)]
    struct ViewEntry {
        hwnd: u64,
        /// `None` = local preview, `Some(uid)` = a remote participant.
        uid: Option<u32>,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        visible: bool,
        stream_type: Option<String>,
        zoom: f64,
        pan_x: i32,
        pan_y: i32,
        fullscreen: bool,
        corner_radius: i32,
        /// HTML overlay rects (viewport CSS px, [x1, y1, x2, y2]) that must
        /// stay visible above the native video window.
        holes: Vec<[i32; 4]>,
    }

    #[derive(Clone, PartialEq)]
    struct OverlayGeom {
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        visible: bool,
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
        radius: i32,
        holes: Vec<[i32; 4]>,
    }

    struct PendingSnapshot {
        uid: u32,
        result: Option<Result<(), String>>,
    }

    #[derive(Default)]
    struct Inner {
        active: Option<ActiveShare>,
        starting: bool,
        stopping: bool,
        /// Bumped whenever the voice session ends so an in-flight start can
        /// detect that it must roll back.
        generation: u64,
        sources: HashMap<String, ScreenSourceRecord>,
        views: HashMap<String, ViewEntry>,
        remotes: HashMap<u32, RemoteShare>,
        accounts: HashMap<u32, String>,
        local_uid: Option<u32>,
        pending_first_frame: bool,
        pending_capture_error: Option<String>,
        /// Number of intentional `stop_screen_capture()` calls whose
        /// `LOCAL_VIDEO_STREAM_STATE_STOPPED` callback should be ignored.
        expected_stops: u32,
        /// Set while music mode asks us to keep sharing video but mute the
        /// shared system/app audio.
        music_mode_suppressed: bool,
        /// Per-uid quality override: `"high"` / `"low"` / `"auto"`.
        quality_overrides: HashMap<u32, String>,
        /// Snapshot requests waiting for `onSnapshotTaken` (keyed by path).
        pending_snapshots: HashMap<String, PendingSnapshot>,
    }

    /// Flip `first_frame` on a tracked remote share. Returns true only for the
    /// first call within a publishing generation.
    fn mark_remote_ready(inner: &mut Inner, uid: u32) -> bool {
        match inner.remotes.get_mut(&uid) {
            Some(remote) if !remote.first_frame => {
                remote.first_frame = true;
                remote.decoded = true;
                true
            }
            _ => false,
        }
    }

    /// Owns screen-share state, native overlays and the Agora video bindings.
    pub struct ScreenShareManager {
        app: AppHandle,
        inner: Arc<Mutex<Inner>>,
    }

    /// Keeps native video overlays glued to the main window.
    ///
    /// Overlays are owned top-level popups positioned in screen coordinates.
    /// Nothing notifies them when the main window moves, resizes or gets
    /// minimized, and the frontend only re-syncs when the DOM rect changes, so
    /// a light poll repositions every visible overlay (and hides them while
    /// the main window is minimized).
    fn spawn_overlay_tracker(app: AppHandle, inner: Arc<Mutex<Inner>>) {
        let spawned = std::thread::Builder::new()
            .name("lume-screen-overlay".to_owned())
            .spawn(move || {
                // Last geometry pushed to each overlay. The poll still runs at
                // 5 Hz, but the Win32 calls below (SetWindowPos plus
                // SetWindowRgn with a fresh region) are only made when the
                // geometry actually changed: pushing unchanged state every
                // tick kept the UI thread busy for as long as a share lived.
                let mut last: HashMap<u64, OverlayGeom> = HashMap::new();
                loop {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    let window = app.get_webview_window("main");
                    let (parent, minimized) = match window {
                        Some(window) => {
                            let hwnd = window.hwnd().map(|h| h.0 as usize as u64).unwrap_or(0);
                            (hwnd, window.is_minimized().unwrap_or(false))
                        }
                        None => (0, true),
                    };
                    if parent == 0 {
                        continue;
                    }
                    let (origin_x, origin_y) = agora::client_origin(parent);
                    let updates: Vec<(u64, OverlayGeom)> = {
                        let Ok(guard) = inner.lock() else {
                            continue;
                        };
                        if guard.views.is_empty() {
                            last.clear();
                            continue;
                        }
                        let active_paused = guard
                            .active
                            .as_ref()
                            .map(|active| active.paused)
                            .unwrap_or(false);
                        guard
                            .views
                            .values()
                            .filter(|entry| entry.hwnd != 0)
                            .map(|entry| {
                                let paused = match entry.uid {
                                    None => active_paused,
                                    Some(uid) => guard
                                        .remotes
                                        .get(&uid)
                                        .map(|remote| remote.paused)
                                        .unwrap_or(false),
                                };
                                let (x, y, width, height, left, top, right, bottom) =
                                    layout_for_view(entry, origin_x, origin_y);
                                let holes =
                                    overlay_region_holes(entry, origin_x, origin_y, x, y, width, height);
                                (
                                    entry.hwnd,
                                    OverlayGeom {
                                        x,
                                        y,
                                        width,
                                        height,
                                        visible: entry.visible && !minimized && !paused,
                                        left,
                                        top,
                                        right,
                                        bottom,
                                        radius: entry.corner_radius,
                                        holes,
                                    },
                                )
                            })
                            .collect()
                    };
                    // Never hold the state lock while calling into Win32: the
                    // overlay window lives on the main thread, and SetWindowPos
                    // may block on it while the main thread waits for this lock.
                    for (hwnd, geom) in &updates {
                        if last.get(hwnd) == Some(geom) {
                            continue;
                        }
                        let _ = agora::overlay_update(
                            *hwnd, geom.x, geom.y, geom.width, geom.height, geom.visible,
                        );
                        let flat = flatten_holes(&geom.holes);
                        let _ = agora::set_overlay_region(
                            *hwnd, geom.left, geom.top, geom.right, geom.bottom, geom.radius,
                            &flat,
                        );
                        last.insert(*hwnd, geom.clone());
                    }
                    last.retain(|hwnd, _| updates.iter().any(|(id, _)| *id == *hwnd));
                }
            });
        if let Err(error) = spawned {
            log::warn!("failed to start screen overlay tracker: {error}");
        }
    }

    /// Emit `screen-metrics` about once per second while any share exists.
    fn spawn_metrics_ticker(app: AppHandle, inner: Arc<Mutex<Inner>>) {
        let spawned = std::thread::Builder::new()
            .name("lume-screen-metrics".to_owned())
            .spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_secs(1));
                let live = inner
                    .lock()
                    .map(|guard| guard.active.is_some() || !guard.views.is_empty())
                    .unwrap_or(false);
                if !live {
                    continue;
                }
                if let Some(manager) = app.try_state::<Arc<ScreenShareManager>>() {
                    if let Ok(payload) = manager.metrics() {
                        let _ = app.emit("screen-metrics", payload);
                    }
                }
            });
        if let Err(error) = spawned {
            log::warn!("failed to start screen metrics ticker: {error}");
        }
    }

    impl ScreenShareManager {
        pub fn new(app: AppHandle) -> Self {
            let inner = Arc::new(Mutex::new(Inner::default()));
            spawn_overlay_tracker(app.clone(), Arc::clone(&inner));
            spawn_metrics_ticker(app.clone(), Arc::clone(&inner));
            Self {
                app,
                inner,
            }
        }

        fn lock(&self) -> Result<std::sync::MutexGuard<'_, Inner>, ApiError> {
            self.inner
                .lock()
                .map_err(|_| ApiError::new("screen_share_busy", "屏幕分享状态异常，请重试"))
        }

        fn current_engine(&self) -> Option<Arc<AgoraEngine>> {
            self.app
                .try_state::<AppState>()
                .and_then(|state| state.active_engine())
        }

        fn parent_hwnd(&self) -> Result<u64, ApiError> {
            let window = self.app.get_webview_window("main").ok_or_else(|| {
                ApiError::new("screen_share_no_window", "主窗口不可用，无法显示共享画面")
            })?;
            let hwnd = window.hwnd().map_err(|error| {
                ApiError::new(
                    "screen_share_no_window",
                    format!("无法获取主窗口句柄：{error}"),
                )
            })?;
            Ok(hwnd.0 as usize as u64)
        }

        /// Overlay windows must be destroyed on the UI thread that owns the
        /// parent window; event/monitor threads schedule this instead.
        fn destroy_overlay_queued(&self, hwnd: u64) {
            if hwnd == 0 {
                return;
            }
            if let Err(error) = self
                .app
                .run_on_main_thread(move || agora::overlay_destroy(hwnd))
            {
                log::warn!("failed to schedule overlay destroy: {error}");
                agora::overlay_destroy(hwnd);
            }
        }

        fn state_of(&self, inner: &Inner) -> ScreenShareState {
            match inner.active.as_ref() {
                Some(active) => ScreenShareState {
                    active: true,
                    sharing: true,
                    source_id: Some(active.source_id.clone()),
                    source_title: Some(active.source_title.clone()),
                    source_name: Some(active.source_name.to_owned()),
                    started_at: Some(active.started_at),
                    uid: inner.local_uid,
                    width: Some(active.width),
                    height: Some(active.height),
                    paused: active.paused,
                    audio_mode: active.audio_mode.clone(),
                    audio_active: active.audio_active,
                    switching: active.switching,
                    allow_remote_snapshot: active.allow_remote_snapshot,
                },
                None => ScreenShareState::inactive(),
            }
        }

        /// Enumerate displays + shareable windows and refresh the source cache.
        pub fn sources(&self) -> Result<Vec<ScreenSource>, ApiError> {
            let records = agora::enumerate_screen_sources().map_err(|error| {
                ApiError::new(
                    "screen_sources_failed",
                    format!("获取屏幕源失败：{error}"),
                )
            })?;
            if let Ok(mut inner) = self.inner.lock() {
                inner.sources = records
                    .iter()
                    .map(|record| (record.id.clone(), record.clone()))
                    .collect();
            }
            Ok(records.iter().map(map_source).collect())
        }

        pub fn state(&self) -> Result<ScreenShareState, ApiError> {
            let inner = self.lock()?;
            Ok(self.state_of(&inner))
        }

        fn emit_state(&self, state: ScreenShareState) {
            emit_event(
                &self.app,
                ScreenShareEventPayload {
                    state: Some(state),
                    ..ScreenShareEventPayload::base("state", 0)
                },
            );
        }

        fn send_control(&self, engine: &AgoraEngine, message: &str) {
            if let Err(error) = engine.share_send_message(message) {
                log::warn!("failed to send share control message: {error}");
            }
        }

        /// Pause the active screen share without dropping the share entry.
        /// The screen track is unpublished and shared audio is suppressed; the
        /// capture stays alive so resume is instantaneous.
        pub fn pause(&self, engine: Option<Arc<AgoraEngine>>) -> Result<(), ApiError> {
            let state = {
                let mut inner = self.lock()?;
                let Some(active) = inner.active.as_mut() else {
                    return Err(ApiError::new(
                        "screen_share_not_active",
                        "当前没有正在进行的屏幕分享",
                    ));
                };
                if active.paused {
                    return Ok(());
                }
                active.paused = true;
                active.audio_active = false;
                self.state_of(&inner)
            };
            if let Some(engine) = engine.as_deref() {
                self.send_control(engine, r#"{"t":"lume-share","a":"paused"}"#);
                let _ = engine.set_screen_publish(false);
                let _ = engine.share_set_audio_suppressed(true);
            }
            self.emit_state(state);
            Ok(())
        }

        pub fn resume(&self, engine: Option<Arc<AgoraEngine>>) -> Result<(), ApiError> {
            let Some(engine) = engine else {
                return Err(ApiError::new(
                    "screen_share_no_voice_session",
                    "当前未加入语音，无法恢复屏幕分享",
                ));
            };
            let was_paused = {
                let inner = self.lock()?;
                inner.active.as_ref().map(|active| active.paused).unwrap_or(false)
            };
            if !was_paused {
                return Ok(());
            }
            if let Err(error) = engine.set_screen_publish(true) {
                return Err(ApiError::new(
                    "screen_share_resume_failed",
                    format!("恢复屏幕分享失败：{error}"),
                ));
            }
            let state = {
                let mut inner = self.lock()?;
                let music_suppressed = inner.music_mode_suppressed;
                let Some(active) = inner.active.as_mut() else {
                    return Err(ApiError::new(
                        "screen_share_not_active",
                        "当前没有正在进行的屏幕分享",
                    ));
                };
                active.paused = false;
                let has_audio = active.audio_mode != "none";
                if has_audio {
                    let _ = engine.share_set_audio_suppressed(music_suppressed);
                }
                active.audio_active = has_audio && !music_suppressed;
                self.state_of(&inner)
            };
            self.send_control(&engine, r#"{"t":"lume-share","a":"resumed"}"#);
            self.emit_state(state);
            Ok(())
        }

        /// Switch the captured source in place. Emits a `switching` state,
        /// keeps the share entry alive, and rolls back to the old source on
        /// failure.
        pub fn switch_source(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            source_id: &str,
            options: Option<ScreenShareOptions>,
        ) -> Result<(), ApiError> {
            let Some(engine) = engine else {
                return Err(ApiError::new(
                    "screen_share_no_voice_session",
                    "当前未加入语音，无法切换屏幕分享",
                ));
            };
            let (record, old_record, switch_options, state) = {
                let mut inner = self.lock()?;
                let Some(active) = inner.active.as_ref() else {
                    return Err(ApiError::new(
                        "screen_share_not_active",
                        "当前没有正在进行的屏幕分享",
                    ));
                };
                if active.paused {
                    return Err(ApiError::new(
                        "screen_share_paused",
                        "屏幕分享已暂停，请先恢复再切换",
                    ));
                }
                if active.switching || inner.starting || inner.stopping {
                    return Err(ApiError::new(
                        "screen_share_busy",
                        "屏幕分享正在切换，请稍候再试",
                    ));
                }
                let old_source_id = active.source_id.clone();
                let switch_options = options.unwrap_or_else(|| active.options.clone());
                let record = ensure_source(&mut inner, source_id)?;
                let old_record = inner.sources.get(&old_source_id).cloned().ok_or_else(|| {
                    ApiError::new("screen_source_not_found", "原屏幕源已不存在")
                })?;
                if let Some(active) = inner.active.as_mut() {
                    active.switching = true;
                }
                inner.expected_stops = inner.expected_stops.saturating_add(1);
                let state = self.state_of(&inner);
                (record, old_record, switch_options, state)
            };
            self.emit_state(state);
            let new_name = if record.kind == 1 { "window" } else { "screen" };
            self.send_control(
                &engine,
                &format!(r#"{{"t":"lume-share","a":"switching","name":"{new_name}"}}"#),
            );
            let (fps, max_width, max_height, capture_cursor) = sanitize_options(&switch_options);
            let display_id = if record.kind == 0 { record.display_id.max(0) } else { -1 };
            let window_handle = if record.kind == 1 {
                parse_window_handle(&record.id).unwrap_or(0)
            } else {
                0
            };
            let _ = engine.stop_screen_capture();
            let attempt = (|| -> Result<(), agora::AgoraError> {
                engine.start_screen_capture(
                    record.kind,
                    display_id,
                    window_handle,
                    fps,
                    max_width,
                    max_height,
                    capture_cursor,
                )?;
                engine.start_preview()?;
                engine.set_screen_publish(true)?;
                Ok(())
            })();
            if attempt.is_ok() {
                let state = {
                    let mut inner = self.lock()?;
                    if let Some(active) = inner.active.as_mut() {
                        active.source_id = record.id.clone();
                        active.source_title = record.title.clone();
                        active.source_name = new_name;
                        active.width = record.width.max(0) as u32;
                        active.height = record.height.max(0) as u32;
                        active.options = switch_options;
                        active.switching = false;
                    }
                    self.state_of(&inner)
                };
                self.emit_state(state);
                self.send_control(
                    &engine,
                    &format!(r#"{{"t":"lume-share","a":"switched","name":"{new_name}"}}"#),
                );
                return Ok(());
            }
            // Roll back to the old source so a failed switch never leaves the
            // share without a capture.
            let old_name = if old_record.kind == 1 { "window" } else { "screen" };
            let old_display = if old_record.kind == 0 { old_record.display_id.max(0) } else { -1 };
            let old_window = if old_record.kind == 1 {
                parse_window_handle(&old_record.id).unwrap_or(0)
            } else {
                0
            };
            let restored = engine
                .start_screen_capture(
                    old_record.kind,
                    old_display,
                    old_window,
                    fps,
                    max_width,
                    max_height,
                    capture_cursor,
                )
                .and_then(|_| engine.start_preview())
                .and_then(|_| engine.set_screen_publish(true));
            if restored.is_ok() {
                let state = {
                    let mut inner = self.lock()?;
                    if let Some(active) = inner.active.as_mut() {
                        active.switching = false;
                    }
                    self.state_of(&inner)
                };
                self.emit_state(state);
                self.send_control(
                    &engine,
                    &format!(r#"{{"t":"lume-share","a":"switched","name":"{old_name}"}}"#),
                );
            } else {
                self.send_control(&engine, r#"{"t":"lume-share","a":"ended"}"#);
                self.fail_capture(Some(&engine), "切换屏幕分享失败，请重新分享");
            }
            Err(ApiError::new("screen_share_switch_failed", "切换屏幕分享失败"))
        }

        pub fn audio_suppress(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            suppressed: bool,
        ) -> Result<(), ApiError> {
            let state = {
                let mut inner = self.lock()?;
                let music_suppressed = inner.music_mode_suppressed;
                let Some(active) = inner.active.as_mut() else {
                    return Err(ApiError::new(
                        "screen_share_not_active",
                        "当前没有正在进行的屏幕分享",
                    ));
                };
                if let Some(engine) = engine.as_deref() {
                    let _ = engine.share_set_audio_suppressed(suppressed || music_suppressed);
                }
                active.audio_active =
                    active.audio_mode != "none" && !suppressed && !active.paused && !music_suppressed;
                self.state_of(&inner)
            };
            self.emit_state(state);
            Ok(())
        }

        pub fn set_snapshot_allowed(&self, allowed: bool) -> Result<(), ApiError> {
            let state = {
                let mut inner = self.lock()?;
                let Some(active) = inner.active.as_mut() else {
                    return Err(ApiError::new(
                        "screen_share_not_active",
                        "当前没有正在进行的屏幕分享",
                    ));
                };
                active.allow_remote_snapshot = allowed;
                self.state_of(&inner)
            };
            if let Some(engine) = self.current_engine() {
                self.send_control(
                    &engine,
                    &format!(r#"{{"t":"lume-share","a":"perm","allow":{allowed}}}"#),
                );
            }
            self.emit_state(state);
            Ok(())
        }

        pub fn set_remote_quality(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            uid: u32,
            quality: &str,
        ) -> Result<(), ApiError> {
            let quality = quality.to_ascii_lowercase();
            if !matches!(quality.as_str(), "high" | "low") {
                return Err(ApiError::new(
                    "screen_quality_invalid",
                    "无效的画面质量设置",
                ));
            }
            {
                let mut inner = self.lock()?;
                if !inner.remotes.contains_key(&uid) {
                    return Err(ApiError::new(
                        "screen_view_unknown",
                        "该参与者当前没有共享画面",
                    ));
                }
                inner.quality_overrides.insert(uid, quality.clone());
            }
            if let Some(engine) = engine.as_deref() {
                let _ = engine.share_set_remote_stream_type(
                    uid,
                    if quality == "low" { 1 } else { 0 },
                );
            }
            Ok(())
        }

        pub fn metrics(&self) -> Result<ScreenMetricsPayload, ApiError> {
            let engine = self.current_engine();
            let stats = engine
                .as_deref()
                .map(|engine| engine.share_get_stats())
                .unwrap_or_default();
            let inner = self.lock()?;
            let remote_count = inner.remotes.len();
            let mut views = Vec::new();
            for entry in inner.views.values() {
                let manual = entry
                    .uid
                    .and_then(|uid| inner.quality_overrides.get(&uid).cloned());
                let auto_low = manual.is_none()
                    && entry.uid.is_some()
                    && (remote_count > 1 || stats.rx_loss_rate >= 10 || stats.rtt_ms >= 300);
                let quality = match manual.as_deref() {
                    Some("low") => "low",
                    Some("high") => "high",
                    _ if auto_low => "low",
                    _ => "high",
                };
                if let (Some(uid), Some(engine)) = (entry.uid, engine.as_deref()) {
                    let _ = engine
                        .share_set_remote_stream_type(uid, if quality == "low" { 1 } else { 0 });
                }
                let (width, height) = if entry.uid.is_some() && stats.remote_width > 0 {
                    (stats.remote_width as u32, stats.remote_height as u32)
                } else {
                    (entry.width.max(0) as u32, entry.height.max(0) as u32)
                };
                views.push(ScreenViewMetrics {
                    uid: entry.uid,
                    local: entry.uid.is_none(),
                    stream_type: entry
                        .stream_type
                        .clone()
                        .unwrap_or_else(|| "screen".to_owned()),
                    width,
                    height,
                    fps: if entry.uid.is_none() {
                        stats.local_fps.max(0) as u32
                    } else {
                        stats.remote_fps.max(0) as u32
                    },
                    bitrate_kbps: if entry.uid.is_none() {
                        stats.local_bitrate_kbps.max(0) as u32
                    } else {
                        stats.remote_bitrate_kbps.max(0) as u32
                    },
                    rtt_ms: Some(stats.rtt_ms.max(0) as u32),
                    loss_rate: Some(stats.rx_loss_rate as f32),
                    quality: quality.to_owned(),
                    auto_low,
                });
            }
            Ok(ScreenMetricsPayload {
                views,
                at: now_ms(),
            })
        }

        pub fn audio_apps(&self) -> Result<Vec<ScreenAudioApp>, ApiError> {
            Ok(agora::list_audio_apps()
                .into_iter()
                .filter(|app| app.process_id > 0 && !app.app_name.is_empty())
                .map(|app| ScreenAudioApp {
                    process_id: app.process_id as u32,
                    app_name: app.app_name,
                })
                .collect())
        }

        /// Music mode toggles: mute the shared system/app audio while music
        /// mode is on, without touching the screen video.
        pub fn set_music_mode(&self, enabled: bool) {
            let state = {
                let Ok(mut inner) = self.lock() else {
                    return;
                };
                inner.music_mode_suppressed = enabled;
                if let Some(active) = inner.active.as_mut() {
                    active.audio_active =
                        active.audio_mode != "none" && !active.paused && !enabled;
                }
                self.state_of(&inner)
            };
            if let Some(engine) = self.current_engine() {
                let _ = engine.share_set_audio_suppressed(enabled);
            }
            self.emit_state(state);
        }

        /// On a connection reconnect, fully stop the local share and do not
        /// resume it automatically (the user re-shares explicitly).
        pub fn stop_for_reconnect(&self) {
            let engine = self.current_engine();
            let active = self
                .lock()
                .map(|inner| inner.active.is_some())
                .unwrap_or(false);
            if active {
                let _ = self.stop(engine);
            }
        }

        /// Take a PNG snapshot of a bound remote view via Agora's native
        /// `takeSnapshot` path. Local preview snapshots are not supported by
        /// this build (the frontend hides the button for local views).
        pub fn snapshot(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            view_id: &str,
            label: Option<&str>,
        ) -> Result<ScreenSnapshotResult, ApiError> {
            let Some(engine) = engine else {
                return Err(ApiError::new(
                    "screen_share_no_voice_session",
                    "当前未加入语音，无法截图",
                ));
            };
            let uid = {
                let inner = self.lock()?;
                let view = inner.views.get(view_id).ok_or_else(|| {
                    ApiError::new("screen_view_not_found", "共享画面视图不存在")
                })?;
                match view.uid {
                    Some(uid) => uid,
                    None => {
                        return Err(ApiError::new(
                            "screen_snapshot_local_unsupported",
                            "本地预览暂不支持截图",
                        ))
                    }
                }
            };
            let mut dir = self
                .app
                .path()
                .app_data_dir()
                .map_err(|error| {
                    ApiError::new("screen_snapshot_failed", format!("无法定位截图目录：{error}"))
                })?;
            dir.push("screen-snapshots");
            std::fs::create_dir_all(&dir).map_err(|error| {
                ApiError::new("screen_snapshot_failed", format!("创建截图目录失败：{error}"))
            })?;
            let safe_label: String = label
                .unwrap_or("screen")
                .chars()
                .filter(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
                .take(24)
                .collect();
            let safe_label = if safe_label.is_empty() {
                "screen".to_owned()
            } else {
                safe_label
            };
            let path = dir.join(format!("lume-snapshot-{uid}-{}-{safe_label}.png", now_ms()));
            let path_text = path.to_string_lossy().into_owned();
            {
                let mut inner = self.lock()?;
                inner.pending_snapshots.insert(
                    path_text.clone(),
                    PendingSnapshot {
                        uid,
                        result: None,
                    },
                );
            }
            if let Err(error) = engine.share_take_snapshot(uid, &path_text) {
                if let Ok(mut inner) = self.lock() {
                    inner.pending_snapshots.remove(&path_text);
                }
                return Err(ApiError::new(
                    "screen_snapshot_failed",
                    format!("截图失败：{error}"),
                ));
            }
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
            loop {
                let result = {
                    let inner = self.lock()?;
                    inner
                        .pending_snapshots
                        .get(&path_text)
                        .and_then(|pending| pending.result.clone())
                };
                if let Some(result) = result {
                    if let Ok(mut inner) = self.lock() {
                        inner.pending_snapshots.remove(&path_text);
                    }
                    match result {
                        Ok(()) => {
                            return Ok(ScreenSnapshotResult {
                                path: path_text,
                                at: now_ms(),
                            })
                        }
                        Err(error) => {
                            return Err(ApiError::new("screen_snapshot_failed", error))
                        }
                    }
                }
                if std::time::Instant::now() >= deadline {
                    if let Ok(mut inner) = self.lock() {
                        inner.pending_snapshots.remove(&path_text);
                    }
                    return Err(ApiError::new(
                        "screen_snapshot_failed",
                        "截图超时，请重试",
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }

        pub fn reveal_snapshot(&self, path: &str) -> Result<(), ApiError> {
            if !std::path::Path::new(path).is_file() {
                return Err(ApiError::new(
                    "screen_snapshot_not_found",
                    "截图文件不存在",
                ));
            }
            let argument = format!("/select,{path}");
            std::process::Command::new("explorer.exe")
                .arg(argument)
                .spawn()
                .map_err(|error| {
                    ApiError::new(
                        "screen_snapshot_reveal_failed",
                        format!("打开截图位置失败：{error}"),
                    )
                })?;
            Ok(())
        }

        /// Start publishing a display or window. Runs the slow SDK capture calls
        /// without holding the manager lock so overlay sync stays responsive.
        pub fn start(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            source_id: &str,
            options: ScreenShareOptions,
        ) -> Result<ScreenShareState, ApiError> {
            let Some(engine) = engine else {
                return Err(ApiError::new(
                    "screen_share_no_voice_session",
                    "当前未加入语音，无法分享屏幕",
                ));
            };
            let (fps, max_width, max_height, capture_cursor) = sanitize_options(&options);
            let (audio_code, audio_mode) = parse_audio_mode(&options)?;
            let (record, generation) = {
                let mut inner = self.lock()?;
                if inner.active.is_some() {
                    return Err(ApiError::new(
                        "screen_share_already_active",
                        "已在分享屏幕，请先停止当前分享",
                    ));
                }
                if inner.starting || inner.stopping {
                    return Err(ApiError::new(
                        "screen_share_busy",
                        "屏幕分享正在切换，请稍候再试",
                    ));
                }
                let record = ensure_source(&mut inner, source_id)?;
                inner.starting = true;
                inner.pending_first_frame = false;
                inner.pending_capture_error = None;
                inner.music_mode_suppressed = false;
                (record, inner.generation)
            };
            let source_name = if record.kind == 1 { "window" } else { "screen" };
            let display_id = if record.kind == 0 {
                record.display_id.max(0)
            } else {
                -1
            };
            let window_handle = if record.kind == 1 {
                match parse_window_handle(&record.id) {
                    Some(handle) if handle != 0 => handle,
                    _ => {
                        if let Ok(mut inner) = self.inner.lock() {
                            inner.starting = false;
                        }
                        return Err(ApiError::new(
                            "screen_source_not_found",
                            "所选窗口已关闭，请重新选择",
                        ));
                    }
                }
            } else {
                0
            };
            let attempt = (|| -> Result<(), agora::AgoraError> {
                let _ = engine.enable_video();
                engine.start_screen_capture(
                    record.kind,
                    display_id,
                    window_handle,
                    fps,
                    max_width,
                    max_height,
                    capture_cursor,
                )?;
                if let Err(error) = engine.start_preview() {
                    let _ = engine.stop_screen_capture();
                    return Err(error);
                }
                if let Err(error) = engine.set_screen_publish(true) {
                    let _ = engine.stop_screen_capture();
                    return Err(error);
                }
                let _ = engine.share_enable_dual_stream(true);
                if audio_code != 0 {
                    let app_process_id = options
                        .audio
                        .as_ref()
                        .and_then(|audio| audio.app_process_id)
                        .map(|id| id as i32)
                        .unwrap_or(0);
                    if let Err(error) = engine.share_set_audio(audio_code, app_process_id) {
                        let _ = engine.stop_screen_capture();
                        return Err(error);
                    }
                }
                Ok(())
            })();
            if let Err(error) = attempt {
                let _ = engine.stop_screen_capture();
                if let Ok(mut inner) = self.inner.lock() {
                    inner.starting = false;
                    inner.pending_first_frame = false;
                    inner.pending_capture_error = None;
                }
                return Err(ApiError::new(
                    "screen_share_start_failed",
                    format!("开始屏幕分享失败：{error}"),
                ));
            }
            let (result, pending_first_frame) = {
                let mut inner = self.lock()?;
                inner.starting = false;
                if inner.generation != generation {
                    inner.pending_first_frame = false;
                    inner.pending_capture_error = None;
                    (
                        Err(ApiError::new(
                            "screen_share_no_voice_session",
                            "语音会话已结束，屏幕分享已取消",
                        )),
                        false,
                    )
                } else if let Some(message) = inner.pending_capture_error.take() {
                    inner.pending_first_frame = false;
                    (Err(ApiError::new("screen_share_start_failed", message)), false)
                } else {
                    inner.active = Some(ActiveShare {
                        source_id: record.id.clone(),
                        source_title: record.title.clone(),
                        source_name,
                        started_at: now_ms(),
                        width: record.width.max(0) as u32,
                        height: record.height.max(0) as u32,
                        options: options.clone(),
                        audio_mode: audio_mode.clone(),
                        audio_active: audio_code != 0,
                        paused: false,
                        switching: false,
                        allow_remote_snapshot: true,
                    });
                    let pending = std::mem::take(&mut inner.pending_first_frame);
                    (Ok(self.state_of(&inner)), pending)
                }
            };
            match result {
                Ok(state) => {
                    emit_event(
                        &self.app,
                        ScreenShareEventPayload {
                            state: Some(state.clone()),
                            ..ScreenShareEventPayload::base("state", 0)
                        },
                    );
                    if pending_first_frame {
                        emit_event(
                            &self.app,
                            ScreenShareEventPayload {
                                stream_type: Some(source_name),
                                ..ScreenShareEventPayload::base("first-frame", 0)
                            },
                        );
                    }
                    Ok(state)
                }
                Err(error) => {
                    let _ = engine.stop_screen_capture();
                    Err(error)
                }
            }
        }

        /// Stop publishing and tear down the local preview overlay. Remote
        /// participants' views stay untouched.
        pub fn stop(&self, engine: Option<Arc<AgoraEngine>>) -> Result<ScreenShareState, ApiError> {
            let (had_local, local_views) = {
                let mut inner = self.lock()?;
                if inner.starting {
                    return Err(ApiError::new(
                        "screen_share_busy",
                        "屏幕分享正在开始，请稍候再试",
                    ));
                }
                if inner.stopping {
                    return Ok(ScreenShareState::inactive());
                }
                inner.stopping = true;
                let had_active = inner.active.take().is_some();
                let keys: Vec<String> = inner
                    .views
                    .iter()
                    .filter(|(_, entry)| entry.uid.is_none())
                    .map(|(key, _)| key.clone())
                    .collect();
                let mut entries = Vec::new();
                for key in keys {
                    if let Some(entry) = inner.views.remove(&key) {
                        entries.push(entry);
                    }
                }
                (had_active, entries)
            };
            // Unpublishes the screen track, stops capture/preview and clears the
            // local canvas in the native adapter.
            if let Some(engine) = engine.as_deref() {
                if had_local {
                    self.send_control(engine, r#"{"t":"lume-share","a":"ended"}"#);
                }
                let _ = engine.stop_screen_capture();
                let _ = engine.share_set_audio(0, 0);
                let _ = engine.share_set_audio_suppressed(false);
                let _ = engine.share_enable_dual_stream(false);
            }
            for entry in &local_views {
                self.destroy_overlay_queued(entry.hwnd);
            }
            if let Ok(mut inner) = self.inner.lock() {
                inner.stopping = false;
                inner.pending_first_frame = false;
                inner.music_mode_suppressed = false;
                inner.quality_overrides.clear();
                inner.pending_snapshots.clear();
            }
            let state = ScreenShareState::inactive();
            if had_local || !local_views.is_empty() {
                emit_event(
                    &self.app,
                    ScreenShareEventPayload::base("unpublished", 0),
                );
                emit_event(
                    &self.app,
                    ScreenShareEventPayload {
                        state: Some(state.clone()),
                        ..ScreenShareEventPayload::base("state", 0)
                    },
                );
            }
            Ok(state)
        }

        /// Voice session ended (leave / replaced / lease lost / logout): drop
        /// every share binding and notify the UI. Idempotent.
        pub fn reset(&self) {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            let engine = self.current_engine();
            let had_active = inner.active.take().is_some();
            let had_local_view = inner.views.values().any(|entry| entry.uid.is_none());
            let destroy: Vec<u64> = inner
                .views
                .values()
                .filter(|entry| entry.hwnd != 0)
                .map(|entry| entry.hwnd)
                .collect();
            if let Some(engine) = engine.as_deref() {
                let _ = engine.setup_local_video(0);
                let _ = engine.stop_screen_capture();
                let _ = engine.share_set_audio(0, 0);
                let _ = engine.share_set_audio_suppressed(false);
                let _ = engine.share_enable_dual_stream(false);
                let remote_uids: HashSet<u32> = inner
                    .views
                    .values()
                    .filter_map(|entry| entry.uid)
                    .collect();
                for uid in remote_uids {
                    let _ = engine.setup_remote_video(uid, 0, 0);
                }
            }
            inner.views.clear();
            let remote_uids: Vec<u32> = inner.remotes.drain().map(|(uid, _)| uid).collect();
            inner.accounts.clear();
            inner.local_uid = None;
            inner.pending_first_frame = false;
            inner.pending_capture_error = None;
            inner.music_mode_suppressed = false;
            inner.quality_overrides.clear();
            inner.pending_snapshots.clear();
            inner.generation = inner.generation.wrapping_add(1);
            let state = ScreenShareState::inactive();
            drop(inner);
            for hwnd in destroy {
                self.destroy_overlay_queued(hwnd);
            }
            if had_active || had_local_view {
                emit_event(
                    &self.app,
                    ScreenShareEventPayload::base("unpublished", 0),
                );
                emit_event(
                    &self.app,
                    ScreenShareEventPayload {
                        state: Some(state),
                        ..ScreenShareEventPayload::base("state", 0)
                    },
                );
            }
            for uid in remote_uids {
                emit_event(
                    &self.app,
                    ScreenShareEventPayload::base("unpublished", uid),
                );
            }
        }

        fn remove_view_direct(&self, engine: Option<&AgoraEngine>, entry: &ViewEntry) {
            if let Some(engine) = engine {
                match entry.uid {
                    None => {
                        // Only detach the local canvas: the screen capture and
                        // preview keep running for the share session so a
                        // transient UI hide/re-mount does not interrupt frames.
                        let _ = engine.setup_local_video(0);
                    }
                    Some(uid) => {
                        let _ = engine.setup_remote_video(uid, 0, 0);
                    }
                }
            }
            if entry.hwnd != 0 {
                agora::overlay_destroy(entry.hwnd);
            }
        }

        /// Create / move / bind a native overlay for one projected view.
        /// Runs on the main thread (synchronous Tauri command) so child HWND
        /// creation and positioning happen on the window's owning thread.
        #[allow(clippy::too_many_arguments)]
        pub fn sync_view(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            view_id: &str,
            uid: Option<u32>,
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            visible: bool,
            stream_type: Option<&str>,
            zoom: f64,
            pan_x: f64,
            pan_y: f64,
            fullscreen: bool,
            corner_radius: f64,
            holes: &[[f64; 4]],
        ) -> Result<(), ApiError> {
            if view_id.is_empty() || view_id.len() > 128 {
                return Err(ApiError::new("screen_view_invalid", "无效的画面区域标识"));
            }
            if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
                return Ok(());
            }
            let parent = self.parent_hwnd()?;
            let dpi = agora::window_dpi(parent);
            let scale = if (48..=960).contains(&dpi) {
                dpi as f64 / 96.0
            } else {
                1.0
            };
            let px = (x * scale).round() as i32;
            let py = (y * scale).round() as i32;
            let pw = (width * scale).round().max(0.0) as i32;
            let ph = (height * scale).round().max(0.0) as i32;
            let visible = visible && pw >= 8 && ph >= 8;
            let zoom = if zoom.is_finite() { zoom.clamp(1.0, 5.0) } else { 1.0 };
            let pan_x = if pan_x.is_finite() { (pan_x * scale).round() as i32 } else { 0 };
            let pan_y = if pan_y.is_finite() { (pan_y * scale).round() as i32 } else { 0 };
            let corner_radius = if corner_radius.is_finite() {
                (corner_radius.max(0.0) * scale)
                    .round()
                    .min(i32::MAX as f64) as i32
            } else {
                0
            };
            // Cut HTML overlays (HUD controls) out of the native video window
            // so they stay visible and clickable. Holes arrive in viewport CSS
            // px; store them client-relative in physical px.
            let view_x2 = px.saturating_add(pw);
            let view_y2 = py.saturating_add(ph);
            let mut hole_rects: Vec<[i32; 4]> = Vec::new();
            for hole in holes {
                if hole.iter().any(|value| !value.is_finite()) {
                    continue;
                }
                let hx1 = ((hole[0] * scale).round() as i32).max(px).min(view_x2);
                let hy1 = ((hole[1] * scale).round() as i32).max(py).min(view_y2);
                let hx2 = (((hole[0] + hole[2]) * scale).round() as i32)
                    .max(px)
                    .min(view_x2);
                let hy2 = (((hole[1] + hole[3]) * scale).round() as i32)
                    .max(py)
                    .min(view_y2);
                if hx2 - hx1 >= 4 && hy2 - hy1 >= 4 {
                    hole_rects.push([hx1, hy1, hx2, hy2]);
                }
            }
            hole_rects.sort_unstable();
            hole_rects.dedup();
            let requested_stream = if stream_type == Some("camera") { "camera" } else { "screen" };
            // Overlays are owned top-level popups positioned in screen
            // coordinates; the frontend rect stays client-relative CSS pixels.
            let (origin_x, origin_y) = agora::client_origin(parent);
            let mut inner = self.lock()?;
            let tracked = match uid {
                None => inner.active.is_some(),
                Some(id) => inner.remotes.contains_key(&id),
            };
            if !tracked {
                if let Some(entry) = inner.views.remove(view_id) {
                    self.remove_view_direct(engine.as_deref(), &entry);
                }
                return Ok(());
            }
            if let Some(entry) = inner.views.get_mut(view_id) {
                if entry.uid == uid {
                    if entry.x == px
                        && entry.y == py
                        && entry.width == pw
                        && entry.height == ph
                        && entry.visible == visible
                        && entry.stream_type.as_deref() == Some(requested_stream)
                        && (entry.zoom - zoom).abs() < 0.0001
                        && entry.pan_x == pan_x
                        && entry.pan_y == pan_y
                        && entry.fullscreen == fullscreen
                        && entry.corner_radius == corner_radius
                        && entry.holes == hole_rects
                    {
                        return Ok(());
                    }
                    entry.x = px;
                    entry.y = py;
                    entry.width = pw;
                    entry.height = ph;
                    entry.visible = visible;
                    entry.stream_type = Some(requested_stream.to_owned());
                    entry.zoom = zoom;
                    entry.pan_x = pan_x;
                    entry.pan_y = pan_y;
                    entry.fullscreen = fullscreen;
                    entry.corner_radius = corner_radius;
                    entry.holes = hole_rects;
                    if entry.hwnd != 0 {
                        let (sx, sy, w, h, left, top, right, bottom) =
                            layout_for_view(entry, origin_x, origin_y);
                        let _ = agora::overlay_update(entry.hwnd, sx, sy, w, h, visible);
                        let region_holes =
                            overlay_region_holes(entry, origin_x, origin_y, sx, sy, w, h);
                        let flat = flatten_holes(&region_holes);
                        let _ = agora::set_overlay_region(
                            entry.hwnd,
                            left,
                            top,
                            right,
                            bottom,
                            corner_radius,
                            &flat,
                        );
                    }
                    return Ok(());
                }
            }
            if let Some(old) = inner.views.remove(view_id) {
                self.remove_view_direct(engine.as_deref(), &old);
            }
            if !visible {
                return Ok(());
            }
            let Some(engine) = engine else {
                return Ok(());
            };
            let mut entry = ViewEntry {
                hwnd: 0,
                uid,
                x: px,
                y: py,
                width: pw,
                height: ph,
                visible: true,
                stream_type: Some(requested_stream.to_owned()),
                zoom,
                pan_x,
                pan_y,
                fullscreen,
                corner_radius,
                holes: hole_rects,
            };
            let (sx, sy, sw, sh, left, top, right, bottom) =
                layout_for_view(&entry, origin_x, origin_y);
            let hwnd = match agora::overlay_create(parent, sx, sy, sw, sh) {
                Ok(hwnd) => hwnd,
                Err(error) => {
                    log::warn!("overlay_create failed: {error}");
                    return Err(ApiError::new(
                        "screen_view_failed",
                        format!("创建视频窗口失败：{error}"),
                    ));
                }
            };
            let bound = match uid {
                None => engine.setup_local_video(hwnd),
                Some(id) => engine.setup_remote_video(id, hwnd, 0),
            };
            if let Err(error) = bound {
                agora::overlay_destroy(hwnd);
                return Err(ApiError::new(
                    "screen_view_failed",
                    format!("绑定视频画面失败：{error}"),
                ));
            }
            if let Err(error) = agora::overlay_update(hwnd, sx, sy, sw, sh, true) {
                let _ = match uid {
                    None => engine.setup_local_video(0),
                    Some(id) => engine.setup_remote_video(id, 0, 0),
                };
                agora::overlay_destroy(hwnd);
                return Err(ApiError::new(
                    "screen_view_failed",
                    format!("显示视频窗口失败：{error}"),
                ));
            }
            let region_holes = overlay_region_holes(&entry, origin_x, origin_y, sx, sy, sw, sh);
            let flat = flatten_holes(&region_holes);
            let _ = agora::set_overlay_region(
                hwnd, left, top, right, bottom, corner_radius, &flat,
            );
            entry.hwnd = hwnd;
            inner.views.insert(view_id.to_owned(), entry);
            drop(inner);
            if let Some(id) = uid {
                // A re-published stream does not fire FirstRemoteVideoFrame
                // again (once per uid per RTC connection), and DECODING may
                // arrive before the overlay is bound. Binding a stream that
                // already decoded is therefore the readiness signal here.
                let decoded = self
                    .inner
                    .lock()
                    .ok()
                    .and_then(|inner| inner.remotes.get(&id).map(|remote| remote.decoded))
                    .unwrap_or(false);
                if decoded {
                    self.mark_remote_first_frame(id, "view-bound");
                }
            }
            Ok(())
        }

        pub fn clear_view(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            view_id: &str,
        ) -> Result<(), ApiError> {
            let entry = self.lock()?.views.remove(view_id);
            if let Some(entry) = entry {
                self.remove_view_direct(engine.as_deref(), &entry);
            }
            Ok(())
        }

        /// Unbind a remote user's canvas and destroy all overlays showing them.
        /// Must be called with the manager lock held.
        fn unbind_remote_locked(
            &self,
            inner: &mut Inner,
            engine: Option<&AgoraEngine>,
            uid: u32,
        ) {
            if let Some(engine) = engine {
                let _ = engine.setup_remote_video(uid, 0, 0);
            }
            let keys: Vec<String> = inner
                .views
                .iter()
                .filter(|(_, entry)| entry.uid == Some(uid))
                .map(|(key, _)| key.clone())
                .collect();
            for key in keys {
                if let Some(entry) = inner.views.remove(&key) {
                    self.destroy_overlay_queued(entry.hwnd);
                }
            }
        }

        fn publish_remote(&self, uid: u32, account_hint: Option<&str>) {
            if uid == 0 {
                return;
            }
            let (newly, account) = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                if let Some(account) = account_hint.filter(|value| !value.is_empty()) {
                    inner
                        .accounts
                        .entry(uid)
                        .or_insert_with(|| account.to_owned());
                }
                if let Some(remote) = inner.remotes.get_mut(&uid) {
                    if let Some(account) = account_hint.filter(|value| !value.is_empty()) {
                        if remote.account.is_none() {
                            remote.account = Some(account.to_owned());
                            (false, remote.account.clone())
                        } else {
                            (false, None)
                        }
                    } else {
                        (false, None)
                    }
                } else {
                    let account = inner.accounts.get(&uid).cloned();
                    inner.remotes.insert(
                        uid,
                        RemoteShare {
                            first_frame: false,
                            decoded: false,
                            account: account.clone(),
                            stream_type: "screen",
                            paused: false,
                            switching: false,
                            allow_snapshot: true,
                        },
                    );
                    (true, account)
                }
            };
            if newly || account.is_some() {
                log::info!(
                    "remote share published uid={uid} newly={newly} account={:?}",
                    account
                );
                emit_event(
                    &self.app,
                    ScreenShareEventPayload {
                        stream_type: Some("screen"),
                        user_account: account,
                        ..ScreenShareEventPayload::base("published", uid)
                    },
                );
            }
        }

        /// Mark a tracked remote share ready and emit `first-frame` once per
        /// publishing generation.
        ///
        /// Agora only fires `onFirstRemoteVideoFrame` once per remote uid per
        /// RTC connection (the renderer receives its first frame once), so a
        /// screen stream that is stopped and published again in the same voice
        /// session never triggers that callback a second time. DECODING state
        /// changes and video size changes do repeat per stream; they feed this
        /// helper so a re-published stream still becomes ready.
        fn mark_remote_first_frame(&self, uid: u32, trigger: &str) {
            if uid == 0 {
                return;
            }
            let marked = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                mark_remote_ready(&mut inner, uid)
            };
            if marked {
                log::info!("remote first frame uid={uid} trigger={trigger}");
                emit_event(
                    &self.app,
                    ScreenShareEventPayload {
                        stream_type: Some("screen"),
                        ..ScreenShareEventPayload::base("first-frame", uid)
                    },
                );
            }
        }

        /// Record that the remote stream of the current publishing generation
        /// is decoding. Emits `first-frame` right away only when a view is
        /// already bound to that uid; otherwise `sync_view` reports readiness
        /// when the overlay gets bound.
        fn mark_remote_decoded(&self, uid: u32, trigger: &str) {
            if uid == 0 {
                return;
            }
            let bound = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                let Some(remote) = inner.remotes.get_mut(&uid) else {
                    return;
                };
                remote.decoded = true;
                inner.views.values().any(|view| view.uid == Some(uid))
            };
            if bound {
                self.mark_remote_first_frame(uid, trigger);
            }
        }

        fn unpublish_remote(&self, uid: u32) {
            if uid == 0 {
                return;
            }
            let engine = self.current_engine();
            let removed = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                let existed = inner.remotes.remove(&uid).is_some();
                self.unbind_remote_locked(&mut inner, engine.as_deref(), uid);
                existed
            };
            if removed {
                log::info!("remote share unpublished uid={uid}");
                emit_event(
                    &self.app,
                    ScreenShareEventPayload::base("unpublished", uid),
                );
            }
        }

        /// The local capture pipeline failed or stopped unexpectedly while a
        /// share was active: roll back state and surface a capture error.
        fn fail_capture(&self, engine: Option<&AgoraEngine>, message: &str) {
            let Ok(mut inner) = self.inner.lock() else {
                return;
            };
            if inner.starting {
                if inner.pending_capture_error.is_none() {
                    inner.pending_capture_error = Some(message.to_owned());
                }
                return;
            }
            if inner.stopping || inner.active.is_none() {
                return;
            }
            if let Some(engine) = engine {
                let _ = engine.stop_screen_capture();
            }
            inner.active = None;
            inner.pending_first_frame = false;
            let keys: Vec<String> = inner
                .views
                .iter()
                .filter(|(_, entry)| entry.uid.is_none())
                .map(|(key, _)| key.clone())
                .collect();
            let mut destroy = Vec::new();
            for key in keys {
                if let Some(entry) = inner.views.remove(&key) {
                    destroy.push(entry.hwnd);
                }
            }
            let state = ScreenShareState::inactive();
            drop(inner);
            for hwnd in destroy {
                self.destroy_overlay_queued(hwnd);
            }
            emit_event(
                &self.app,
                ScreenShareEventPayload::base("unpublished", 0),
            );
            emit_event(
                &self.app,
                ScreenShareEventPayload {
                    message: Some(message.to_owned()),
                    state: Some(state),
                    ..ScreenShareEventPayload::base("capture-state", 0)
                },
            );
        }

        /// Handle `lume-share` control messages (Agora stream messages) sent by
        /// the sharer so viewers keep paused/switching/snapshot-permission
        /// state in sync.
        fn handle_stream_message(&self, event: &AgoraEvent) {
            let uid = event.uid;
            if uid == 0 {
                return;
            }
            let Some(message) = event.message.as_deref() else {
                return;
            };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(message) else {
                return;
            };
            if value.get("t").and_then(|value| value.as_str()) != Some("lume-share") {
                return;
            }
            let action = value.get("a").and_then(|value| value.as_str()).unwrap_or("");
            let stream_type: Option<&'static str> = self
                .inner
                .lock()
                .ok()
                .and_then(|inner| inner.remotes.get(&uid).map(|remote| remote.stream_type));
            match action {
                "paused" | "resumed" => {
                    let paused = action == "paused";
                    if let Ok(mut inner) = self.inner.lock() {
                        if let Some(remote) = inner.remotes.get_mut(&uid) {
                            remote.paused = paused;
                            if paused {
                                remote.first_frame = false;
                                remote.decoded = false;
                            }
                        }
                    }
                    emit_event(
                        &self.app,
                        ScreenShareEventPayload {
                            stream_type,
                            ..ScreenShareEventPayload::base(
                                if paused { "paused" } else { "resumed" },
                                uid,
                            )
                        },
                    );
                }
                "switching" | "switched" => {
                    let switching = action == "switching";
                    if let Ok(mut inner) = self.inner.lock() {
                        if let Some(remote) = inner.remotes.get_mut(&uid) {
                            remote.switching = switching;
                            if switching {
                                remote.first_frame = false;
                            }
                        }
                    }
                    emit_event(
                        &self.app,
                        ScreenShareEventPayload {
                            stream_type,
                            ..ScreenShareEventPayload::base(
                                if switching { "switching" } else { "switched" },
                                uid,
                            )
                        },
                    );
                }
                "ended" => {
                    self.unpublish_remote(uid);
                }
                "perm" => {
                    let allowed = value
                        .get("allow")
                        .and_then(|value| value.as_bool())
                        .unwrap_or(true);
                    if let Ok(mut inner) = self.inner.lock() {
                        if let Some(remote) = inner.remotes.get_mut(&uid) {
                            remote.allow_snapshot = allowed;
                        }
                    }
                    emit_event(
                        &self.app,
                        ScreenShareEventPayload {
                            stream_type,
                            allow_snapshot: Some(allowed),
                            ..ScreenShareEventPayload::base("snapshot-permission", uid)
                        },
                    );
                }
                _ => {}
            }
        }

        /// Map Agora SDK video / user events onto screen-share events.
        pub fn handle_agora_event(&self, event: &AgoraEvent) {
            match event.kind {
                AgoraEventKind::JoinSuccess => {
                    let active_now = {
                        let Ok(mut inner) = self.inner.lock() else {
                            return;
                        };
                        inner.local_uid = Some(event.uid);
                        inner.active.is_some()
                    };
                    if active_now {
                        if let Ok(state) = self.state() {
                            emit_event(
                                &self.app,
                                ScreenShareEventPayload {
                                    state: Some(state),
                                    ..ScreenShareEventPayload::base("state", 0)
                                },
                            );
                        }
                    }
                }
                AgoraEventKind::UserInfo => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    let Some(account) = event
                        .user_account
                        .as_deref()
                        .filter(|value| !value.is_empty())
                    else {
                        return;
                    };
                    let tracked = {
                        let Ok(mut inner) = self.inner.lock() else {
                            return;
                        };
                        inner.accounts.insert(uid, account.to_owned());
                        if let Some(remote) = inner.remotes.get_mut(&uid) {
                            remote.account = Some(account.to_owned());
                            true
                        } else {
                            false
                        }
                    };
                    if tracked {
                        self.publish_remote(uid, Some(account));
                    }
                }
                AgoraEventKind::UserOffline => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    let engine = self.current_engine();
                    let removed = {
                        let Ok(mut inner) = self.inner.lock() else {
                            return;
                        };
                        let existed = inner.remotes.remove(&uid).is_some();
                        self.unbind_remote_locked(&mut inner, engine.as_deref(), uid);
                        inner.accounts.remove(&uid);
                        existed
                    };
                    if removed {
                        emit_event(
                            &self.app,
                            ScreenShareEventPayload::base("unpublished", uid),
                        );
                    }
                }
                AgoraEventKind::RemoteVideoState => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    // state: 0 STOPPED, 1 STARTING, 2 DECODING, 3 FROZEN, 4 FAILED.
                    // reason: 5 = remote muted (publisher stopped sending),
                    // 6 = remote unmuted. FROZEN (3) is a transient network
                    // condition and must not tear down the remote share.
                    let remote_stopped = event.code == 0
                        || event.code == 4
                        || event.reason == 5
                        || (event.code == 3 && event.reason == 7);
                    let hold = self
                        .inner
                        .lock()
                        .ok()
                        .and_then(|inner| {
                            inner
                                .remotes
                                .get(&uid)
                                .map(|remote| remote.paused || remote.switching)
                        })
                        .unwrap_or(false);
                    if remote_stopped && !hold {
                        log::info!(
                            "remote video stopped uid={uid} state={} reason={}",
                            event.code,
                            event.reason
                        );
                        self.unpublish_remote(uid);
                    } else if event.code == 2 {
                        log::info!(
                            "remote video decoding uid={uid} state={} reason={}",
                            event.code,
                            event.reason
                        );
                        self.publish_remote(uid, None);
                        // DECODING means frames of this publishing generation
                        // are flowing. Combined with the per-uid once-only
                        // FirstRemoteVideoFrame callback this makes re-shared
                        // streams ready.
                        self.mark_remote_decoded(uid, "decoding");
                    } else if event.code == 1 {
                        // STARTING also fires at channel join for remotes that
                        // merely enabled video (onUserMuteVideo/onUserEnableVideo
                        // -> STARTING, STOPPED, STARTING) without publishing
                        // anything. Only DECODING / an actual frame proves a
                        // screen stream is being published.
                        log::info!(
                            "remote video starting uid={uid} state={} reason={}",
                            event.code,
                            event.reason
                        );
                    }
                }
                AgoraEventKind::FirstRemoteVideoFrame => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    self.publish_remote(uid, None);
                    self.mark_remote_first_frame(uid, "first-remote-video-frame");
                }
                AgoraEventKind::RemoteUserState => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    let bits = event.code as u32;
                    let tracked = self
                        .inner
                        .lock()
                        .ok()
                        .map(|inner| inner.remotes.contains_key(&uid))
                        .unwrap_or(false);
                    if tracked && (bits & 0x110) == 0 {
                        self.unpublish_remote(uid);
                    }
                }
                AgoraEventKind::FirstLocalVideoFrame => {
                    let active_source = {
                        let Ok(mut inner) = self.inner.lock() else {
                            return;
                        };
                        if inner.starting {
                            inner.pending_first_frame = true;
                            return;
                        }
                        inner
                            .active
                            .as_ref()
                            .map(|active| active.source_name)
                    };
                    if let Some(source_name) = active_source {
                        emit_event(
                            &self.app,
                            ScreenShareEventPayload {
                                stream_type: Some(source_name),
                                ..ScreenShareEventPayload::base("first-frame", 0)
                            },
                        );
                    }
                }
                AgoraEventKind::LocalVideoState => {
                    // LOCAL_VIDEO_STREAM_STATE: 0 STOPPED, 1 CAPTURING,
                    // 2 ENCODING, 3 FAILED. Source 0 is the camera preview.
                    if event.source_type == 0 {
                        return;
                    }
                    match event.code {
                        3 => {
                            let engine = self.current_engine();
                            self.fail_capture(engine.as_deref(), "屏幕采集失败，请重试");
                        }
                        0 => {
                            // A paused share unpublishes its screen track on
                            // purpose, and a source switch stops the old
                            // capture before starting the new one; neither
                            // stop is a capture failure.
                            let expected_stop = self
                                .inner
                                .lock()
                                .ok()
                                .map(|mut inner| {
                                    if inner.expected_stops > 0 {
                                        inner.expected_stops -= 1;
                                        return true;
                                    }
                                    inner
                                        .active
                                        .as_ref()
                                        .map(|a| a.paused || a.switching)
                                        .unwrap_or(false)
                                })
                                .unwrap_or(false);
                            if expected_stop {
                                return;
                            }
                            let engine = self.current_engine();
                            self.fail_capture(engine.as_deref(), "屏幕采集已停止");
                        }
                        _ => {}
                    }
                }
                AgoraEventKind::VideoPublishState => {
                    log::info!(
                        "screen publish state source={} old={} new={}",
                        event.source_type,
                        event.reason,
                        event.code
                    );
                }
                AgoraEventKind::VideoSizeChanged => {
                    if event.width <= 0 || event.height <= 0 {
                        return;
                    }
                    if event.uid == 0 {
                        log::info!("local screen size {}x{}", event.width, event.height);
                    } else {
                        // Fallback readiness signal for tracked remote shares
                        // whose FirstRemoteVideoFrame callback was consumed by
                        // an earlier publishing generation.
                        self.publish_remote(event.uid, None);
                        self.mark_remote_decoded(event.uid, "video-size-changed");
                    }
                }
                AgoraEventKind::StreamMessage => {
                    self.handle_stream_message(event);
                }
                AgoraEventKind::SnapshotTaken => {
                    let path = event.message.clone().unwrap_or_default();
                    let outcome = if event.code == 0 {
                        Ok(())
                    } else {
                        Err(format!("截图失败（错误码 {}）", event.code))
                    };
                    let mut matched = false;
                    if let Ok(mut inner) = self.inner.lock() {
                        if let Some(pending) = inner.pending_snapshots.get_mut(&path) {
                            pending.result = Some(outcome);
                            matched = true;
                        }
                    }
                    if matched {
                        log::info!("snapshot taken uid={} path={}", event.uid, path);
                    } else {
                        log::info!(
                            "snapshot taken (no waiter) uid={} path={} code={}",
                            event.uid,
                            path,
                            event.code
                        );
                    }
                }
                _ => {}
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn tracked(first_frame: bool) -> Inner {
            let mut inner = Inner::default();
            inner.remotes.insert(
                1_000_000_001,
                RemoteShare {
                    first_frame,
                    decoded: first_frame,
                    account: None,
                    stream_type: "screen",
                    paused: false,
                    switching: false,
                    allow_snapshot: true,
                },
            );
            inner
        }

        #[test]
        fn remote_ready_fires_once_per_publishing_generation() {
            let mut inner = tracked(false);
            assert!(mark_remote_ready(&mut inner, 1_000_000_001));
            assert!(!mark_remote_ready(&mut inner, 1_000_000_001));
            assert!(inner.remotes[&1_000_000_001].first_frame);
            assert!(inner.remotes[&1_000_000_001].decoded);

            // Stopping a share drops the entry; the next publish creates a new
            // generation that must become ready even though Agora's
            // onFirstRemoteVideoFrame does not fire again for the same uid.
            inner.remotes.remove(&1_000_000_001);
            inner.remotes.insert(
                1_000_000_001,
                RemoteShare {
                    first_frame: false,
                    decoded: false,
                    account: None,
                    stream_type: "screen",
                    paused: false,
                    switching: false,
                    allow_snapshot: true,
                },
            );
            assert!(mark_remote_ready(&mut inner, 1_000_000_001));
            assert!(!mark_remote_ready(&mut inner, 1_000_000_001));
        }

        #[test]
        fn remote_ready_ignores_untracked_uids() {
            let mut inner = Inner::default();
            assert!(!mark_remote_ready(&mut inner, 42));
            assert!(inner.remotes.is_empty());
        }
    }
}

#[cfg(all(not(windows), not(target_os = "android")))]
mod imp {
    use std::sync::Arc;

    use tauri::AppHandle;

    use super::{
        ScreenAudioApp, ScreenMetricsPayload, ScreenShareOptions, ScreenShareState,
        ScreenSnapshotResult, ScreenSource,
    };
    use crate::agora::{AgoraEngine, AgoraEvent};
    use crate::api::ApiError;

    fn unsupported() -> ApiError {
        ApiError::new(
            "screen_share_unsupported",
            "当前平台暂不支持屏幕分享，请在 Windows 桌面端使用",
        )
    }

    /// Stub used on Android and other non-Windows targets.
    pub struct ScreenShareManager;

    impl ScreenShareManager {
        pub fn new(_app: AppHandle) -> Self {
            Self
        }

        pub fn sources(&self) -> Result<Vec<ScreenSource>, ApiError> {
            Err(unsupported())
        }

        pub fn state(&self) -> Result<ScreenShareState, ApiError> {
            Ok(ScreenShareState::inactive())
        }

        pub fn pause(&self, _engine: Option<Arc<AgoraEngine>>) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn resume(&self, _engine: Option<Arc<AgoraEngine>>) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn switch_source(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _source_id: &str,
            _options: Option<ScreenShareOptions>,
        ) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn audio_suppress(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _suppressed: bool,
        ) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn set_snapshot_allowed(&self, _allowed: bool) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn set_remote_quality(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _uid: u32,
            _quality: &str,
        ) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn metrics(&self) -> Result<ScreenMetricsPayload, ApiError> {
            Err(unsupported())
        }

        pub fn audio_apps(&self) -> Result<Vec<ScreenAudioApp>, ApiError> {
            Err(unsupported())
        }

        pub fn snapshot(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _view_id: &str,
            _label: Option<&str>,
        ) -> Result<ScreenSnapshotResult, ApiError> {
            Err(unsupported())
        }

        pub fn reveal_snapshot(&self, _path: &str) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn set_music_mode(&self, _enabled: bool) {}

        pub fn stop_for_reconnect(&self) {}

        pub fn start(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _source_id: &str,
            _options: ScreenShareOptions,
        ) -> Result<ScreenShareState, ApiError> {
            Err(unsupported())
        }

        pub fn stop(&self, _engine: Option<Arc<AgoraEngine>>) -> Result<ScreenShareState, ApiError> {
            Ok(ScreenShareState::inactive())
        }

        #[allow(clippy::too_many_arguments)]
        pub fn sync_view(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _view_id: &str,
            _uid: Option<u32>,
            _x: f64,
            _y: f64,
            _width: f64,
            _height: f64,
            _visible: bool,
            _stream_type: Option<&str>,
            _zoom: f64,
            _pan_x: f64,
            _pan_y: f64,
            _fullscreen: bool,
            _corner_radius: f64,
            _holes: &[[f64; 4]],
        ) -> Result<(), ApiError> {
            Ok(())
        }

        pub fn clear_view(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _view_id: &str,
        ) -> Result<(), ApiError> {
            Ok(())
        }

        pub fn reset(&self) {}

        pub fn handle_agora_event(&self, _event: &AgoraEvent) {}
    }
}

#[cfg(target_os = "android")]
mod imp {
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    use tauri::{AppHandle, Manager};

    use super::{
        emit_event, ScreenAudioApp, ScreenMetricsPayload, ScreenShareEventPayload,
        ScreenShareOptions, ScreenShareState, ScreenSnapshotResult, ScreenSource,
    };
    use crate::agora::{AgoraEngine, AgoraEvent, AgoraEventKind};
    use crate::api::ApiError;
    use crate::commands::AppState;

    fn unsupported() -> ApiError {
        ApiError::new(
            "screen_share_unsupported",
            "Android 端不支持发起屏幕分享，只能观看远端屏幕共享",
        )
    }

    #[derive(Default)]
    struct RemoteShare {
        first_frame: bool,
        decoded: bool,
        account: Option<String>,
        paused: bool,
        switching: bool,
    }

    #[derive(Default)]
    struct Inner {
        remotes: HashMap<u32, RemoteShare>,
        accounts: HashMap<u32, String>,
        /// viewId -> uid, mirrors the frontend ScreenView registrations.
        views: HashMap<String, u32>,
        local_uid: Option<u32>,
    }

    /// S14 Android screen-share viewer: local sharing is unsupported, but
    /// remote Windows screen shares are watched through a native overlay.
    pub struct ScreenShareManager {
        app: AppHandle,
        inner: Mutex<Inner>,
    }

    impl ScreenShareManager {
        pub fn new(app: AppHandle) -> Self {
            Self {
                app,
                inner: Mutex::new(Inner::default()),
            }
        }

        fn current_engine(&self) -> Option<Arc<AgoraEngine>> {
            self.app
                .try_state::<AppState>()
                .and_then(|state| state.active_engine())
        }

        pub fn sources(&self) -> Result<Vec<ScreenSource>, ApiError> {
            Err(unsupported())
        }

        pub fn state(&self) -> Result<ScreenShareState, ApiError> {
            // Android never shares locally; keep the UI poll from failing.
            Ok(ScreenShareState::inactive())
        }

        pub fn pause(&self, _engine: Option<Arc<AgoraEngine>>) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn resume(&self, _engine: Option<Arc<AgoraEngine>>) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn switch_source(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _source_id: &str,
            _options: Option<ScreenShareOptions>,
        ) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn audio_suppress(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _suppressed: bool,
        ) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn set_snapshot_allowed(&self, _allowed: bool) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn set_remote_quality(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _uid: u32,
            _quality: &str,
        ) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn metrics(&self) -> Result<ScreenMetricsPayload, ApiError> {
            Err(unsupported())
        }

        pub fn audio_apps(&self) -> Result<Vec<ScreenAudioApp>, ApiError> {
            Err(unsupported())
        }

        pub fn snapshot(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _view_id: &str,
            _label: Option<&str>,
        ) -> Result<ScreenSnapshotResult, ApiError> {
            Err(unsupported())
        }

        pub fn reveal_snapshot(&self, _path: &str) -> Result<(), ApiError> {
            Err(unsupported())
        }

        pub fn set_music_mode(&self, _enabled: bool) {}

        pub fn stop_for_reconnect(&self) {}

        pub fn start(
            &self,
            _engine: Option<Arc<AgoraEngine>>,
            _source_id: &str,
            _options: ScreenShareOptions,
        ) -> Result<ScreenShareState, ApiError> {
            Err(unsupported())
        }

        pub fn stop(&self, _engine: Option<Arc<AgoraEngine>>) -> Result<ScreenShareState, ApiError> {
            Ok(ScreenShareState::inactive())
        }

        /// Called by the frontend ScreenView on every measure tick with the
        /// element rect in CSS pixels relative to the WebView viewport.
        #[allow(clippy::too_many_arguments)]
        pub fn sync_view(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            view_id: &str,
            uid: Option<u32>,
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            visible: bool,
            stream_type: Option<&str>,
            zoom: f64,
            pan_x: f64,
            pan_y: f64,
            fullscreen: bool,
            corner_radius: f64,
            holes: &[[f64; 4]],
        ) -> Result<(), ApiError> {
            if view_id.is_empty() || view_id.len() > 128 {
                return Err(ApiError::new("screen_view_invalid", "无效的画面区域标识"));
            }
            let Some(uid) = uid else {
                // Android has no local screen preview: only remote views.
                let _ = self.clear_view(engine, view_id);
                return Ok(());
            };
            if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
                return Ok(());
            }
            let tracked = self
                .inner
                .lock()
                .ok()
                .map(|inner| inner.remotes.contains_key(&uid))
                .unwrap_or(false);
            if !tracked {
                let _ = self.clear_view(engine, view_id);
                return Ok(());
            }
            let Some(engine) = engine else {
                return Ok(());
            };
            let normalized_zoom = if zoom.is_finite() {
                zoom.clamp(1.0, 5.0)
            } else {
                1.0
            };
            let normalized_pan_x = if pan_x.is_finite() { pan_x } else { 0.0 };
            let normalized_pan_y = if pan_y.is_finite() { pan_y } else { 0.0 };
            let holes_json: Vec<[f64; 4]> = holes
                .iter()
                .filter(|hole| hole.iter().all(|value| value.is_finite()))
                .filter(|hole| hole[2] >= 1.0 && hole[3] >= 1.0)
                .map(|hole| [hole[0], hole[1], hole[2], hole[3]])
                .collect();
            let payload = serde_json::json!({
                "viewId": view_id,
                "uid": uid,
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "visible": visible,
                "streamType": stream_type.unwrap_or("screen"),
                "zoom": normalized_zoom,
                "panX": normalized_pan_x,
                "panY": normalized_pan_y,
                "fullscreen": fullscreen,
                "cornerRadius": corner_radius.clamp(0.0, 1000.0),
                "holes": holes_json,
            });
            if let Err(error) = engine.screen_view_sync(&payload.to_string()) {
                return Err(ApiError::new(
                    "screen_view_sync_failed",
                    format!("屏幕画面同步失败：{error}"),
                ));
            }
            if let Ok(mut inner) = self.inner.lock() {
                inner.views.insert(view_id.to_owned(), uid);
            }
            let decoded = self
                .inner
                .lock()
                .ok()
                .and_then(|inner| inner.remotes.get(&uid).map(|remote| remote.decoded))
                .unwrap_or(false);
            if decoded {
                self.mark_remote_first_frame(uid, "view-bound");
            }
            Ok(())
        }

        pub fn clear_view(
            &self,
            engine: Option<Arc<AgoraEngine>>,
            view_id: &str,
        ) -> Result<(), ApiError> {
            if let Ok(mut inner) = self.inner.lock() {
                inner.views.remove(view_id);
            }
            if let Some(engine) = engine {
                if let Err(error) = engine.screen_view_clear(view_id) {
                    log::debug!("screen_view_clear failed: {error}");
                }
            }
            Ok(())
        }

        pub fn reset(&self) {
            if let Ok(mut inner) = self.inner.lock() {
                inner.remotes.clear();
                inner.views.clear();
                inner.accounts.clear();
                inner.local_uid = None;
            }
        }

        fn publish_remote(&self, uid: u32, account_hint: Option<&str>) {
            if uid == 0 {
                return;
            }
            let (newly, account) = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                if let Some(account) = account_hint.filter(|value| !value.is_empty()) {
                    inner
                        .accounts
                        .entry(uid)
                        .or_insert_with(|| account.to_owned());
                }
                if let Some(remote) = inner.remotes.get_mut(&uid) {
                    if let Some(account) = account_hint.filter(|value| !value.is_empty()) {
                        if remote.account.is_none() {
                            remote.account = Some(account.to_owned());
                            (false, remote.account.clone())
                        } else {
                            (false, None)
                        }
                    } else {
                        (false, None)
                    }
                } else {
                    let account = inner.accounts.get(&uid).cloned();
                    inner.remotes.insert(
                        uid,
                        RemoteShare {
                            account: account.clone(),
                            ..RemoteShare::default()
                        },
                    );
                    (true, account)
                }
            };
            if newly || account.is_some() {
                emit_event(
                    &self.app,
                    ScreenShareEventPayload {
                        stream_type: Some("screen"),
                        user_account: account,
                        ..ScreenShareEventPayload::base("published", uid)
                    },
                );
            }
        }

        fn mark_remote_first_frame(&self, uid: u32, trigger: &str) {
            if uid == 0 {
                return;
            }
            let marked = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                match inner.remotes.get_mut(&uid) {
                    Some(remote) if !remote.first_frame => {
                        remote.first_frame = true;
                        remote.decoded = true;
                        true
                    }
                    _ => false,
                }
            };
            if marked {
                log::info!("remote first frame uid={uid} trigger={trigger}");
                emit_event(
                    &self.app,
                    ScreenShareEventPayload {
                        stream_type: Some("screen"),
                        ..ScreenShareEventPayload::base("first-frame", uid)
                    },
                );
            }
        }

        fn mark_remote_decoded(&self, uid: u32, trigger: &str) {
            if uid == 0 {
                return;
            }
            let bound = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                let Some(remote) = inner.remotes.get_mut(&uid) else {
                    return;
                };
                remote.decoded = true;
                inner.views.values().any(|bound_uid| *bound_uid == uid)
            };
            if bound {
                self.mark_remote_first_frame(uid, trigger);
            }
        }

        fn unpublish_remote(&self, uid: u32) {
            if uid == 0 {
                return;
            }
            let engine = self.current_engine();
            let (existed, view_ids) = {
                let Ok(mut inner) = self.inner.lock() else {
                    return;
                };
                let existed = inner.remotes.remove(&uid).is_some();
                let view_ids: Vec<String> = inner
                    .views
                    .iter()
                    .filter(|(_, bound_uid)| **bound_uid == uid)
                    .map(|(view_id, _)| view_id.clone())
                    .collect();
                for view_id in &view_ids {
                    inner.views.remove(view_id);
                }
                (existed, view_ids)
            };
            if let Some(engine) = engine {
                for view_id in &view_ids {
                    let _ = engine.screen_view_clear(view_id);
                }
            }
            if existed {
                log::info!("remote share unpublished uid={uid}");
                emit_event(&self.app, ScreenShareEventPayload::base("unpublished", uid));
            }
        }

        fn handle_stream_message(&self, event: &AgoraEvent) {
            let uid = event.uid;
            if uid == 0 {
                return;
            }
            let Some(message) = event.message.as_deref() else {
                return;
            };
            let Ok(value) = serde_json::from_str::<serde_json::Value>(message) else {
                return;
            };
            if value.get("t").and_then(|value| value.as_str()) != Some("lume-share") {
                return;
            }
            let action = value.get("a").and_then(|value| value.as_str()).unwrap_or("");
            match action {
                "paused" | "resumed" => {
                    let paused = action == "paused";
                    if let Ok(mut inner) = self.inner.lock() {
                        if let Some(remote) = inner.remotes.get_mut(&uid) {
                            remote.paused = paused;
                            if paused {
                                remote.first_frame = false;
                                remote.decoded = false;
                            }
                        }
                    }
                    emit_event(
                        &self.app,
                        ScreenShareEventPayload {
                            stream_type: Some("screen"),
                            ..ScreenShareEventPayload::base(if paused { "paused" } else { "resumed" }, uid)
                        },
                    );
                }
                "switching" | "switched" => {
                    let switching = action == "switching";
                    if let Ok(mut inner) = self.inner.lock() {
                        if let Some(remote) = inner.remotes.get_mut(&uid) {
                            remote.switching = switching;
                            if switching {
                                remote.first_frame = false;
                            }
                        }
                    }
                    emit_event(
                        &self.app,
                        ScreenShareEventPayload {
                            stream_type: Some("screen"),
                            ..ScreenShareEventPayload::base(if switching { "switching" } else { "switched" }, uid)
                        },
                    );
                }
                "ended" => self.unpublish_remote(uid),
                "perm" => {
                    let allowed = value
                        .get("allow")
                        .and_then(|value| value.as_bool())
                        .unwrap_or(true);
                    emit_event(
                        &self.app,
                        ScreenShareEventPayload {
                            stream_type: Some("screen"),
                            allow_snapshot: Some(allowed),
                            ..ScreenShareEventPayload::base("snapshot-permission", uid)
                        },
                    );
                }
                _ => {}
            }
        }

        pub fn handle_agora_event(&self, event: &AgoraEvent) {
            println!(
                "[screen-android] agora event kind={:?} uid={} code={} reason={} source={} {}x{}",
                event.kind, event.uid, event.code, event.reason, event.source_type, event.width, event.height
            );
            match event.kind {
                AgoraEventKind::JoinSuccess => {
                    if let Ok(mut inner) = self.inner.lock() {
                        inner.local_uid = Some(event.uid);
                    }
                }
                AgoraEventKind::UserInfo => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    let Some(account) = event
                        .user_account
                        .as_deref()
                        .filter(|value| !value.is_empty())
                    else {
                        return;
                    };
                    let tracked = {
                        let Ok(mut inner) = self.inner.lock() else {
                            return;
                        };
                        inner.accounts.insert(uid, account.to_owned());
                        if let Some(remote) = inner.remotes.get_mut(&uid) {
                            remote.account = Some(account.to_owned());
                            true
                        } else {
                            false
                        }
                    };
                    if tracked {
                        self.publish_remote(uid, Some(account));
                    }
                }
                AgoraEventKind::UserOffline => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    self.unpublish_remote(uid);
                    if let Ok(mut inner) = self.inner.lock() {
                        inner.accounts.remove(&uid);
                    }
                }
                AgoraEventKind::RemoteVideoState => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    // state: 0 STOPPED, 1 STARTING, 2 DECODING, 3 FROZEN, 4 FAILED.
                    // reason 5 = remote muted (publisher stopped sending);
                    // FROZEN(3)+reason 7 is a transient freeze, not a stop.
                    let remote_stopped = event.code == 0
                        || event.code == 4
                        || event.reason == 5
                        || (event.code == 3 && event.reason == 7);
                    let hold = self
                        .inner
                        .lock()
                        .ok()
                        .and_then(|inner| {
                            inner
                                .remotes
                                .get(&uid)
                                .map(|remote| remote.paused || remote.switching)
                        })
                        .unwrap_or(false);
                    if remote_stopped && !hold {
                        log::info!(
                            "remote video stopped uid={uid} state={} reason={}",
                            event.code,
                            event.reason
                        );
                        self.unpublish_remote(uid);
                    } else if event.code == 2 {
                        self.publish_remote(uid, None);
                        self.mark_remote_decoded(uid, "decoding");
                    } else if event.code == 1 {
                        log::info!(
                            "remote video starting uid={uid} state={} reason={}",
                            event.code,
                            event.reason
                        );
                    }
                }
                AgoraEventKind::FirstRemoteVideoFrame => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    self.publish_remote(uid, None);
                    self.mark_remote_first_frame(uid, "first-remote-video-frame");
                }
                AgoraEventKind::RemoteUserState => {
                    let uid = event.uid;
                    if uid == 0 {
                        return;
                    }
                    let bits = event.code as u32;
                    // Same rule as the Windows branch: this bitmask is not a
                    // reliable "video enabled" signal for a screen stream
                    // (after STOPPED the SDK reports 0xA0004630 etc., whose
                    // 0x110 bits remain set). Never publish from here.
                    let tracked = self
                        .inner
                        .lock()
                        .ok()
                        .map(|inner| inner.remotes.contains_key(&uid))
                        .unwrap_or(false);
                    if tracked && (bits & 0x110) == 0 {
                        self.unpublish_remote(uid);
                    }
                }
                AgoraEventKind::VideoPublishState => {
                    log::info!(
                        "screen publish state source={} old={} new={}",
                        event.source_type,
                        event.reason,
                        event.code
                    );
                }
                AgoraEventKind::VideoSizeChanged => {
                    if event.width <= 0 || event.height <= 0 {
                        return;
                    }
                    if event.uid == 0 {
                        log::info!("local screen size {}x{}", event.width, event.height);
                    } else {
                        self.publish_remote(event.uid, None);
                        self.mark_remote_decoded(event.uid, "video-size-changed");
                    }
                }
                AgoraEventKind::StreamMessage => self.handle_stream_message(event),
                _ => {}
            }
        }
    }
}

pub use imp::ScreenShareManager;

/// Called by voice extras when music mode is toggled: shared system/app audio
/// is suppressed while music mode is on (video continues).
pub fn apply_music_mode(app: &AppHandle, enabled: bool) {
    if let Some(manager) = app.try_state::<Arc<ScreenShareManager>>() {
        manager.set_music_mode(enabled);
    }
}

/// Called on a connection reconnect: fully stop the local share and do not
/// auto-resume afterwards.
pub fn pause_for_reconnect(app: &AppHandle) {
    if let Some(manager) = app.try_state::<Arc<ScreenShareManager>>() {
        manager.stop_for_reconnect();
    }
}
