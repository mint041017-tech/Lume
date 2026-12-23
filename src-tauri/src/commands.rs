// Tauri commands exposed to the Vue frontend.
//
// Lume 的核心只有三件事：房间（房间码，无账号）、语音（声网，双凭据自动切换）、
// 屏幕分享（P2P 优先在 WebView 里用 WebRTC 完成，声网兜底走这里的 ScreenShareManager）。
// 只有状态与控制消息穿过 Tauri IPC，媒体帧不经过 Vue / IPC。

use std::collections::hash_map::RandomState;
use std::fs;
use std::hash::{BuildHasher, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::TryRecvError;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agora::{AgoraEngine, AgoraEvent, AgoraEventKind};
use crate::api::{
    ApiClient, ApiError, AppConfig, RoomCreated, RoomStatus, RoomToken,
};
use crate::native;
use crate::screen_share::ScreenShareManager;
use crate::signaling::{self, SignalHandle};

#[cfg(target_os = "windows")]
use piik_native::capture::{self, AudioCapture, TargetKind};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub platform: &'static str,
    pub arch: &'static str,
    pub debug: bool,
}

/// 本地身份（不是账号，不联网注册）：只用来区分同一房间里的成员、标识房间里的自己。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalIdentity {
    pub user_id: String,
    pub name: String,
}

pub struct AppState {
    pub api: ApiClient,
    identity_path: PathBuf,
    voice: Arc<Mutex<Option<VoiceSession>>>,
    pub(crate) screen: Arc<ScreenShareManager>,
    signal: Mutex<Option<SignalHandle>>,
    room_code: Mutex<Option<String>>,
}

pub(crate) struct VoiceSession {
    engine: Arc<AgoraEngine>,
    room_code: String,
    app_id: String,
    credential: String,
    channel_name: String,
    account: String,
    uid: Option<u32>,
    muted: bool,
    renewing: bool,
    switching: bool,
    api: ApiClient,
    expires_at: i64,
    music: Option<MusicSession>,
}

#[cfg(target_os = "windows")]
struct MusicSession {
    id: u64,
    control: piik_native::capture::AudioControl,
    label: String,
    kind: String,
    process_id: Option<u32>,
    app_name: Option<String>,
}

#[cfg(not(target_os = "windows"))]
struct MusicSession;

#[cfg(target_os = "windows")]
static NEXT_MUSIC_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceJoinInfo {
    pub room_code: String,
    pub app_id: String,
    pub credential: String,
    pub channel_name: String,
    pub account: String,
    pub uid: Option<u32>,
    pub muted: bool,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceMusicStatus {
    pub active: bool,
    pub kind: Option<String>,
    pub label: Option<String>,
    pub process_id: Option<u32>,
    pub app_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceEventPayload {
    pub kind: String,
    pub code: i32,
    pub reason: i32,
    pub elapsed_ms: i32,
    pub uid: u32,
    pub channel: Option<String>,
    pub user_account: Option<String>,
    pub message: Option<String>,
    pub room_code: Option<String>,
    pub expires_at: Option<i64>,
    pub credential: Option<String>,
    pub app_id: Option<String>,
}

impl AppState {
    pub fn new(api: ApiClient, identity_path: PathBuf, screen: Arc<ScreenShareManager>) -> Self {
        Self {
            api,
            identity_path,
            voice: Arc::new(Mutex::new(None)),
            screen,
            signal: Mutex::new(None),
            room_code: Mutex::new(None),
        }
    }

    pub(crate) fn voice_handle(&self) -> Arc<Mutex<Option<VoiceSession>>> {
        Arc::clone(&self.voice)
    }

    /// Shared handle to the active media engine (if in voice) without holding
    /// the voice-session lock across SDK calls.
    pub(crate) fn active_engine(&self) -> Option<Arc<AgoraEngine>> {
        self.voice
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|session| Arc::clone(&session.engine)))
    }

    /// Current microphone-muted flag of the active voice session (if any).
    pub(crate) fn voice_muted(&self) -> Option<bool> {
        self.voice
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().map(|session| session.muted))
    }

    /// Agora-assigned local uid of the active voice session (if joined).
    pub(crate) fn voice_uid(&self) -> Option<u32> {
        self.voice
            .lock()
            .ok()
            .and_then(|guard| guard.as_ref().and_then(|session| session.uid))
    }

    /// Reflect a native-side mute change (Android call state) in the session
    /// flag so UI state stays consistent.
    pub(crate) fn mark_voice_muted(&self, muted: bool) {
        if let Ok(mut guard) = self.voice.lock() {
            if let Some(session) = guard.as_mut() {
                session.muted = muted;
            }
        }
    }

    fn stop_voice(&self) {
        let previous = self.voice.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut session) = previous {
            stop_session_music(&session.engine, &mut session.music);
            let _ = session.engine.leave();
        }
        self.screen.reset();
    }

    fn load_identity(&self) -> LocalIdentity {
        if let Ok(text) = fs::read_to_string(&self.identity_path) {
            if let Ok(identity) = serde_json::from_str::<LocalIdentity>(&text) {
                if !identity.user_id.trim().is_empty() {
                    let mut identity = identity;
                    if identity.name.trim().is_empty() {
                        identity.name = default_name(&identity.user_id);
                    }
                    return identity;
                }
            }
        }
        let identity = LocalIdentity {
            user_id: generate_user_id(),
            name: String::new(),
        };
        let mut identity = identity;
        identity.name = default_name(&identity.user_id);
        let _ = self.save_identity(&identity);
        identity
    }

    fn save_identity(&self, identity: &LocalIdentity) -> Result<(), ApiError> {
        if let Some(parent) = self.identity_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let text = serde_json::to_string_pretty(identity)
            .map_err(|error| ApiError::new("identity_encode", error.to_string()))?;
        fs::write(&self.identity_path, text)
            .map_err(|error| ApiError::new("identity_save", format!("保存本地身份失败：{error}")))
    }
}

fn default_name(user_id: &str) -> String {
    let suffix: String = user_id
        .chars()
        .rev()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("用户{}", suffix.to_uppercase())
}

fn generate_user_id() -> String {
    let mut out = String::from("u");
    for round in 0..2u64 {
        let mut hasher = RandomState::new().build_hasher();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        hasher.write_u64(nanos.wrapping_mul(round + 1));
        hasher.write_u32(std::process::id());
        out.push_str(&format!("{:016x}", hasher.finish()));
    }
    out.truncate(17);
    out
}

fn ready_ok() -> Value {
    serde_json::json!({ "ok": true })
}

#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        name: "Lume",
        version: env!("CARGO_PKG_VERSION"),
        platform: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        debug: cfg!(debug_assertions),
    }
}

#[tauri::command]
pub fn native_info() -> Result<native::NativeInfo, ApiError> {
    native::info().map_err(|error| ApiError::new("native", error.to_string()))
}

#[tauri::command]
pub fn native_self_test() -> Result<native::NativeSelfTest, ApiError> {
    native::self_test().map_err(|error| ApiError::new("native", error.to_string()))
}

#[tauri::command]
pub fn api_base_url(state: State<'_, AppState>) -> String {
    state.api.base_url().to_owned()
}

#[tauri::command]
pub async fn app_config(state: State<'_, AppState>) -> Result<AppConfig, ApiError> {
    state.api.config().await
}

#[tauri::command]
pub fn identity_get(state: State<'_, AppState>) -> LocalIdentity {
    state.load_identity()
}

#[tauri::command]
pub fn identity_set_name(
    state: State<'_, AppState>,
    name: String,
) -> Result<LocalIdentity, ApiError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(ApiError::new("invalid_name", "昵称不能为空"));
    }
    if name.chars().count() > 32 {
        return Err(ApiError::new("invalid_name", "昵称不能超过 32 个字符"));
    }
    let mut identity = state.load_identity();
    identity.name = name.to_owned();
    state.save_identity(&identity)?;
    Ok(identity)
}

#[tauri::command]
pub async fn room_create(state: State<'_, AppState>, code: String) -> Result<RoomCreated, ApiError> {
    state.api.create_room(code.trim()).await
}

#[tauri::command]
pub async fn room_get(state: State<'_, AppState>, code: String) -> Result<RoomStatus, ApiError> {
    state.api.get_room(code.trim()).await
}

#[tauri::command]
pub fn ws_connect(
    app: AppHandle,
    state: State<'_, AppState>,
    code: String,
    user_id: String,
    name: String,
    role: String,
) -> Result<(), ApiError> {
    let code = code.trim().to_owned();
    if code.is_empty() || user_id.trim().is_empty() {
        return Err(ApiError::new("invalid_argument", "缺少房间码或用户标识"));
    }
    let role = if role == "viewer" { "viewer" } else { "app" };
    if let Ok(mut guard) = state.signal.lock() {
        if let Some(previous) = guard.take() {
            previous.close();
        }
        let handle = signaling::connect(
            app,
            state.api.base_url().to_owned(),
            code.clone(),
            user_id,
            name,
            role.to_owned(),
        );
        *guard = Some(handle);
    }
    if let Ok(mut room) = state.room_code.lock() {
        *room = Some(code);
    }
    Ok(())
}

#[tauri::command]
pub fn ws_disconnect(state: State<'_, AppState>) {
    if let Ok(mut guard) = state.signal.lock() {
        if let Some(handle) = guard.take() {
            handle.close();
        }
    }
}

#[tauri::command]
pub fn room_ws_send(state: State<'_, AppState>, payload: Value) -> Result<(), ApiError> {
    let text = serde_json::to_string(&payload)
        .map_err(|error| ApiError::new("invalid_argument", format!("信令序列化失败：{error}")))?;
    let guard = state
        .signal
        .lock()
        .map_err(|_| ApiError::new("signaling_closed", "信令状态异常"))?;
    let handle = guard
        .as_ref()
        .ok_or_else(|| ApiError::new("signaling_closed", "房间连接尚未建立"))?;
    handle.send_text(text)
}

#[tauri::command]
pub async fn room_token(
    state: State<'_, AppState>,
    code: String,
    user_id: String,
    role: String,
    credential: Option<String>,
) -> Result<RoomToken, ApiError> {
    let role = if role == "viewer" { "viewer" } else { "app" };
    state
        .api
        .room_token(code.trim(), user_id.trim(), role, credential.as_deref())
        .await
}

fn session_info(session: &VoiceSession) -> VoiceJoinInfo {
    VoiceJoinInfo {
        room_code: session.room_code.clone(),
        app_id: session.app_id.clone(),
        credential: session.credential.clone(),
        channel_name: session.channel_name.clone(),
        account: session.account.clone(),
        uid: session.uid,
        muted: session.muted,
        expires_at: session.expires_at,
    }
}

#[tauri::command]
pub async fn voice_join(
    app: AppHandle,
    state: State<'_, AppState>,
    code: String,
    user_id: String,
    credential: Option<String>,
) -> Result<VoiceJoinInfo, ApiError> {
    let code = code.trim().to_owned();
    if code.is_empty() || user_id.trim().is_empty() {
        return Err(ApiError::new("invalid_argument", "缺少房间码或用户标识"));
    }
    let rtc = state
        .api
        .room_token(&code, user_id.trim(), "app", credential.as_deref())
        .await?;
    // 离开上一段语音（如果存在），再建立新引擎。
    state.stop_voice();
    let engine = AgoraEngine::create(&rtc.app_id)
        .map_err(|error| ApiError::new("agora_create", format!("创建声网引擎失败：{error}")))?;
    if let Err(error) = engine.join(&rtc.token, &rtc.channel_name, &rtc.user_account) {
        let _ = engine.leave();
        return Err(ApiError::new(
            "agora_join",
            format!("加入声网频道失败：{error}"),
        ));
    }
    let session = VoiceSession {
        engine: Arc::new(engine),
        room_code: code.clone(),
        app_id: rtc.app_id.clone(),
        credential: rtc.credential.clone(),
        channel_name: rtc.channel_name.clone(),
        account: rtc.user_account.clone(),
        uid: None,
        muted: false,
        renewing: false,
        switching: false,
        api: state.api.clone(),
        expires_at: rtc.expires_at,
        music: None,
    };
    let info = session_info(&session);
    if let Ok(mut guard) = state.voice.lock() {
        *guard = Some(session);
    }
    let _ = app.emit(
        "voice-credential",
        serde_json::json!({
            "credential": rtc.credential,
            "appId": rtc.app_id,
            "roomCode": code,
        }),
    );
    Ok(info)
}

#[tauri::command]
pub fn voice_leave(app: AppHandle, state: State<'_, AppState>) {
    let previous = state.voice.lock().ok().and_then(|mut guard| guard.take());
    if let Some(mut session) = previous {
        let had_music = stop_session_music(&session.engine, &mut session.music);
        let _ = session.engine.leave();
        let payload = VoiceEventPayload {
            kind: "left".to_owned(),
            code: 0,
            reason: 0,
            elapsed_ms: 0,
            uid: 0,
            channel: None,
            user_account: None,
            message: Some("已离开语音".to_owned()),
            room_code: Some(session.room_code.clone()),
            expires_at: None,
            credential: Some(session.credential.clone()),
            app_id: Some(session.app_id.clone()),
        };
        let _ = app.emit("voice-event", payload);
        if had_music {
            let _ = app.emit("voice-music-event", serde_json::json!({ "active": false }));
        }
    }
    state.screen.reset();
}

#[tauri::command]
pub fn voice_set_muted(state: State<'_, AppState>, muted: bool) -> Result<Value, ApiError> {
    let engine = state.active_engine();
    match engine {
        Some(engine) => {
            engine
                .set_muted(muted)
                .map_err(|error| ApiError::new("agora_mute", format!("设置静音失败：{error}")))?;
            if let Ok(mut guard) = state.voice.lock() {
                if let Some(session) = guard.as_mut() {
                    session.muted = muted;
                }
            }
            Ok(ready_ok())
        }
        None => Err(ApiError::new("not_in_voice", "当前不在语音中")),
    }
}

#[tauri::command]
pub fn voice_set_mic_volume(state: State<'_, AppState>, volume: i32) -> Result<Value, ApiError> {
    let engine = state
        .active_engine()
        .ok_or_else(|| ApiError::new("not_in_voice", "当前不在语音中"))?;
    engine
        .set_recording_volume(volume.clamp(0, 100))
        .map_err(|error| ApiError::new("agora_volume", format!("设置麦克风音量失败：{error}")))?;
    Ok(ready_ok())
}

#[tauri::command]
pub fn voice_set_speaker_volume(state: State<'_, AppState>, volume: i32) -> Result<Value, ApiError> {
    let engine = state
        .active_engine()
        .ok_or_else(|| ApiError::new("not_in_voice", "当前不在语音中"))?;
    engine
        .set_playback_volume(volume.clamp(0, 100))
        .map_err(|error| ApiError::new("agora_volume", format!("设置扬声器音量失败：{error}")))?;
    Ok(ready_ok())
}

#[tauri::command]
pub fn voice_set_user_volume(
    state: State<'_, AppState>,
    uid: u32,
    volume: i32,
) -> Result<Value, ApiError> {
    let engine = state
        .active_engine()
        .ok_or_else(|| ApiError::new("not_in_voice", "当前不在语音中"))?;
    engine
        .set_user_playback_volume(uid, volume.clamp(0, 300))
        .map_err(|error| ApiError::new("agora_volume", format!("设置成员音量失败：{error}")))?;
    Ok(ready_ok())
}

/* ------------------------------ 音乐共享 ------------------------------ */

fn inactive_music_status() -> VoiceMusicStatus {
    VoiceMusicStatus {
        active: false,
        kind: None,
        label: None,
        process_id: None,
        app_name: None,
    }
}

fn music_status_of(session: &VoiceSession) -> VoiceMusicStatus {
    #[cfg(target_os = "windows")]
    if let Some(music) = session.music.as_ref() {
        return VoiceMusicStatus {
            active: true,
            kind: Some(music.kind.clone()),
            label: Some(music.label.clone()),
            process_id: music.process_id,
            app_name: music.app_name.clone(),
        };
    }
    let _ = session;
    inactive_music_status()
}

#[cfg(target_os = "windows")]
fn stop_session_music(engine: &Arc<AgoraEngine>, music: &mut Option<MusicSession>) -> bool {
    match music.take() {
        Some(session) => {
            session.control.stop();
            let _ = engine.music_stop();
            true
        }
        None => false,
    }
}

#[cfg(not(target_os = "windows"))]
fn stop_session_music(_engine: &Arc<AgoraEngine>, music: &mut Option<MusicSession>) -> bool {
    music.take().is_some()
}

#[tauri::command]
pub fn voice_music_apps() -> Result<Vec<crate::screen_share::ScreenAudioApp>, ApiError> {
    #[cfg(target_os = "android")]
    {
        return Ok(Vec::new());
    }
    #[cfg(not(target_os = "android"))]
    {
    Ok(crate::agora::list_audio_apps()
        .into_iter()
        .filter(|app| app.process_id > 0 && !app.app_name.is_empty())
        .map(|app| crate::screen_share::ScreenAudioApp {
            process_id: app.process_id as u32,
            app_name: app.app_name,
        })
        .collect())
    }
}

#[tauri::command]
pub fn voice_music_status(state: State<'_, AppState>) -> VoiceMusicStatus {
    state
        .voice
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(music_status_of))
        .unwrap_or_else(inactive_music_status)
}

#[tauri::command]
pub async fn voice_music_start(
    app: AppHandle,
    state: State<'_, AppState>,
    kind: String,
    process_id: Option<u32>,
    app_name: Option<String>,
) -> Result<VoiceMusicStatus, ApiError> {
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (app, state, kind, process_id, app_name);
        return Err(ApiError::new(
            "music_unsupported",
            "当前平台暂不支持音乐共享，请在 Windows 桌面端使用",
        ));
    }

    #[cfg(target_os = "windows")]
    {
        let kind = if kind == "app" { "app" } else { "system" };
        let engine = state
            .active_engine()
            .ok_or_else(|| ApiError::new("not_in_voice", "请先加入语音"))?;
        let voice = state.voice_handle();

        let (mut capture, label, pid, app_label) = if kind == "app" {
            let pid = process_id
                .ok_or_else(|| ApiError::new("invalid_argument", "缺少要共享的应用进程"))?;
            let mut capture = AudioCapture::application(pid).map_err(|error| {
                ApiError::new("music_capture", format!("无法捕获该应用的音频：{error:#}"))
            })?;
            capture.ready().await.map_err(|error| {
                ApiError::new("music_capture", format!("应用音频启动失败：{error:#}"))
            })?;
            let label = app_name
                .clone()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| format!("应用 {pid}"));
            (capture, label, Some(pid), app_name)
        } else {
            let target = capture::targets()
                .map_err(|error| {
                    ApiError::new("music_capture", format!("枚举音频输出失败：{error}"))
                })?
                .into_iter()
                .find(|target| target.kind == TargetKind::Display)
                .ok_or_else(|| ApiError::new("music_capture", "没有可用的系统音频输出"))?;
            let mut capture = AudioCapture::start(target).map_err(|error| {
                ApiError::new("music_capture", format!("无法捕获系统音频：{error:#}"))
            })?;
            capture.ready().await.map_err(|error| {
                ApiError::new("music_capture", format!("系统音频启动失败：{error:#}"))
            })?;
            (capture, "系统音频".to_owned(), None, None)
        };

        let id = NEXT_MUSIC_ID.fetch_add(1, Ordering::Relaxed);
        let control = capture.control();
        {
            let mut guard = voice
                .lock()
                .map_err(|_| ApiError::new("state", "语音状态异常"))?;
            let session = guard
                .as_mut()
                .ok_or_else(|| ApiError::new("not_in_voice", "请先加入语音"))?;
            stop_session_music(&session.engine, &mut session.music);
            session.engine.music_start().map_err(|error| {
                ApiError::new("agora_music", format!("创建音乐音轨失败：{error}"))
            })?;
            session.music = Some(MusicSession {
                id,
                control,
                label: label.clone(),
                kind: kind.to_owned(),
                process_id: pid,
                app_name: app_label.clone(),
            });
        }

        let _ = app.emit(
            "voice-music-event",
            serde_json::json!({
                "active": true,
                "kind": kind,
                "label": label,
                "processId": pid,
                "appName": app_label,
            }),
        );
        spawn_music_capture(app.clone(), voice, Arc::clone(&engine), capture, id);
        Ok(VoiceMusicStatus {
            active: true,
            kind: Some(kind.to_owned()),
            label: Some(label),
            process_id: pid,
            app_name: app_label,
        })
    }
}

#[tauri::command]
pub fn voice_music_stop(app: AppHandle, state: State<'_, AppState>) -> Result<Value, ApiError> {
    let mut guard = state
        .voice
        .lock()
        .map_err(|_| ApiError::new("state", "语音状态异常"))?;
    let Some(session) = guard.as_mut() else {
        return Ok(ready_ok());
    };
    let had_music = stop_session_music(&session.engine, &mut session.music);
    drop(guard);
    if had_music {
        let _ = app.emit("voice-music-event", serde_json::json!({ "active": false }));
    }
    Ok(ready_ok())
}

#[cfg(target_os = "windows")]
fn spawn_music_capture(
    app: AppHandle,
    voice: Arc<Mutex<Option<VoiceSession>>>,
    engine: Arc<AgoraEngine>,
    mut capture: AudioCapture,
    id: u64,
) {
    tauri::async_runtime::spawn(async move {
        let mut message: Option<String> = None;
        loop {
            match capture.recv().await {
                Some(Ok(frame)) => {
                    let frames = frame.samples.len() / 2;
                    if frames == 0 {
                        continue;
                    }
                    let pcm: Vec<i16> = frame
                        .samples
                        .iter()
                        .map(|sample| (sample.clamp(-1.0, 1.0) * 32767.0) as i16)
                        .collect();
                    if engine.music_push(&pcm, frames as i32).is_err() {
                        message = Some("音乐音轨已失效".to_owned());
                        break;
                    }
                }
                Some(Err(error)) => {
                    message = Some(format!("音乐采集中断：{error:#}"));
                    break;
                }
                None => break,
            }
        }
        let mut still_active = false;
        if let Ok(mut guard) = voice.lock() {
            if let Some(session) = guard.as_mut() {
                if session.music.as_ref().map(|music| music.id) == Some(id) {
                    session.music = None;
                    still_active = true;
                }
            }
        }
        if still_active {
            let _ = engine.music_stop();
            let _ = app.emit(
                "voice-music-event",
                serde_json::json!({ "active": false, "message": message }),
            );
        }
    });
}

#[tauri::command]
pub fn voice_current(state: State<'_, AppState>) -> Option<VoiceJoinInfo> {
    state
        .voice
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().map(session_info))
}

fn voice_event_kind(kind: AgoraEventKind) -> &'static str {
    match kind {
        AgoraEventKind::JoinSuccess => "joinSuccess",
        AgoraEventKind::RejoinSuccess => "rejoinSuccess",
        AgoraEventKind::UserJoined => "userJoined",
        AgoraEventKind::UserOffline => "userOffline",
        AgoraEventKind::Left => "left",
        AgoraEventKind::Error => "error",
        AgoraEventKind::TokenExpiring => "tokenExpiring",
        AgoraEventKind::ConnectionState => "connectionState",
        AgoraEventKind::LocalAudioState => "localAudioState",
        AgoraEventKind::RemoteAudioState => "remoteAudioState",
        AgoraEventKind::AudioVolume => "audioVolume",
        AgoraEventKind::UserInfo => "userInfo",
        AgoraEventKind::AudioPublishState => "audioPublishState",
        AgoraEventKind::VideoPublishState => "videoPublishState",
        AgoraEventKind::RemoteVideoState => "remoteVideoState",
        AgoraEventKind::FirstRemoteVideoFrame => "firstRemoteVideoFrame",
        AgoraEventKind::FirstLocalVideoFrame => "firstLocalVideoFrame",
        AgoraEventKind::LocalVideoState => "localVideoState",
        AgoraEventKind::VideoSizeChanged => "videoSizeChanged",
        AgoraEventKind::RemoteUserState => "remoteUserState",
        AgoraEventKind::StreamMessage => "streamMessage",
        AgoraEventKind::SnapshotTaken => "snapshotTaken",
        AgoraEventKind::CallState => "callState",
        AgoraEventKind::Unknown(_) => "unknown",
    }
}

/// Drain native SDK events from the active engine and forward them to Vue.
/// This thread only handles control/status events; audio never passes through.
pub(crate) fn spawn_voice_monitor(app: AppHandle, voice: Arc<Mutex<Option<VoiceSession>>>) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_millis(80));
        let event = {
            let Ok(guard) = voice.lock() else {
                break;
            };
            let Some(session) = guard.as_ref() else {
                continue;
            };
            match session.engine.try_recv() {
                Ok(event) => Some(event),
                Err(TryRecvError::Empty) | Err(TryRecvError::Disconnected) => None,
            }
        };
        if let Some(event) = event {
            dispatch_voice_event(&app, &voice, event);
        }
    });
}

fn needs_credential_fallback(kind: AgoraEventKind, code: i32) -> bool {
    match kind {
        // 101 无效 AppID、102 无效频道名、109/110 Token 无效/过期、17 加入被拒（额度用尽时常见的拒绝）、114 无效 UserAccount
        AgoraEventKind::Error => matches!(code, 17 | 101 | 102 | 109 | 110 | 114),
        // CONNECTION_STATE_FAILED = 4
        AgoraEventKind::ConnectionState => code == 4,
        _ => false,
    }
}

fn dispatch_voice_event(
    app: &AppHandle,
    voice: &Arc<Mutex<Option<VoiceSession>>>,
    event: AgoraEvent,
) {
    crate::voice_extras::handle_voice_event(app, &event);
    crate::screen_share::handle_agora_event(app, &event);
    // Android phone-call state is delivered to Vue as `voice-call-state` by
    // voice_extras; it is not part of the general `voice-event` stream.
    if event.kind == AgoraEventKind::CallState {
        return;
    }
    let event_kind = event.kind;
    let mut payload = VoiceEventPayload {
        kind: voice_event_kind(event_kind).to_owned(),
        code: event.code,
        reason: event.reason,
        elapsed_ms: event.elapsed_ms,
        uid: event.uid,
        channel: event.channel.clone(),
        user_account: event.user_account.clone(),
        message: event.message.clone(),
        room_code: None,
        expires_at: None,
        credential: None,
        app_id: None,
    };
    let mut request_renewal = false;
    let mut request_fallback = false;
    if let Ok(mut guard) = voice.lock() {
        if let Some(session) = guard.as_mut() {
            payload.room_code = Some(session.room_code.clone());
            payload.expires_at = Some(session.expires_at);
            payload.credential = Some(session.credential.clone());
            payload.app_id = Some(session.app_id.clone());
            if event_kind == AgoraEventKind::JoinSuccess {
                session.uid = Some(event.uid);
            }
            if event_kind == AgoraEventKind::TokenExpiring && !session.renewing {
                session.renewing = true;
                request_renewal = true;
            }
            if needs_credential_fallback(event_kind, event.code)
                && session.credential == "primary"
                && !session.switching
                && !request_renewal
            {
                session.switching = true;
                request_fallback = true;
            }
        }
    }
    let _ = app.emit("voice-event", payload);
    if request_renewal {
        spawn_token_renewal(app.clone(), Arc::clone(voice));
    }
    if request_fallback {
        // 主用声网凭据额度用尽 / 鉴权失败：自动切换到备用凭据。
        spawn_credential_fallback(app.clone(), Arc::clone(voice));
    }
}

fn spawn_token_renewal(app: AppHandle, voice: Arc<Mutex<Option<VoiceSession>>>) {
    let (api, room_code, account, credential) = match voice.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(session) => (
                session.api.clone(),
                session.room_code.clone(),
                session.account.clone(),
                session.credential.clone(),
            ),
            None => return,
        },
        Err(_) => return,
    };
    tauri::async_runtime::spawn(async move {
        let result = api
            .room_token(&room_code, &account, "app", Some(&credential))
            .await;
        let mut active = false;
        let mut renewed_expires: Option<i64> = None;
        let mut failure: Option<String> = None;
        match result {
            Ok(rtc) => {
                if let Ok(mut guard) = voice.lock() {
                    if let Some(session) = guard.as_mut() {
                        if session.room_code == room_code && session.credential == rtc.credential {
                            active = true;
                            match session.engine.renew_token(&rtc.token) {
                                Ok(()) => {
                                    session.expires_at = rtc.expires_at;
                                    renewed_expires = Some(rtc.expires_at);
                                }
                                Err(error) => {
                                    failure = Some(format!("语音令牌更新失败：{error}"));
                                }
                            }
                            session.renewing = false;
                        }
                    }
                }
            }
            Err(error) => {
                if let Ok(mut guard) = voice.lock() {
                    if let Some(session) = guard.as_mut() {
                        if session.room_code == room_code {
                            active = true;
                            session.renewing = false;
                        }
                    }
                }
                failure = Some(error.message);
            }
        }
        if !active {
            return;
        }
        let payload = VoiceEventPayload {
            kind: if failure.is_none() {
                "tokenRenewed".to_owned()
            } else {
                "tokenRenewFailed".to_owned()
            },
            code: 0,
            reason: 0,
            elapsed_ms: 0,
            uid: 0,
            channel: None,
            user_account: None,
            message: failure,
            room_code: Some(room_code),
            expires_at: renewed_expires,
            credential: Some(credential),
            app_id: None,
        };
        let _ = app.emit("voice-event", payload);
    });
}

fn spawn_credential_fallback(app: AppHandle, voice: Arc<Mutex<Option<VoiceSession>>>) {
    let (api, room_code, account) = match voice.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(session) if session.credential == "primary" => (
                session.api.clone(),
                session.room_code.clone(),
                session.account.clone(),
            ),
            _ => return,
        },
        Err(_) => return,
    };
    let _ = app.emit(
        "voice-event",
        VoiceEventPayload {
            kind: "credentialFallback".to_owned(),
            code: 0,
            reason: 0,
            elapsed_ms: 0,
            uid: 0,
            channel: None,
            user_account: None,
            message: Some("主用声网凭据不可用，正在切换到备用凭据".to_owned()),
            room_code: Some(room_code.clone()),
            expires_at: None,
            credential: Some("backup".to_owned()),
            app_id: None,
        },
    );
    tauri::async_runtime::spawn(async move {
        let result = async {
            let rtc = api
                .room_token(&room_code, &account, "app", Some("backup"))
                .await?;
            let engine = AgoraEngine::create(&rtc.app_id)
                .map_err(|error| ApiError::new("agora_create", format!("创建备用声网引擎失败：{error}")))?;
            if let Err(error) = engine.join(&rtc.token, &rtc.channel_name, &rtc.user_account) {
                let _ = engine.leave();
                return Err(ApiError::new(
                    "agora_join",
                    format!("加入备用声网频道失败：{error}"),
                ));
            }
            let previous = {
                let mut guard = voice
                    .lock()
                    .map_err(|_| ApiError::new("state", "语音状态异常"))?;
                match guard.as_mut() {
                    Some(session) if session.room_code == room_code => {
                        let old = std::mem::replace(
                            session,
                            VoiceSession {
                                engine: Arc::new(engine),
                                room_code: room_code.clone(),
                                app_id: rtc.app_id.clone(),
                                credential: rtc.credential.clone(),
                                channel_name: rtc.channel_name.clone(),
                                account: rtc.user_account.clone(),
                                uid: None,
                                muted: false,
                                renewing: false,
                                switching: false,
                                api,
                                expires_at: rtc.expires_at,
                                music: None,
                            },
                        );
                        Some(old)
                    }
                    _ => {
                        let _ = engine_ref_leave(&engine);
                        None
                    }
                }
            };
            let Some(mut old) = previous else {
                return Err(ApiError::new("not_in_voice", "语音会话已结束"));
            };
            if stop_session_music(&old.engine, &mut old.music) {
                let _ = app.emit("voice-music-event", serde_json::json!({ "active": false }));
            }
            let _ = old.engine.leave();
            if let Some(screen) = app.try_state::<Arc<ScreenShareManager>>() {
                screen.reset();
            }
            Ok(rtc)
        }
        .await;
        match result {
            Ok(rtc) => {
                let _ = app.emit(
                    "voice-event",
                    VoiceEventPayload {
                        kind: "credentialSwitched".to_owned(),
                        code: 0,
                        reason: 0,
                        elapsed_ms: 0,
                        uid: 0,
                        channel: Some(rtc.channel_name),
                        user_account: Some(rtc.user_account),
                        message: Some("已切换到备用声网凭据".to_owned()),
                        room_code: Some(room_code),
                        expires_at: Some(rtc.expires_at),
                        credential: Some(rtc.credential),
                        app_id: Some(rtc.app_id),
                    },
                );
            }
            Err(error) => {
                if let Ok(mut guard) = voice.lock() {
                    if let Some(session) = guard.as_mut() {
                        if session.room_code == room_code {
                            session.switching = false;
                        }
                    }
                }
                let _ = app.emit(
                    "voice-event",
                    VoiceEventPayload {
                        kind: "error".to_owned(),
                        code: 0,
                        reason: 0,
                        elapsed_ms: 0,
                        uid: 0,
                        channel: None,
                        user_account: None,
                        message: Some(format!("备用声网凭据切换失败：{}", error.message)),
                        room_code: Some(room_code),
                        expires_at: None,
                        credential: Some("backup".to_owned()),
                        app_id: None,
                    },
                );
            }
        }
    });
}

fn engine_ref_leave(engine: &AgoraEngine) -> Result<(), crate::agora::AgoraError> {
    engine.leave()
}
