//! Voice extras (contract V3–V9): device selection, replay sample, mic level,
//! recording, music mode and reconnect helpers.
//!
//! Windows native work lives in `native/src/lume_voice_ext.cpp` (WASAPI for
//! device-independent replay/level, Agora for live recording + data stream).
//! Android reuses the Kotlin bridge (`AgoraVoice.kt`).

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::agora::{AgoraEngine, AgoraEvent, AgoraEventKind};
use crate::commands::AppState;

// ---------------------------------------------------------------------------
// Preferences (voice-prefs.json in the Tauri app config dir, shared by accounts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayConfirmedEntry {
    pub name: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct VoicePrefs {
    pub input_device_id: Option<String>,
    pub output_device_id: Option<String>,
    pub muted: bool,
    pub mode: String,
    pub sensitivity: i32,
    /// Microphone noise suppression: "off" | "balanced" | "aggressive".
    pub noise_suppression: String,
    pub replay_confirmed: BTreeMap<String, ReplayConfirmedEntry>,
}

impl Default for VoicePrefs {
    fn default() -> Self {
        Self {
            input_device_id: None,
            output_device_id: None,
            muted: false,
            mode: "voice".to_string(),
            sensitivity: 50,
            noise_suppression: "balanced".to_string(),
            replay_confirmed: BTreeMap::new(),
        }
    }
}

impl VoicePrefs {
    fn normalized(mut self) -> Self {
        if self.mode != "voice" && self.mode != "ptt" {
            self.mode = "voice".to_string();
        }
        self.sensitivity = self.sensitivity.clamp(0, 100);
        if !matches!(
            self.noise_suppression.as_str(),
            "off" | "balanced" | "aggressive"
        ) {
            self.noise_suppression = "balanced".to_string();
        }
        if let Some(id) = &self.input_device_id {
            if id.is_empty() {
                self.input_device_id = None;
            }
        }
        if let Some(id) = &self.output_device_id {
            if id.is_empty() {
                self.output_device_id = None;
            }
        }
        self
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Map the persisted preference onto the Agora AINS call arguments.
pub fn noise_suppression_args(mode: &str) -> (bool, u8) {
    match mode {
        "off" => (false, 0),
        "aggressive" => (true, 1),
        // "balanced" and anything unexpected.
        _ => (true, 0),
    }
}

fn action_ok() -> serde_json::Value {
    serde_json::json!({ "ok": true })
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct AudioSelection {
    input: Option<String>,
    output: Option<String>,
    listen_only: bool,
}

struct RecordingRuntime {
    started_at: i64,
    /// Final recording path shown to the frontend.
    path: PathBuf,
    /// In-progress file; renamed to `path` after a normal stop.
    part: PathBuf,
    by_label: Option<String>,
    stream_id: i32,
    engine: Arc<AgoraEngine>,
}

struct MicTestRuntime {
    stop: Arc<AtomicBool>,
}

pub struct VoiceExtrasState {
    app: AppHandle,
    prefs_path: PathBuf,
    prefs: Mutex<VoicePrefs>,
    selection: Mutex<AudioSelection>,
    local_uid: AtomicU32,
    recording: Mutex<Option<RecordingRuntime>>,
    last_recording: Mutex<Option<String>>,
    mic_test: Mutex<Option<MicTestRuntime>>,
    music_mode: AtomicBool,
    reconnect_generation: AtomicU64,
    reconnecting: AtomicBool,
    reconnect_capture_suspended: AtomicBool,
}

impl VoiceExtrasState {
    pub fn new(app: AppHandle) -> Self {
        let prefs_path = app
            .path()
            .app_config_dir()
            .map(|dir| dir.join("voice-prefs.json"))
            .unwrap_or_else(|_| std::env::temp_dir().join("lume-voice-prefs.json"));
        let prefs = fs::read_to_string(&prefs_path)
            .ok()
            .and_then(|text| serde_json::from_str::<VoicePrefs>(&text).ok())
            .unwrap_or_default()
            .normalized();
        let selection = AudioSelection {
            input: prefs.input_device_id.clone().filter(|id| id != "__listen_only__"),
            output: prefs.output_device_id.clone(),
            listen_only: prefs.input_device_id.as_deref() == Some("__listen_only__"),
        };
        let state = Self {
            app,
            prefs_path,
            prefs: Mutex::new(prefs),
            selection: Mutex::new(selection),
            local_uid: AtomicU32::new(0),
            recording: Mutex::new(None),
            last_recording: Mutex::new(None),
            mic_test: Mutex::new(None),
            music_mode: AtomicBool::new(false),
            reconnect_generation: AtomicU64::new(0),
            reconnecting: AtomicBool::new(false),
            reconnect_capture_suspended: AtomicBool::new(false),
        };
        state.cleanup_stale_parts();
        state
    }

    fn save_prefs(&self, prefs: &VoicePrefs) -> Result<(), String> {
        if let Some(parent) = self.prefs_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("创建语音偏好目录失败：{e}"))?;
        }
        let text = serde_json::to_string_pretty(prefs)
            .map_err(|e| format!("序列化语音偏好失败：{e}"))?;
        fs::write(&self.prefs_path, text).map_err(|e| format!("保存语音偏好失败：{e}"))?;
        Ok(())
    }

    /// Noise-suppression setting applied to a (re)joined engine:
    /// `(enabled, AINS mode code)` where 0 = balanced, 1 = aggressive.
    pub fn noise_suppression(&self) -> (bool, u8) {
        let mode = self
            .prefs
            .lock()
            .map(|prefs| prefs.noise_suppression.clone())
            .unwrap_or_else(|_| "balanced".to_string());
        noise_suppression_args(&mode)
    }

    fn recordings_dir(&self) -> PathBuf {
        if let Ok(audio) = self.app.path().audio_dir() {
            let dir = audio.join("Lume").join("Recordings");
            if fs::create_dir_all(&dir).is_ok() {
                return dir;
            }
        }
        let dir = self
            .app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| std::env::temp_dir())
            .join("recordings");
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn cleanup_stale_parts(&self) {
        let dir = self.recordings_dir();
        let Ok(entries) = fs::read_dir(&dir) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.contains(".part") && entry.path().is_file() {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    fn latest_recording(&self) -> Option<String> {
        if let Some(path) = self.last_recording.lock().ok().and_then(|g| g.clone()) {
            if std::path::Path::new(&path).exists() {
                return Some(path);
            }
        }
        let dir = self.recordings_dir();
        let mut newest: Option<(SystemTime, PathBuf)> = None;
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().map(|e| e == "aac") != Some(true) {
                    continue;
                }
                let Ok(meta) = entry.metadata() else { continue };
                let Ok(modified) = meta.modified() else { continue };
                if newest.as_ref().map(|(t, _)| modified > *t).unwrap_or(true) {
                    newest = Some((modified, path));
                }
            }
        }
        newest.map(|(_, p)| p.to_string_lossy().to_string())
    }
}

// ---------------------------------------------------------------------------
// Native FFI (Windows). On other platforms the stubs return a clear error.
// ---------------------------------------------------------------------------

#[cfg(not(target_os = "android"))]
mod voice_native {
    use std::ffi::CString;
    use std::os::raw::{c_char, c_void};

    use serde::Serialize;

    use super::AgoraEngine;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct RawVoiceDeviceInfo {
        id: [c_char; 512],
        name: [c_char; 256],
        is_default: i32,
        reserved: i32,
    }

    unsafe extern "C" {
        fn lume_voice_list_devices(
            kind: i32,
            out: *mut RawVoiceDeviceInfo,
            capacity: i32,
        ) -> i32;
        fn lume_voice_apply_audio_device(
            engine_handle: *mut c_void,
            kind: i32,
            device_id: *const c_char,
        ) -> i32;
        fn lume_voice_set_listen_only(
            engine_handle: *mut c_void,
            enabled: i32,
            muted: i32,
        ) -> i32;
        fn lume_voice_start_audio_recording(
            engine_handle: *mut c_void,
            file_path: *const c_char,
        ) -> i32;
        fn lume_voice_stop_audio_recording(engine_handle: *mut c_void) -> i32;
        fn lume_voice_create_data_stream(
            engine_handle: *mut c_void,
            out_stream_id: *mut i32,
        ) -> i32;
        fn lume_voice_send_stream_message(
            engine_handle: *mut c_void,
            stream_id: i32,
            data: *const c_char,
            length: i32,
        ) -> i32;
        fn lume_voice_replay_record(
            device_id: *const c_char,
            duration_ms: i32,
            out_len: *mut i32,
        ) -> *mut c_void;
        fn lume_voice_free(ptr: *mut c_void);
        fn lume_voice_sample_level(device_id: *const c_char, duration_ms: i32) -> i32;
    }

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct VoiceAudioDevice {
        pub id: String,
        pub name: String,
        pub is_default: bool,
    }

    fn read_c_string(buf: &[c_char]) -> String {
        let bytes: Vec<u8> = buf
            .iter()
            .take_while(|c| **c != 0)
            .map(|c| *c as u8)
            .collect();
        String::from_utf8_lossy(&bytes).to_string()
    }

    pub fn list_devices(kind: i32) -> Result<Vec<VoiceAudioDevice>, String> {
        let total = unsafe { lume_voice_list_devices(kind, std::ptr::null_mut(), 0) };
        if total < 0 {
            return Err(format!("读取音频设备失败（错误码 {total}）"));
        }
        if total == 0 {
            return Ok(Vec::new());
        }
        let mut out: Vec<RawVoiceDeviceInfo> = Vec::with_capacity(total as usize);
        for _ in 0..total {
            out.push(unsafe { std::mem::zeroed::<RawVoiceDeviceInfo>() });
        }
        let got = unsafe { lume_voice_list_devices(kind, out.as_mut_ptr(), total) };
        if got < 0 {
            return Err(format!("读取音频设备失败（错误码 {got}）"));
        }
        Ok(out
            .into_iter()
            .take(got.max(0) as usize)
            .map(|d| VoiceAudioDevice {
                id: read_c_string(&d.id),
                name: read_c_string(&d.name),
                is_default: d.is_default != 0,
            })
            .collect())
    }

    fn cstr(s: &str) -> Result<CString, String> {
        CString::new(s).map_err(|_| "设备参数包含非法字符".to_string())
    }

    pub fn apply_audio_device(engine: &AgoraEngine, kind: i32, device_id: &str) -> Result<(), String> {
        let value = cstr(device_id)?;
        let ret = unsafe { lume_voice_apply_audio_device(engine.raw_handle(), kind, value.as_ptr()) };
        if ret == 0 {
            Ok(())
        } else {
            Err(format!("切换音频设备失败（错误码 {ret}）"))
        }
    }

    pub fn set_listen_only(engine: &AgoraEngine, enabled: bool, muted: bool) -> Result<(), String> {
        let ret = unsafe {
            lume_voice_set_listen_only(engine.raw_handle(), i32::from(enabled), i32::from(muted))
        };
        if ret == 0 {
            Ok(())
        } else {
            Err(format!("切换麦克风采集失败（错误码 {ret}）"))
        }
    }

    pub fn start_audio_recording(engine: &AgoraEngine, path: &str) -> Result<(), String> {
        let value = cstr(path)?;
        let ret = unsafe { lume_voice_start_audio_recording(engine.raw_handle(), value.as_ptr()) };
        if ret == 0 {
            Ok(())
        } else {
            Err(format!("开始录音失败（错误码 {ret}）"))
        }
    }

    pub fn stop_audio_recording(engine: &AgoraEngine) -> Result<(), String> {
        let ret = unsafe { lume_voice_stop_audio_recording(engine.raw_handle()) };
        if ret == 0 {
            Ok(())
        } else {
            Err(format!("停止录音失败（错误码 {ret}）"))
        }
    }

    pub fn create_data_stream(engine: &AgoraEngine) -> Result<i32, String> {
        let mut stream_id: i32 = 0;
        let ret = unsafe { lume_voice_create_data_stream(engine.raw_handle(), &mut stream_id) };
        if ret == 0 {
            Ok(stream_id)
        } else {
            Err(format!("创建语音数据流失败（错误码 {ret}）"))
        }
    }

    pub fn send_stream_message(engine: &AgoraEngine, stream_id: i32, text: &str) -> Result<(), String> {
        let bytes = text.as_bytes();
        let ret = unsafe {
            lume_voice_send_stream_message(
                engine.raw_handle(),
                stream_id,
                bytes.as_ptr() as *const c_char,
                bytes.len() as i32,
            )
        };
        if ret == 0 {
            Ok(())
        } else {
            Err(format!("发送语音数据流失败（错误码 {ret}）"))
        }
    }

    pub fn replay_record(device_id: &str, duration_ms: i32) -> Result<Vec<u8>, String> {
        let device = cstr(device_id)?;
        let mut out_len: i32 = 0;
        let ptr = unsafe {
            lume_voice_replay_record(device.as_ptr(), duration_ms, &mut out_len)
        };
        if ptr.is_null() || out_len <= 0 {
            if !ptr.is_null() {
                unsafe { lume_voice_free(ptr) };
            }
            return Err("试听录制失败：无法打开所选麦克风（可能被占用或没有输入设备）".to_string());
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr as *const u8, out_len as usize).to_vec() };
        unsafe { lume_voice_free(ptr) };
        Ok(bytes)
    }

    pub fn sample_level(device_id: &str, duration_ms: i32) -> i32 {
        // CString can fail only on an interior NUL; treat that as no device.
        let Ok(device) = cstr(device_id) else { return -1 };
        unsafe { lume_voice_sample_level(device.as_ptr(), duration_ms) }
    }
}

#[cfg(target_os = "android")]
mod voice_native {
    use super::AgoraEngine;
    use serde::Serialize;

    #[derive(Debug, Clone, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct VoiceAudioDevice {
        pub id: String,
        pub name: String,
        pub is_default: bool,
    }

    pub fn list_devices(_kind: i32) -> Result<Vec<VoiceAudioDevice>, String> {
        // Android has no device enumeration; report an empty list so the
        // prejoin gate can still offer 「仅收听（无麦克风）」 and join voice.
        Ok(Vec::new())
    }
    pub fn apply_audio_device(_engine: &AgoraEngine, _kind: i32, _device_id: &str) -> Result<(), String> {
        Err("该平台暂不支持设备选择".to_string())
    }
    pub fn set_listen_only(_engine: &AgoraEngine, _enabled: bool, _muted: bool) -> Result<(), String> {
        Err("该平台暂不支持仅收听".to_string())
    }
    pub fn start_audio_recording(_engine: &AgoraEngine, _path: &str) -> Result<(), String> {
        Err("该平台暂不支持录音".to_string())
    }
    pub fn stop_audio_recording(_engine: &AgoraEngine) -> Result<(), String> {
        Err("该平台暂不支持录音".to_string())
    }
    pub fn create_data_stream(_engine: &AgoraEngine) -> Result<i32, String> {
        Err("该平台暂不支持数据流".to_string())
    }
    pub fn send_stream_message(_engine: &AgoraEngine, _stream_id: i32, _text: &str) -> Result<(), String> {
        Err("该平台暂不支持数据流".to_string())
    }
    pub fn replay_record(_device_id: &str, _duration_ms: i32) -> Result<Vec<u8>, String> {
        Err("该平台暂不支持试听录制".to_string())
    }
    pub fn sample_level(_device_id: &str, _duration_ms: i32) -> i32 {
        -1
    }
}

pub use voice_native::VoiceAudioDevice;

// ---------------------------------------------------------------------------
// Wire payloads
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceAudioDevices {
    pub inputs: Vec<VoiceAudioDevice>,
    pub outputs: Vec<VoiceAudioDevice>,
    pub current_input_id: Option<String>,
    pub current_output_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceReplayRecording {
    pub mime: String,
    pub base64: String,
    pub duration_ms: i32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceRecordingStartResult {
    pub recording: bool,
    pub started_at: i64,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceRecordingStopResult {
    pub path: String,
    pub duration_ms: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceRecordingStatus {
    pub recording: bool,
    pub started_at: Option<i64>,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceRecordingEventPayload {
    pub recording: bool,
    pub started_at: Option<i64>,
    pub path: Option<String>,
    pub by_uid: Option<u32>,
    pub by_label: Option<String>,
}

// ---------------------------------------------------------------------------
// Commands: prefs
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn voice_prefs_get(state: State<'_, VoiceExtrasState>) -> Result<VoicePrefs, String> {
    let prefs = state
        .prefs
        .lock()
        .map_err(|_| "语音偏好状态异常".to_string())?;
    Ok(prefs.clone())
}

fn merge_prefs_patch(prefs: &mut VoicePrefs, patch: &serde_json::Value) -> Result<(), String> {
    let obj = patch
        .as_object()
        .ok_or_else(|| "语音偏好参数格式错误".to_string())?;
    if let Some(v) = obj.get("inputDeviceId") {
        prefs.input_device_id = if v.is_null() {
            None
        } else {
            let s = v
                .as_str()
                .ok_or_else(|| "inputDeviceId 必须是字符串或 null".to_string())?;
            if s.is_empty() { None } else { Some(s.to_string()) }
        };
    }
    if let Some(v) = obj.get("outputDeviceId") {
        prefs.output_device_id = if v.is_null() {
            None
        } else {
            let s = v
                .as_str()
                .ok_or_else(|| "outputDeviceId 必须是字符串或 null".to_string())?;
            if s.is_empty() { None } else { Some(s.to_string()) }
        };
    }
    if let Some(v) = obj.get("muted") {
        prefs.muted = v.as_bool().ok_or_else(|| "muted 必须是布尔值".to_string())?;
    }
    if let Some(v) = obj.get("mode") {
        let mode = v.as_str().ok_or_else(|| "mode 必须是字符串".to_string())?;
        if mode != "voice" && mode != "ptt" {
            return Err("mode 只能是 voice 或 ptt".to_string());
        }
        prefs.mode = mode.to_string();
    }
    if let Some(v) = obj.get("sensitivity") {
        let n = v.as_f64().ok_or_else(|| "sensitivity 必须是数字".to_string())?;
        prefs.sensitivity = n.round().clamp(0.0, 100.0) as i32;
    }
    if let Some(v) = obj.get("noiseSuppression") {
        let mode = v
            .as_str()
            .ok_or_else(|| "noiseSuppression 必须是字符串".to_string())?;
        if !matches!(mode, "off" | "balanced" | "aggressive") {
            return Err("noiseSuppression 只能是 off、balanced 或 aggressive".to_string());
        }
        prefs.noise_suppression = mode.to_string();
    }
    if let Some(v) = obj.get("replayConfirmed") {
        if v.is_null() {
            prefs.replay_confirmed.clear();
        } else {
            let map = v
                .as_object()
                .ok_or_else(|| "replayConfirmed 必须是对象".to_string())?;
            let mut next = BTreeMap::new();
            for (key, entry) in map {
                let name = entry
                    .get("name")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string();
                let at = entry.get("at").and_then(|x| x.as_i64()).unwrap_or(0);
                next.insert(key.clone(), ReplayConfirmedEntry { name, at });
            }
            prefs.replay_confirmed = next;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn voice_prefs_set(
    state: State<'_, VoiceExtrasState>,
    patch: serde_json::Value,
) -> Result<VoicePrefs, String> {
    let mut prefs = state
        .prefs
        .lock()
        .map_err(|_| "语音偏好状态异常".to_string())?;
    merge_prefs_patch(&mut prefs, &patch)?;
    prefs.sensitivity = prefs.sensitivity.clamp(0, 100);
    state.save_prefs(&prefs)?;
    Ok(prefs.clone())
}

/// Switch microphone noise suppression immediately and persist the choice.
///
/// Applying while a voice session is live avoids a rejoin: Agora's AINS is a
/// local pre-processing stage, so the change takes effect on the next frame.
#[tauri::command]
pub fn voice_set_noise_suppression(
    state: State<'_, VoiceExtrasState>,
    app_state: State<'_, AppState>,
    mode: String,
) -> Result<VoicePrefs, String> {
    if !matches!(mode.as_str(), "off" | "balanced" | "aggressive") {
        return Err("降噪模式只能是 off、balanced 或 aggressive".to_string());
    }
    {
        let mut prefs = state
            .prefs
            .lock()
            .map_err(|_| "语音偏好状态异常".to_string())?;
        prefs.noise_suppression = mode.clone();
        state.save_prefs(&prefs)?;
    }
    let (enabled, code) = noise_suppression_args(&mode);
    if let Some(engine) = app_state.active_engine() {
        // Not joined yet is not an error: `voice_join` re-applies the pref.
        if let Err(error) = engine.set_noise_suppression(enabled, code) {
            if enabled {
                return Err(format!("开启麦克风降噪失败：{error}"));
            }
        }
    }
    state
        .prefs
        .lock()
        .map(|prefs| prefs.clone())
        .map_err(|_| "语音偏好状态异常".to_string())
}

#[tauri::command]
pub fn voice_prefs_clear(
    state: State<'_, VoiceExtrasState>,
    app_state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    {
        let mut prefs = state
            .prefs
            .lock()
            .map_err(|_| "语音偏好状态异常".to_string())?;
        *prefs = VoicePrefs::default();
        state.save_prefs(&prefs)?;
    }
    if let Ok(mut selection) = state.selection.lock() {
        *selection = AudioSelection::default();
    }
    if let Some(engine) = app_state.active_engine() {
        let _ = voice_native::set_listen_only(&engine, false, app_state.voice_muted().unwrap_or(false));
        let _ = voice_native::apply_audio_device(&engine, 0, "");
        let _ = voice_native::apply_audio_device(&engine, 1, "");
    }
    Ok(action_ok())
}

#[tauri::command]
pub fn voice_replay_confirm(
    state: State<'_, VoiceExtrasState>,
    device_id: String,
    device_name: String,
) -> Result<serde_json::Value, String> {
    if device_id.is_empty() {
        return Err("设备 ID 不能为空".to_string());
    }
    let mut prefs = state
        .prefs
        .lock()
        .map_err(|_| "语音偏好状态异常".to_string())?;
    prefs.replay_confirmed.insert(
        device_id,
        ReplayConfirmedEntry {
            name: device_name,
            at: now_ms(),
        },
    );
    state.save_prefs(&prefs)?;
    Ok(action_ok())
}

// ---------------------------------------------------------------------------
// Commands: devices / replay / mic level
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn voice_audio_devices(state: State<'_, VoiceExtrasState>) -> Result<VoiceAudioDevices, String> {
    let inputs = voice_native::list_devices(0)?;
    let outputs = voice_native::list_devices(1)?;
    let selection = state
        .selection
        .lock()
        .map_err(|_| "音频设备状态异常".to_string())?;
    let current_input_id = if selection.listen_only {
        None
    } else if selection.input.is_some() {
        selection.input.clone()
    } else {
        inputs.iter().find(|d| d.is_default).map(|d| d.id.clone())
    };
    let current_output_id = if selection.output.is_some() {
        selection.output.clone()
    } else {
        outputs.iter().find(|d| d.is_default).map(|d| d.id.clone())
    };
    Ok(VoiceAudioDevices {
        inputs,
        outputs,
        current_input_id,
        current_output_id,
    })
}

#[tauri::command]
pub fn voice_audio_select(
    state: State<'_, VoiceExtrasState>,
    app_state: State<'_, AppState>,
    kind: String,
    device_id: String,
) -> Result<serde_json::Value, String> {
    match kind.as_str() {
        "input" => {
            let listen_only = device_id.is_empty();
            let muted = app_state.voice_muted().unwrap_or(false);
            if let Some(engine) = app_state.active_engine() {
                if listen_only {
                    voice_native::set_listen_only(&engine, true, true)?;
                } else {
                    // Undo a previous listen-only state before applying the device.
                    voice_native::set_listen_only(&engine, false, muted)?;
                    voice_native::apply_audio_device(&engine, 0, &device_id)?;
                }
            }
            let mut selection = state
                .selection
                .lock()
                .map_err(|_| "音频设备状态异常".to_string())?;
            selection.listen_only = listen_only;
            selection.input = if listen_only { None } else { Some(device_id) };
        }
        "output" => {
            if let Some(engine) = app_state.active_engine() {
                voice_native::apply_audio_device(&engine, 1, &device_id)?;
            }
            let mut selection = state
                .selection
                .lock()
                .map_err(|_| "音频设备状态异常".to_string())?;
            selection.output = if device_id.is_empty() { None } else { Some(device_id) };
        }
        _ => return Err("kind 只能是 input 或 output".to_string()),
    }
    Ok(action_ok())
}

#[tauri::command]
pub fn voice_replay_record(
    device_id: String,
    duration_ms: Option<i32>,
) -> Result<VoiceReplayRecording, String> {
    let duration = duration_ms.unwrap_or(4000).clamp(500, 15000);
    let wav = voice_native::replay_record(&device_id, duration)?;
    Ok(VoiceReplayRecording {
        mime: "audio/wav".to_string(),
        base64: base64::engine::general_purpose::STANDARD.encode(wav),
        duration_ms: duration,
    })
}

#[tauri::command]
pub fn voice_mic_test_start(
    app: AppHandle,
    state: State<'_, VoiceExtrasState>,
    device_id: String,
) -> Result<serde_json::Value, String> {
    // Stop a previous meter thread before starting a new one.
    if let Ok(mut guard) = state.mic_test.lock() {
        if let Some(previous) = guard.take() {
            previous.stop.store(true, Ordering::SeqCst);
        }
    }
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut guard = state
            .mic_test
            .lock()
            .map_err(|_| "麦克风电平状态异常".to_string())?;
        *guard = Some(MicTestRuntime { stop: Arc::clone(&stop) });
    }
    let app_handle = app.clone();
    let loop_stop = Arc::clone(&stop);
    std::thread::spawn(move || {
        while !loop_stop.load(Ordering::SeqCst) {
            let level = voice_native::sample_level(&device_id, 80).clamp(0, 100);
            let _ = app_handle.emit("voice-mic-level", serde_json::json!({ "level": level }));
            if loop_stop.load(Ordering::SeqCst) {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    Ok(action_ok())
}

#[tauri::command]
pub fn voice_mic_test_stop(state: State<'_, VoiceExtrasState>) -> Result<serde_json::Value, String> {
    if let Ok(mut guard) = state.mic_test.lock() {
        if let Some(runtime) = guard.take() {
            runtime.stop.store(true, Ordering::SeqCst);
        }
    }
    Ok(action_ok())
}

// ---------------------------------------------------------------------------
// Commands: recording
// ---------------------------------------------------------------------------

fn recording_event(
    recording: bool,
    started_at: Option<i64>,
    path: Option<String>,
    by_uid: Option<u32>,
    by_label: Option<String>,
) -> VoiceRecordingEventPayload {
    VoiceRecordingEventPayload {
        recording,
        started_at,
        path,
        by_uid,
        by_label,
    }
}

fn broadcast_recording(engine: &AgoraEngine, stream_id: i32, payload: &VoiceRecordingEventPayload) {
    if stream_id <= 0 {
        return;
    }
    let message = serde_json::json!({
        "t": "lume-recording",
        "recording": payload.recording,
        "startedAt": payload.started_at,
        "path": payload.path,
        "byLabel": payload.by_label,
    });
    let _ = voice_native::send_stream_message(engine, stream_id, &message.to_string());
}

#[tauri::command]
pub fn voice_recording_start(
    app: AppHandle,
    state: State<'_, VoiceExtrasState>,
    app_state: State<'_, AppState>,
    by_label: Option<String>,
) -> Result<VoiceRecordingStartResult, String> {
    let mut guard = state
        .recording
        .lock()
        .map_err(|_| "录音状态异常".to_string())?;
    if guard.is_some() {
        return Err("正在录音中".to_string());
    }
    let engine = app_state
        .active_engine()
        .ok_or_else(|| "当前未加入语音，无法开始录音".to_string())?;
    let dir = state.recordings_dir();
    fs::create_dir_all(&dir).map_err(|e| format!("创建录音目录失败：{e}"))?;
    let stamp = now_ms();
    let part = dir.join(format!("lume-recording-{stamp}.part.aac"));
    let path = dir.join(format!("lume-recording-{stamp}.aac"));
    let path_text = path.to_string_lossy().to_string();
    let part_text = part.to_string_lossy().to_string();

    voice_native::start_audio_recording(&engine, &part_text)?;
    let stream_id = match voice_native::create_data_stream(&engine) {
        Ok(id) => id,
        Err(_) => 0,
    };

    let payload = recording_event(
        true,
        Some(stamp),
        Some(path_text.clone()),
        app_state.voice_uid(),
        by_label.clone(),
    );
    *guard = Some(RecordingRuntime {
        started_at: stamp,
        path: path.clone(),
        part: part.clone(),
        by_label,
        stream_id,
        engine: Arc::clone(&engine),
    });
    drop(guard);

    let _ = app.emit("voice-recording-event", &payload);
    broadcast_recording(&engine, stream_id, &payload);

    Ok(VoiceRecordingStartResult {
        recording: true,
        started_at: stamp,
        path: Some(path_text),
    })
}

fn stop_recording_impl(
    app: &AppHandle,
    state: &VoiceExtrasState,
) -> Result<Option<VoiceRecordingStopResult>, String> {
    let runtime = {
        let mut guard = state
            .recording
            .lock()
            .map_err(|_| "录音状态异常".to_string())?;
        guard.take()
    };
    let Some(runtime) = runtime else {
        return Ok(None);
    };

    let stop_result = voice_native::stop_audio_recording(&runtime.engine);
    // Agora writes synchronously on stop, but allow a few ms for the file handle
    // to flush before renaming.
    let mut waited = 0;
    while !runtime.part.exists() && waited < 20 {
        std::thread::sleep(Duration::from_millis(20));
        waited += 1;
    }
    let path_text = runtime.path.to_string_lossy().to_string();
    if runtime.part.exists() {
        // Agora may keep the recording file handle open for a short while after
        // stopAudioRecording() returns; retry the rename until Windows lets go.
        let mut last_error: Option<std::io::Error> = None;
        let mut renamed = false;
        for _ in 0..100 {
            match fs::rename(&runtime.part, &runtime.path) {
                Ok(()) => {
                    renamed = true;
                    break;
                }
                Err(error) => {
                    last_error = Some(error);
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        }
        if !renamed {
            return Err(format!(
                "保存录音文件失败：{}",
                last_error.map(|e| e.to_string()).unwrap_or_default()
            ));
        }
    } else if !runtime.path.exists() {
        return Err(format!("录音文件未生成：{stop_result:?}"));
    }

    let duration_ms = (now_ms() - runtime.started_at).max(0);
    if let Ok(mut last) = state.last_recording.lock() {
        *last = Some(path_text.clone());
    }
    let payload = recording_event(
        false,
        None,
        Some(path_text.clone()),
        Some(state.local_uid.load(Ordering::SeqCst)),
        runtime.by_label.clone(),
    );
    let _ = app.emit("voice-recording-event", &payload);
    broadcast_recording(&runtime.engine, runtime.stream_id, &payload);

    Ok(Some(VoiceRecordingStopResult {
        path: path_text,
        duration_ms,
    }))
}

fn auto_stop_recording(app: &AppHandle, state: &VoiceExtrasState) {
    let _ = stop_recording_impl(app, state);
}

#[tauri::command]
pub fn voice_recording_stop(
    app: AppHandle,
    state: State<'_, VoiceExtrasState>,
) -> Result<VoiceRecordingStopResult, String> {
    match stop_recording_impl(&app, &state)? {
        Some(result) => Ok(result),
        None => Err("当前没有正在进行的录音".to_string()),
    }
}

#[tauri::command]
pub fn voice_recording_status(state: State<'_, VoiceExtrasState>) -> Result<VoiceRecordingStatus, String> {
    let guard = state
        .recording
        .lock()
        .map_err(|_| "录音状态异常".to_string())?;
    if let Some(runtime) = guard.as_ref() {
        Ok(VoiceRecordingStatus {
            recording: true,
            started_at: Some(runtime.started_at),
            path: Some(runtime.path.to_string_lossy().to_string()),
        })
    } else {
        Ok(VoiceRecordingStatus {
            recording: false,
            started_at: None,
            path: None,
        })
    }
}

#[tauri::command]
pub fn voice_recording_reveal(
    state: State<'_, VoiceExtrasState>,
    path: Option<String>,
) -> Result<serde_json::Value, String> {
    let target = path
        .filter(|p| !p.trim().is_empty())
        .or_else(|| state.latest_recording())
        .ok_or_else(|| "没有可定位的录音文件".to_string())?;
    let target_path = std::path::Path::new(&target);
    if !target_path.exists() {
        return Err("录音文件不存在".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        let arg = format!("/select,\"{}\"", target_path.display());
        std::process::Command::new("explorer.exe")
            .arg(arg)
            .spawn()
            .map_err(|e| format!("打开录音位置失败：{e}"))?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        let parent = target_path.parent().unwrap_or(target_path);
        std::process::Command::new("xdg-open")
            .arg(parent)
            .spawn()
            .map_err(|e| format!("打开录音位置失败：{e}"))?;
    }
    Ok(action_ok())
}

// ---------------------------------------------------------------------------
// Commands: music mode
// ---------------------------------------------------------------------------

pub fn music_mode_enabled(app: &AppHandle) -> bool {
    app.try_state::<VoiceExtrasState>()
        .map(|state| state.music_mode.load(Ordering::SeqCst))
        .unwrap_or(false)
}

#[tauri::command]
pub fn voice_music_mode_set(
    app: AppHandle,
    state: State<'_, VoiceExtrasState>,
    enabled: bool,
) -> Result<serde_json::Value, String> {
    state.music_mode.store(enabled, Ordering::SeqCst);
    let _ = app.emit("voice-music-mode", serde_json::json!({ "enabled": enabled }));
    // Keep screen-share audio suppression in the same state when the command
    // is called directly (voice-ui also invokes screen_share_audio_suppress).
    crate::screen_share::apply_music_mode(&app, enabled);
    Ok(action_ok())
}

// ---------------------------------------------------------------------------
// Voice event hook (called by commands::dispatch_voice_event)
// ---------------------------------------------------------------------------

pub fn handle_voice_event(app: &AppHandle, event: &AgoraEvent) {
    let Some(state) = app.try_state::<VoiceExtrasState>() else {
        return;
    };
    match event.kind {
        AgoraEventKind::JoinSuccess | AgoraEventKind::RejoinSuccess => {
            state.local_uid.store(event.uid, Ordering::SeqCst);
            if event.kind == AgoraEventKind::RejoinSuccess {
                state.on_reconnected(app);
            }
        }
        AgoraEventKind::Left => {
            state.local_uid.store(0, Ordering::SeqCst);
            state.reconnecting.store(false, Ordering::SeqCst);
            state.reconnect_capture_suspended.store(false, Ordering::SeqCst);
            state.reconnect_generation.fetch_add(1, Ordering::SeqCst);
            auto_stop_recording(app, &state);
        }
        AgoraEventKind::ConnectionState => {
            state.on_connection_state(app, event.code);
        }
        AgoraEventKind::StreamMessage => {
            if let Some(message) = &event.message {
                state.on_stream_message(app, event.uid, message);
            }
        }
        AgoraEventKind::CallState => {
            if let Some(message) = &event.message {
                state.on_call_state(app, message);
            }
        }
        _ => {}
    }
}

impl VoiceExtrasState {
    fn on_call_state(&self, app: &AppHandle, message: &str) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(message) else {
            return;
        };
        let state = value
            .get("state")
            .and_then(|v| v.as_str())
            .unwrap_or("idle")
            .to_string();
        let active = value.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
        let incoming = value
            .get("incoming")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let muted = value.get("muted").and_then(|v| v.as_bool()).unwrap_or(true);
        // Android's call-state handler muted the microphone natively; mirror
        // that in the Rust session flag so UI/current state agree.
        app.state::<AppState>().mark_voice_muted(muted);
        let _ = app.emit(
            "voice-call-state",
            serde_json::json!({
                "state": state,
                "active": active,
                "incoming": incoming,
                "muted": muted,
            }),
        );
    }

    fn on_stream_message(&self, app: &AppHandle, uid: u32, message: &str) {
        if self.local_uid.load(Ordering::SeqCst) != 0
            && self.local_uid.load(Ordering::SeqCst) == uid
        {
            // Echo from our own send: the local command already emitted it.
            return;
        }
        let Ok(value) = serde_json::from_str::<serde_json::Value>(message) else {
            return;
        };
        if value.get("t").and_then(|v| v.as_str()) != Some("lume-recording") {
            return;
        }
        let recording = value.get("recording").and_then(|v| v.as_bool()).unwrap_or(false);
        let started_at = value.get("startedAt").and_then(|v| v.as_i64());
        let path = value.get("path").and_then(|v| v.as_str()).map(|s| s.to_string());
        let by_label = value.get("byLabel").and_then(|v| v.as_str()).map(|s| s.to_string());
        let payload = recording_event(recording, started_at, path, Some(uid), by_label);
        let _ = app.emit("voice-recording-event", &payload);
    }

    fn on_connection_state(&self, app: &AppHandle, code: i32) {
        if code == 4 {
            // RECONNECTING: pause mic capture for the reconnect window.
            self.reconnecting.store(true, Ordering::SeqCst);
            let generation = self.reconnect_generation.fetch_add(1, Ordering::SeqCst) + 1;
            if !self.reconnect_capture_suspended.swap(true, Ordering::SeqCst) {
                if let Some(engine) = app.state::<AppState>().active_engine() {
                    let _ = voice_native::set_listen_only(&engine, true, true);
                }
            }
            crate::screen_share::pause_for_reconnect(app);
            let app_owned = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(60));
                if let Some(state) = app_owned.try_state::<VoiceExtrasState>() {
                    if state.reconnecting.load(Ordering::SeqCst)
                        && state.reconnect_generation.load(Ordering::SeqCst) == generation
                    {
                        state.reconnecting.store(false, Ordering::SeqCst);
                        state.reconnect_capture_suspended.store(false, Ordering::SeqCst);
                        let payload = serde_json::json!({
                            "kind": "connectionState",
                            "code": 5,
                            "reason": 0,
                            "elapsedMs": 0,
                            "uid": 0,
                            "channel": null,
                            "userAccount": null,
                            "message": null,
                            "channelId": null,
                            "expiresAt": null,
                        });
                        let _ = app_owned.emit("voice-event", payload);
                        auto_stop_recording(&app_owned, &state);
                    }
                }
            });
        } else if code == 3 || code == 2 {
            if self.reconnecting.load(Ordering::SeqCst) && code == 3 {
                self.reconnecting.store(false, Ordering::SeqCst);
                self.reconnect_generation.fetch_add(1, Ordering::SeqCst);
                self.on_reconnected(app);
            }
        } else if code == 5 {
            self.reconnecting.store(false, Ordering::SeqCst);
            self.reconnect_generation.fetch_add(1, Ordering::SeqCst);
            self.reconnect_capture_suspended.store(false, Ordering::SeqCst);
            auto_stop_recording(app, self);
        }
    }

    fn on_reconnected(&self, app: &AppHandle) {
        if !self.reconnect_capture_suspended.swap(false, Ordering::SeqCst) {
            return;
        }
        let listen_only = self
            .selection
            .lock()
            .map(|s| s.listen_only)
            .unwrap_or(false);
        if let Some(engine) = app.state::<AppState>().active_engine() {
            let muted = app.state::<AppState>().voice_muted().unwrap_or(true);
            if listen_only {
                let _ = voice_native::set_listen_only(&engine, true, true);
            } else {
                let _ = voice_native::set_listen_only(&engine, false, muted);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Small pure helpers (unit-testable)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn voice_prefs_defaults_match_contract() {
        let prefs = VoicePrefs::default();
        assert!(prefs.input_device_id.is_none());
        assert!(!prefs.muted);
        assert_eq!(prefs.mode, "voice");
        assert_eq!(prefs.sensitivity, 50);
        assert!(prefs.replay_confirmed.is_empty());
    }

    #[test]
    fn prefs_patch_merges_and_clamps() {
        let mut prefs = VoicePrefs::default();
        merge_prefs_patch(
            &mut prefs,
            &serde_json::json!({
                "sensitivity": 250,
                "mode": "ptt",
                "inputDeviceId": "mic-1",
                "replayConfirmed": { "mic-1": { "name": "USB Mic", "at": 10 } }
            }),
        )
        .unwrap();
        assert_eq!(prefs.sensitivity, 100);
        assert_eq!(prefs.mode, "ptt");
        assert_eq!(prefs.input_device_id.as_deref(), Some("mic-1"));
        assert_eq!(prefs.replay_confirmed["mic-1"].name, "USB Mic");
    }

    #[test]
    fn prefs_normalize_rejects_unknown_mode() {
        let prefs = VoicePrefs { mode: "bogus".into(), sensitivity: -4, ..Default::default() }
            .normalized();
        assert_eq!(prefs.mode, "voice");
        assert_eq!(prefs.sensitivity, 0);
    }

    #[test]
    fn voice_native_device_enumeration_links() {
        if cfg!(target_os = "windows") {
            let inputs = voice_native::list_devices(0).expect("list input devices");
            let outputs = voice_native::list_devices(1).expect("list output devices");
            println!(
                "voice devices: inputs={} outputs={}",
                inputs.len(),
                outputs.len()
            );
            if let Some(device) = inputs.first() {
                let wav = voice_native::replay_record(&device.id, 300).expect("replay sample");
                assert_eq!(&wav[0..4], b"RIFF");
                assert_eq!(&wav[8..12], b"WAVE");
                println!("voice replay wav bytes={}", wav.len());
            }
        }
    }
}
