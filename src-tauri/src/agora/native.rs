// Safe Rust wrapper around the Lume Agora C ABI (native/include/lume_agora.h).
//
// Desktop adapter backend: the C++ implementation loads the Agora Windows SDK
// at runtime and marshals SDK callbacks into a simple event queue.

use super::{AgoraError, AgoraEvent, kind_from_code};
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
    fn lume_agora_leave_and_destroy(handle: *mut c_void) -> i32;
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
        }
    }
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
        };
        assert_eq!(AgoraEvent::from_raw(&raw).kind, AgoraEventKind::Unknown(99));
    }
}
