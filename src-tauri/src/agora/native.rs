// Safe Rust wrapper around the Lume Agora C ABI (native/include/lume_agora.h).
//
// Desktop adapter backend: the C++ implementation loads the Agora Windows SDK
// at runtime and marshals SDK callbacks into a simple event queue.

use super::{kind_from_code, AgoraError, AgoraEvent};
use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_void};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::Mutex;

/// Mirror of `LumeAgoraEvent` in `native/include/lume_agora.h`.
#[repr(C)]
struct RawAgoraEvent {
    event_type: i32,
    code: i32,
    reason: i32,
    elapsed_ms: i32,
    uid: u32,
    channel: *const c_char,
    user_account: *const c_char,
    message: *const c_char,
    source_type: i32,
    width: i32,
    height: i32,
}

/// Mirror of `LumeAgoraScreenSource` in `native/include/lume_agora.h`.
#[repr(C)]
struct RawScreenSource {
    id: [c_char; 48],
    kind: i32,
    title: [c_char; 256],
    display_id: i32,
    width: i32,
    height: i32,
    primary: i32,
    /// For window sources: owning process id (0 for displays).
    reserved: i32,
    app_name: [c_char; 64],
}

/// One enumerated display or shareable window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScreenSourceRecord {
    pub id: String,
    /// `0` = display (`"screen"`), `1` = window (`"window"`).
    pub kind: i32,
    pub title: String,
    pub display_id: i32,
    pub width: i32,
    pub height: i32,
    pub primary: bool,
    /// Owning process id for window sources (0 for displays).
    pub process_id: i32,
    /// Owning process image name for window sources (empty for displays).
    pub app_name: String,
}

/// Mirror of `LumeShareAudioApp` in `native/include/lume_share_ext.h`.
#[repr(C)]
struct RawShareAudioApp {
    process_id: i32,
    name: [c_char; 128],
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareAudioAppRecord {
    pub process_id: i32,
    pub app_name: String,
}

/// Mirror of `LumeShareStats` in `native/include/lume_share_ext.h`.
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct ShareStats {
    pub tx_video_kbps: i32,
    pub rx_video_kbps: i32,
    pub rtt_ms: i32,
    pub tx_loss_rate: i32,
    pub rx_loss_rate: i32,
    pub local_fps: i32,
    pub local_bitrate_kbps: i32,
    pub remote_fps: i32,
    pub remote_bitrate_kbps: i32,
    pub remote_width: i32,
    pub remote_height: i32,
}

type RawEventCallback = unsafe extern "C" fn(*mut c_void, *const RawAgoraEvent);

unsafe extern "C" {
    fn lume_agora_load_runtime(runtime_dir_utf8: *const c_char) -> i32;
    fn lume_agora_runtime_loaded() -> i32;
    fn lume_agora_last_error() -> *const c_char;
    fn lume_agora_create(
        app_id: *const c_char,
        callback: Option<RawEventCallback>,
        user_data: *mut c_void,
    ) -> *mut c_void;
    fn lume_agora_join(
        handle: *mut c_void,
        token: *const c_char,
        channel_name: *const c_char,
        user_account: *const c_char,
    ) -> i32;
    fn lume_agora_renew_token(handle: *mut c_void, token: *const c_char) -> i32;
    fn lume_agora_leave(handle: *mut c_void) -> i32;
    fn lume_agora_set_muted(handle: *mut c_void, muted: i32) -> i32;
    fn lume_agora_set_speaker_enabled(handle: *mut c_void, enabled: i32) -> i32;
    fn lume_agora_adjust_recording_signal_volume(handle: *mut c_void, volume: i32) -> i32;
    fn lume_agora_adjust_playback_signal_volume(handle: *mut c_void, volume: i32) -> i32;
    fn lume_agora_adjust_user_playback_signal_volume(
        handle: *mut c_void,
        uid: u32,
        volume: i32,
    ) -> i32;
fn lume_agora_set_noise_suppression(handle: *mut c_void, enabled: i32, mode: i32) -> i32;
    fn lume_agora_music_start(handle: *mut c_void) -> i32;
    fn lume_agora_music_push(handle: *mut c_void, samples: *const i16, frames: i32) -> i32;
    fn lume_agora_music_stop(handle: *mut c_void) -> i32;
    fn lume_agora_enumerate_screen_sources(
        out: *mut RawScreenSource,
        capacity: i32,
        out_count: *mut i32,
    ) -> i32;
    fn lume_agora_enable_video(handle: *mut c_void) -> i32;
    fn lume_agora_start_screen_capture(
        handle: *mut c_void,
        kind: i32,
        display_id: i32,
        window_handle: u64,
        fps: i32,
        max_width: i32,
        max_height: i32,
        capture_cursor: i32,
    ) -> i32;
    fn lume_agora_stop_screen_capture(handle: *mut c_void) -> i32;
    fn lume_agora_start_preview(handle: *mut c_void) -> i32;
    fn lume_agora_stop_preview(handle: *mut c_void) -> i32;
    fn lume_agora_set_screen_publish(handle: *mut c_void, publish: i32) -> i32;
    fn lume_agora_setup_local_video(handle: *mut c_void, hwnd: u64) -> i32;
    fn lume_agora_setup_remote_video(
        handle: *mut c_void,
        uid: u32,
        hwnd: u64,
        stream_type: i32,
    ) -> i32;
    fn lume_agora_overlay_create(
        parent_hwnd: u64,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
    ) -> u64;
    fn lume_agora_overlay_update(
        hwnd: u64,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        visible: i32,
    ) -> i32;
    fn lume_agora_overlay_destroy(hwnd: u64) -> i32;
    fn lume_agora_client_origin(hwnd: u64, x: *mut i32, y: *mut i32) -> i32;
    fn lume_agora_window_dpi(hwnd: u64) -> u32;
    fn lume_agora_leave_and_destroy(handle: *mut c_void) -> i32;
    // Screen-share extras (native/include/lume_share_ext.h).
    fn lume_share_ext_set_audio(handle: *mut c_void, mode: i32, app_process_id: i32) -> i32;
    fn lume_share_ext_set_audio_suppressed(handle: *mut c_void, suppressed: i32) -> i32;
    fn lume_share_ext_audio_active(handle: *mut c_void) -> i32;
    fn lume_share_ext_enable_dual_stream(handle: *mut c_void, enable: i32) -> i32;
    fn lume_share_ext_set_remote_stream_type(handle: *mut c_void, uid: u32, stream_type: i32) -> i32;
    fn lume_share_ext_take_snapshot(handle: *mut c_void, uid: u32, file_path: *const c_char) -> i32;
    fn lume_share_ext_send_message(handle: *mut c_void, text: *const c_char, length: i32) -> i32;
    fn lume_share_ext_set_overlay_region(
        hwnd: u64,
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
        corner_radius: i32,
        holes: *const i32,
        hole_count: i32,
    ) -> i32;
    fn lume_share_ext_protect_self_windows() -> i32;
    fn lume_share_ext_collect_self_windows(out: *mut u64, cap: i32) -> i32;
    fn lume_share_ext_list_audio_apps(
        out: *mut RawShareAudioApp,
        cap: i32,
        out_count: *mut i32,
    ) -> i32;
    fn lume_share_ext_get_stats(handle: *mut c_void, out: *mut ShareStats) -> i32;
}

impl AgoraEvent {
    fn from_raw(raw: &RawAgoraEvent) -> Self {
        Self {
            kind: kind_from_code(raw.event_type),
            code: raw.code,
            reason: raw.reason,
            elapsed_ms: raw.elapsed_ms,
            uid: raw.uid,
            channel: copy_cstr(raw.channel),
            user_account: copy_cstr(raw.user_account),
            message: copy_cstr(raw.message),
            source_type: raw.source_type,
            width: raw.width,
            height: raw.height,
        }
    }
}

fn fixed_cstr(bytes: &[c_char]) -> String {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    // SAFETY: c_char is i8 on desktop targets; the slice is valid and local.
    let raw = unsafe { std::slice::from_raw_parts(bytes.as_ptr() as *const u8, end) };
    String::from_utf8_lossy(raw).into_owned()
}

fn copy_cstr(ptr: *const c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: the adapter promises a NUL-terminated string valid for the
    // callback; we copy it immediately before returning to C.
    let text = unsafe { CStr::from_ptr(ptr) };
    Some(text.to_string_lossy().into_owned())
}

struct CallbackSink {
    sender: Mutex<Sender<AgoraEvent>>,
}

unsafe extern "C" fn on_raw_event(user_data: *mut c_void, event: *const RawAgoraEvent) {
    if user_data.is_null() || event.is_null() {
        return;
    }
    // SAFETY: user_data points to the CallbackSink owned by AgoraEngine for the
    // entire lifetime of the native handle.
    let sink = unsafe { &*(user_data as *const CallbackSink) };
    let parsed = AgoraEvent::from_raw(unsafe { &*event });
    if let Ok(sender) = sink.sender.lock() {
        let _ = sender.send(parsed);
    }
}

fn last_error() -> String {
    // SAFETY: adapter returns a thread-local NUL-terminated string.
    let ptr = unsafe { lume_agora_last_error() };
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr) }.to_string_lossy().into_owned()
}

fn native_error(code: i32) -> AgoraError {
    AgoraError::Native {
        code,
        message: last_error(),
    }
}

fn cstring(value: &str, field: &str) -> Result<CString, AgoraError> {
    if value.is_empty() {
        return Err(AgoraError::InvalidArgument(format!("{field} is empty")));
    }
    CString::new(value).map_err(|_| AgoraError::InvalidArgument(format!("{field} contains NUL")))
}

pub fn runtime_loaded() -> bool {
    // SAFETY: pure read of the adapter's loaded state.
    unsafe { lume_agora_runtime_loaded() != 0 }
}

pub fn load_runtime(runtime_dir: &Path) -> Result<(), AgoraError> {
    let dir = runtime_dir.to_string_lossy();
    let dir = CString::new(dir.as_ref())
        .map_err(|_| AgoraError::InvalidArgument("runtime dir contains NUL".into()))?;
    // SAFETY: valid NUL-terminated UTF-8 path; adapter copies/loads it.
    let ret = unsafe { lume_agora_load_runtime(dir.as_ptr()) };
    if ret == 0 {
        Ok(())
    } else {
        Err(native_error(ret))
    }
}

/// Candidate directories containing `agora_rtc_sdk.dll`.
pub fn runtime_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(dir) = std::env::var("LUME_AGORA_RUNTIME_DIR") {
        if !dir.trim().is_empty() {
            candidates.push(PathBuf::from(dir));
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("agora").join("windows-x64"));
            candidates.push(
                exe_dir
                    .join("resources")
                    .join("agora")
                    .join("windows-x64"),
            );
            candidates.push(
                exe_dir
                    .join("..")
                    .join("resources")
                    .join("agora")
                    .join("windows-x64"),
            );
        }
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest.join("resources").join("agora").join("windows-x64"));
    candidates.push(
        manifest
            .join("vendor")
            .join("agora")
            .join("win-x64")
            .join("sdk")
            .join("x86_64"),
    );
    candidates
}

/// Resolve the runtime directory and load the SDK DLLs once.
pub fn load_default_runtime() -> Result<PathBuf, AgoraError> {
    for candidate in runtime_candidates() {
        if candidate.join("agora_rtc_sdk.dll").is_file() {
            load_runtime(&candidate)?;
            return Ok(candidate);
        }
    }
    Err(AgoraError::RuntimeNotLoaded)
}

/// Enumerate displays and shareable top-level windows (Windows only).
pub fn enumerate_screen_sources() -> Result<Vec<ScreenSourceRecord>, AgoraError> {
    let mut count: i32 = 0;
    // SAFETY: null output with capacity 0 only asks for the required count.
    let ret = unsafe { lume_agora_enumerate_screen_sources(std::ptr::null_mut(), 0, &mut count) };
    if ret != 0 {
        return Err(native_error(ret));
    }
    if count <= 0 {
        return Ok(Vec::new());
    }
    // SAFETY: RawScreenSource is a plain C struct of integers and byte arrays,
    // so an all-zero value is valid; the adapter overwrites every entry it uses.
    let mut raw: Vec<RawScreenSource> = (0..count)
        .map(|_| unsafe { std::mem::zeroed() })
        .collect();
    let mut written: i32 = 0;
    // SAFETY: `raw` owns `count` writable, correctly-sized entries.
    let ret = unsafe {
        lume_agora_enumerate_screen_sources(raw.as_mut_ptr(), count, &mut written)
    };
    if ret != 0 {
        return Err(native_error(ret));
    }
    let written = written.clamp(0, count) as usize;
    raw.truncate(written);
    Ok(raw
        .iter()
        .map(|item| ScreenSourceRecord {
            id: fixed_cstr(&item.id),
            kind: item.kind,
            title: fixed_cstr(&item.title),
            display_id: item.display_id,
            width: item.width,
            height: item.height,
            primary: item.primary != 0,
            process_id: item.reserved,
            app_name: fixed_cstr(&item.app_name),
        })
        .collect())
}

/// Create a hidden native video overlay owned by `parent_hwnd` (an owned
/// top-level popup that stays above the WebView2 surface). `x`/`y`/`width`/
/// `height` are physical screen pixels; see [`client_origin`].
pub fn overlay_create(
    parent_hwnd: u64,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
) -> Result<u64, AgoraError> {
    // SAFETY: plain Win32 call; parent handle comes from the Tauri window.
    let hwnd = unsafe { lume_agora_overlay_create(parent_hwnd, x, y, width, height) };
    if hwnd == 0 {
        Err(native_error(-1))
    } else {
        Ok(hwnd)
    }
}

/// Move/resize/show/hide an overlay window; coordinates are physical screen
/// pixels (client origin + client-relative physical pixels).
pub fn overlay_update(
    hwnd: u64,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    visible: bool,
) -> Result<(), AgoraError> {
    // SAFETY: hwnd was returned by overlay_create and is checked again in C++.
    let ret = unsafe {
        lume_agora_overlay_update(hwnd, x, y, width, height, i32::from(visible))
    };
    if ret == 0 {
        Ok(())
    } else {
        Err(native_error(ret))
    }
}

/// Destroy an overlay window created by `overlay_create`.
pub fn overlay_destroy(hwnd: u64) {
    if hwnd == 0 {
        return;
    }
    // SAFETY: hwnd was created by this module; C++ checks IsWindow first.
    unsafe {
        lume_agora_overlay_destroy(hwnd);
    }
}

/// Monitor DPI for the window (96 = 100%).
pub fn window_dpi(hwnd: u64) -> u32 {
    // SAFETY: pure read; C++ falls back to the system DPI if invalid.
    unsafe { lume_agora_window_dpi(hwnd) }
}

/// Screen coordinates of `hwnd`'s client-area origin (physical pixels).
/// Falls back to the screen origin when the window handle is unavailable.
pub fn client_origin(hwnd: u64) -> (i32, i32) {
    let mut x = 0i32;
    let mut y = 0i32;
    // SAFETY: plain Win32 query; C++ refuses invalid handles.
    let ret = unsafe { lume_agora_client_origin(hwnd, &mut x, &mut y) };
    if ret == 0 {
        (x, y)
    } else {
        (0, 0)
    }
}

/// Clip an overlay HWND to a window-local rectangle (right<=left clears).
/// `holes` holds flat window-local rects (4 ints each: left, top, right,
/// bottom) cut out of the region so HTML controls stay visible above video.
pub fn set_overlay_region(
    hwnd: u64,
    left: i32,
    top: i32,
    right: i32,
    bottom: i32,
    corner_radius: i32,
    holes: &[i32],
) -> i32 {
    let count = (holes.len() / 4).min(i32::MAX as usize) as i32;
    let pointer = if count > 0 {
        holes.as_ptr()
    } else {
        std::ptr::null()
    };
    // SAFETY: plain Win32 call; invalid handles are refused in C++; `holes`
    // holds `4 * count` readable ints for the duration of the call.
    unsafe {
        lume_share_ext_set_overlay_region(
            hwnd,
            left,
            top,
            right,
            bottom,
            corner_radius,
            pointer,
            count,
        )
    }
}

/// Enumerate applications holding an audio session on the default render device.
pub fn list_audio_apps() -> Vec<ShareAudioAppRecord> {
    let mut count: i32 = 0;
    // SAFETY: null output with capacity 0 asks for the count only.
    unsafe { lume_share_ext_list_audio_apps(std::ptr::null_mut(), 0, &mut count) };
    if count <= 0 {
        return Vec::new();
    }
    let mut raw: Vec<RawShareAudioApp> = (0..count)
        .map(|_| unsafe { std::mem::zeroed() })
        .collect();
    let mut written: i32 = 0;
    // SAFETY: `raw` has `count` writable, correctly-sized entries.
    unsafe { lume_share_ext_list_audio_apps(raw.as_mut_ptr(), count, &mut written) };
    let written = written.clamp(0, count) as usize;
    raw.truncate(written);
    raw.iter()
        .map(|item| ShareAudioAppRecord {
            process_id: item.process_id,
            app_name: fixed_cstr(&item.name),
        })
        .collect()
}

/// Ask DWM to exclude this process's own windows from screen capture.
pub fn share_protect_self_windows() -> i32 {
    // SAFETY: no pointer arguments; failure is reported as a count/error code.
    unsafe { lume_share_ext_protect_self_windows() }
}

/// HWNDs of this process's top-level windows (for excludeWindowList).
pub fn share_collect_self_windows() -> Vec<u64> {
    let mut out = [0u64; 64];
    // SAFETY: fixed-size writable buffer, capacity passed explicitly.
    let count = unsafe { lume_share_ext_collect_self_windows(out.as_mut_ptr(), 64) };
    out[..count.clamp(0, 64) as usize].to_vec()
}

/// A live audio-only Agora engine. Owns the native handle and callback sink.
pub struct AgoraEngine {
    handle: *mut c_void,
    // Declaration order matters: handle is destroyed in Drop before the sink
    // is freed, so callbacks can never observe a dangling Sender.
    _sink: Box<CallbackSink>,
    events_rx: Receiver<AgoraEvent>,
}

// The handle is only touched through &self control calls or &mut drop, and the
// event channel is thread-safe. AppState serializes calls behind a Mutex.
unsafe impl Send for AgoraEngine {}
// The Agora RTC engine is thread-safe; event callbacks are queued into the
// channel below. Shared handles let screen-share commands call the SDK without
// holding the voice-session lock.
unsafe impl Sync for AgoraEngine {}

impl AgoraEngine {
    pub fn create(app_id: &str) -> Result<Self, AgoraError> {
        if !runtime_loaded() {
            load_default_runtime()?;
        }
        let app_id = cstring(app_id, "app_id")?;
        let (tx, rx) = mpsc::channel();
        let mut sink = Box::new(CallbackSink {
            sender: Mutex::new(tx),
        });
        let user_data = (&mut *sink as *mut CallbackSink).cast::<c_void>();
        // SAFETY: app_id is NUL-terminated; sink outlives the handle in this
        // struct; callback signature matches the C header.
        let handle = unsafe { lume_agora_create(app_id.as_ptr(), Some(on_raw_event), user_data) };
        if handle.is_null() {
            return Err(AgoraError::Native {
                code: -1,
                message: last_error(),
            });
        }
        Ok(Self {
            handle,
            _sink: sink,
            events_rx: rx,
        })
    }

    pub fn join(&self, token: &str, channel: &str, account: &str) -> Result<(), AgoraError> {
        let token = cstring(token, "token")?;
        let channel = cstring(channel, "channel")?;
        let account = cstring(account, "account")?;
        // SAFETY: handle is valid while &self is alive; all strings live for
        // the duration of the call and the SDK copies them.
        let ret = unsafe {
            lume_agora_join(self.handle, token.as_ptr(), channel.as_ptr(), account.as_ptr())
        };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn renew_token(&self, token: &str) -> Result<(), AgoraError> {
        let token = cstring(token, "token")?;
        // SAFETY: as in join.
        let ret = unsafe { lume_agora_renew_token(self.handle, token.as_ptr()) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn leave(&self) -> Result<(), AgoraError> {
        // SAFETY: as in join.
        let ret = unsafe { lume_agora_leave(self.handle) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn set_muted(&self, muted: bool) -> Result<(), AgoraError> {
        // SAFETY: as in join.
        let ret = unsafe { lume_agora_set_muted(self.handle, i32::from(muted)) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn set_speaker_enabled(&self, enabled: bool) -> Result<(), AgoraError> {
        // SAFETY: as in join.
        let ret = unsafe { lume_agora_set_speaker_enabled(self.handle, i32::from(enabled)) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn set_recording_volume(&self, volume: i32) -> Result<(), AgoraError> {
        // SAFETY: as in join.
        let ret = unsafe { lume_agora_adjust_recording_signal_volume(self.handle, volume) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn set_playback_volume(&self, volume: i32) -> Result<(), AgoraError> {
        // SAFETY: as in join.
        let ret = unsafe { lume_agora_adjust_playback_signal_volume(self.handle, volume) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn set_user_playback_volume(&self, uid: u32, volume: i32) -> Result<(), AgoraError> {
        // SAFETY: as in join.
        let ret =
            unsafe { lume_agora_adjust_user_playback_signal_volume(self.handle, uid, volume) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Agora AI noise suppression for the local microphone.
    ///
    /// `mode`: 0 = balanced, 1 = aggressive, 2 = aggressive + low latency.
    pub fn set_noise_suppression(&self, enabled: bool, mode: u8) -> Result<(), AgoraError> {
        // SAFETY: as in join.
        let ret = unsafe {
            lume_agora_set_noise_suppression(self.handle, i32::from(enabled), i32::from(mode))
        };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Create and publish the Agora custom audio track used for music sharing.
    pub fn music_start(&self) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_music_start(self.handle) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Push interleaved stereo 48 kHz PCM16 frames to the custom audio track.
    pub fn music_push(&self, samples: &[i16], frames: i32) -> Result<(), AgoraError> {
        if samples.len() < frames as usize * 2 {
            return Err(AgoraError::InvalidArgument(
                "music PCM buffer is too short".to_owned(),
            ));
        }
        // SAFETY: handle is valid while &self is alive; samples lives for the call.
        let ret = unsafe { lume_agora_music_push(self.handle, samples.as_ptr(), frames) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Unpublish and destroy the music custom audio track.
    pub fn music_stop(&self) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_music_stop(self.handle) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Desktop builds have no Android foreground service or notification
    /// surface; the voice session's display metadata is Android-only.
    pub fn update_foreground(
        &self,
        _group: &str,
        _channel: &str,
        _muted: bool,
    ) -> Result<(), AgoraError> {
        Ok(())
    }

    /// Enable the video module (needed before screen capture / preview).
    pub fn enable_video(&self) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_enable_video(self.handle) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Start screen capture from a display (`kind == 0`) or a window
    /// (`kind == 1`, `window_handle` = HWND).
    #[allow(clippy::too_many_arguments)]
    pub fn start_screen_capture(
        &self,
        kind: i32,
        display_id: i32,
        window_handle: u64,
        fps: i32,
        max_width: i32,
        max_height: i32,
        capture_cursor: bool,
    ) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe {
            lume_agora_start_screen_capture(
                self.handle,
                kind,
                display_id,
                window_handle,
                fps,
                max_width,
                max_height,
                i32::from(capture_cursor),
            )
        };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Stop screen capture and local preview, and clear the local canvas.
    pub fn stop_screen_capture(&self) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_stop_screen_capture(self.handle) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Start local preview of the captured screen track.
    pub fn start_preview(&self) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_start_preview(self.handle) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Stop local preview.
    pub fn stop_preview(&self) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_stop_preview(self.handle) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Publish or unpublish the screen track while keeping the microphone
    /// track published and remote video subscribed.
    pub fn set_screen_publish(&self, publish: bool) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_set_screen_publish(self.handle, i32::from(publish)) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Bind the local screen preview to a native HWND (0 clears the canvas).
    pub fn setup_local_video(&self, hwnd: u64) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_agora_setup_local_video(self.handle, hwnd) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    /// Bind a remote user's video (screen stream) to a native HWND (0 clears).
    pub fn setup_remote_video(
        &self,
        uid: u32,
        hwnd: u64,
        stream_type: i32,
    ) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe {
            lume_agora_setup_remote_video(self.handle, uid, hwnd, stream_type)
        };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    // ---- Screen-share extras (share-extras) ----

    pub fn share_set_audio(&self, mode: i32, app_process_id: i32) -> Result<(), AgoraError> {
        // SAFETY: handle is valid while &self is alive.
        let ret = unsafe { lume_share_ext_set_audio(self.handle, mode, app_process_id) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn share_set_audio_suppressed(&self, suppressed: bool) -> Result<(), AgoraError> {
        let ret =
            unsafe { lume_share_ext_set_audio_suppressed(self.handle, i32::from(suppressed)) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn share_audio_active(&self) -> bool {
        unsafe { lume_share_ext_audio_active(self.handle) != 0 }
    }

    pub fn share_enable_dual_stream(&self, enable: bool) -> Result<(), AgoraError> {
        let ret = unsafe { lume_share_ext_enable_dual_stream(self.handle, i32::from(enable)) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn share_set_remote_stream_type(&self, uid: u32, stream_type: i32) -> Result<(), AgoraError> {
        let ret = unsafe { lume_share_ext_set_remote_stream_type(self.handle, uid, stream_type) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn share_take_snapshot(&self, uid: u32, file_path: &str) -> Result<(), AgoraError> {
        let path = cstring(file_path, "file_path")?;
        let ret = unsafe { lume_share_ext_take_snapshot(self.handle, uid, path.as_ptr()) };
        if ret == 0 {
            Ok(())
        } else {
            Err(native_error(ret))
        }
    }

    pub fn share_send_message(&self, text: &str) -> Result<i32, AgoraError> {
        let bytes = text.as_bytes();
        if bytes.is_empty() {
            return Ok(0);
        }
        let ret = unsafe {
            lume_share_ext_send_message(
                self.handle,
                bytes.as_ptr() as *const c_char,
                bytes.len() as i32,
            )
        };
        if ret < 0 {
            Err(native_error(ret))
        } else {
            Ok(ret)
        }
    }

    pub fn share_get_stats(&self) -> ShareStats {
        let mut stats = ShareStats::default();
        // SAFETY: plain out-parameter, always writable for the call duration.
        unsafe { lume_share_ext_get_stats(self.handle, &mut stats) };
        stats
    }

    /// Raw `LumeAgora*` handle for the voice-extra C ABI (voice_extras.rs).
    pub(crate) fn raw_handle(&self) -> *mut c_void {
        self.handle
    }

    pub fn try_recv(&self) -> Result<AgoraEvent, TryRecvError> {
        self.events_rx.try_recv()
    }

    pub fn recv_timeout(&self, timeout: std::time::Duration) -> Result<AgoraEvent, mpsc::RecvTimeoutError> {
        self.events_rx.recv_timeout(timeout)
    }
}

impl Drop for AgoraEngine {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            // SAFETY: handle is owned exclusively by this value.
            unsafe {
                lume_agora_leave_and_destroy(self.handle);
            }
            self.handle = std::ptr::null_mut();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agora::AgoraEventKind;

    #[test]
    fn parses_native_event_fields() {
        let channel = CString::new("ch-1").unwrap();
        let account = CString::new("user-1").unwrap();
        let raw = RawAgoraEvent {
            event_type: 1,
            code: 0,
            reason: 0,
            elapsed_ms: 42,
            uid: 7,
            channel: channel.as_ptr(),
            user_account: account.as_ptr(),
            message: std::ptr::null(),
            source_type: -1,
            width: 0,
            height: 0,
        };
        let event = AgoraEvent::from_raw(&raw);
        assert_eq!(event.kind, AgoraEventKind::JoinSuccess);
        assert_eq!(event.elapsed_ms, 42);
        assert_eq!(event.uid, 7);
        assert_eq!(event.channel.as_deref(), Some("ch-1"));
        assert_eq!(event.user_account.as_deref(), Some("user-1"));
        assert_eq!(event.message, None);
    }

    #[test]
    fn unknown_event_type_is_preserved() {
        let raw = RawAgoraEvent {
            event_type: 99,
            code: 0,
            reason: 0,
            elapsed_ms: 0,
            uid: 0,
            channel: std::ptr::null(),
            user_account: std::ptr::null(),
            message: std::ptr::null(),
            source_type: -1,
            width: 0,
            height: 0,
        };
        assert_eq!(AgoraEvent::from_raw(&raw).kind, AgoraEventKind::Unknown(99));
    }

    #[test]
    fn parses_video_event_fields() {
        let raw = RawAgoraEvent {
            event_type: 16,
            code: 0,
            reason: 0,
            elapsed_ms: 120,
            uid: 42,
            channel: std::ptr::null(),
            user_account: std::ptr::null(),
            message: std::ptr::null(),
            source_type: 9,
            width: 1280,
            height: 720,
        };
        let event = AgoraEvent::from_raw(&raw);
        assert_eq!(event.kind, AgoraEventKind::FirstRemoteVideoFrame);
        assert!(event.is_video());
        assert_eq!(event.uid, 42);
        assert_eq!(event.source_type, 9);
        assert_eq!((event.width, event.height), (1280, 720));
    }
}
