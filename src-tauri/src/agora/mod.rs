// Safe Rust wrapper around the Agora SDK.
//
// Rust owns room state and token renewal. The platform adapter only carries
// control calls and SDK status events; realtime audio never enters Rust.
//
// - Desktop (Windows): thin C ABI in native/include/lume_agora.h, implemented
//   by native/src/lume_agora.cpp with the Agora Windows SDK loaded at runtime.
// - Android: JNI bridge to Kotlin AgoraVoice, which wraps the Agora Java SDK.

use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgoraEventKind {
    JoinSuccess,
    RejoinSuccess,
    UserJoined,
    UserOffline,
    Left,
    Error,
    TokenExpiring,
    ConnectionState,
    LocalAudioState,
    RemoteAudioState,
    AudioVolume,
    UserInfo,
    AudioPublishState,
    /// Local screen/camera publish state of the video stream: `code` is the
    /// new `STREAM_PUBLISH_STATE`, `reason` the old state, `source_type` the
    /// Agora `VIDEO_SOURCE_TYPE`.
    VideoPublishState,
    /// Remote video state: `code` is `REMOTE_VIDEO_STATE`, `reason` the
    /// `REMOTE_VIDEO_STATE_REASON`.
    RemoteVideoState,
    /// First decoded remote video frame: `uid`, `width`, `height`.
    FirstRemoteVideoFrame,
    /// First captured local video frame (screen preview): `width`, `height`,
    /// `source_type`.
    FirstLocalVideoFrame,
    /// Local video state: `code` is `LOCAL_VIDEO_STREAM_STATE`, `reason` the
    /// `LOCAL_VIDEO_STREAM_REASON`, `source_type` the source type.
    LocalVideoState,
    /// Video dimensions changed: `uid` (0 = local), `width`, `height`,
    /// `code` = rotation, `source_type`.
    VideoSizeChanged,
    /// Remote user media state bitmask: `code` is Agora `REMOTE_USER_STATE`
    /// (mute audio/video, enable video/local video).
    RemoteUserState,
    /// Text message received over the Agora data stream. `uid` = sender,
    /// `code` = stream id, `reason` = byte length, `message` = UTF-8 payload.
    StreamMessage,
    /// Screen-share snapshot finished. `uid` = target uid, `code` = errCode,
    /// `reason` = width, `elapsed_ms` = height, `message` = saved file path.
    SnapshotTaken,
    /// Android phone call state (V9): `message` carries a JSON
    /// `{state, active, incoming, muted}` object. Android-only.
    CallState,
    Unknown(i32),
}

pub(crate) fn kind_from_code(code: i32) -> AgoraEventKind {
    match code {
        1 => AgoraEventKind::JoinSuccess,
        2 => AgoraEventKind::RejoinSuccess,
        3 => AgoraEventKind::UserJoined,
        4 => AgoraEventKind::UserOffline,
        5 => AgoraEventKind::Left,
        6 => AgoraEventKind::Error,
        7 => AgoraEventKind::TokenExpiring,
        8 => AgoraEventKind::ConnectionState,
        9 => AgoraEventKind::LocalAudioState,
        10 => AgoraEventKind::RemoteAudioState,
        11 => AgoraEventKind::AudioVolume,
        12 => AgoraEventKind::UserInfo,
        13 => AgoraEventKind::AudioPublishState,
        14 => AgoraEventKind::VideoPublishState,
        15 => AgoraEventKind::RemoteVideoState,
        16 => AgoraEventKind::FirstRemoteVideoFrame,
        17 => AgoraEventKind::FirstLocalVideoFrame,
        18 => AgoraEventKind::LocalVideoState,
        19 => AgoraEventKind::VideoSizeChanged,
        20 => AgoraEventKind::RemoteUserState,
        21 => AgoraEventKind::StreamMessage,
        22 if cfg!(target_os = "android") => AgoraEventKind::CallState,
        22 => AgoraEventKind::SnapshotTaken,
        other => AgoraEventKind::Unknown(other),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgoraEvent {
    pub kind: AgoraEventKind,
    /// Error code / connection state / audio state / volume depending on kind.
    pub code: i32,
    /// Enum reason, or total volume for `AudioVolume`.
    pub reason: i32,
    pub elapsed_ms: i32,
    pub uid: u32,
    pub channel: Option<String>,
    pub user_account: Option<String>,
    pub message: Option<String>,
    /// Agora `VIDEO_SOURCE_TYPE` for video events, `-1` for non-video events.
    pub source_type: i32,
    /// Frame / stream width for video events (0 otherwise).
    pub width: i32,
    /// Frame / stream height for video events (0 otherwise).
    pub height: i32,
}

impl AgoraEvent {
    /// True for events that describe screen/video media state rather than
    /// audio-only call state.
    pub fn is_video(&self) -> bool {
        matches!(
            self.kind,
            AgoraEventKind::VideoPublishState
                | AgoraEventKind::RemoteVideoState
                | AgoraEventKind::FirstRemoteVideoFrame
                | AgoraEventKind::FirstLocalVideoFrame
                | AgoraEventKind::LocalVideoState
                | AgoraEventKind::VideoSizeChanged
                | AgoraEventKind::RemoteUserState
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgoraError {
    RuntimeNotLoaded,
    Native { code: i32, message: String },
    InvalidArgument(String),
}

impl fmt::Display for AgoraError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::RuntimeNotLoaded => {
                write!(
                    f,
                    "Agora runtime is not loaded (run scripts/setup-agora-windows.ps1)"
                )
            }
            Self::Native { code, message } => write!(f, "Agora native error {code}: {message}"),
            Self::InvalidArgument(detail) => write!(f, "invalid Agora argument: {detail}"),
        }
    }
}

impl std::error::Error for AgoraError {}

#[cfg(not(target_os = "android"))]
mod native;
#[cfg(not(target_os = "android"))]
pub use native::{
    client_origin, enumerate_screen_sources, list_audio_apps, load_default_runtime, load_runtime,
    overlay_create, overlay_destroy, overlay_update, runtime_candidates, runtime_loaded,
    set_overlay_region, window_dpi, AgoraEngine, ScreenSourceRecord,
};

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
pub use android::AgoraEngine;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_known_and_unknown_event_codes() {
        assert_eq!(kind_from_code(1), AgoraEventKind::JoinSuccess);
        assert_eq!(kind_from_code(7), AgoraEventKind::TokenExpiring);
        assert_eq!(kind_from_code(13), AgoraEventKind::AudioPublishState);
        assert_eq!(kind_from_code(14), AgoraEventKind::VideoPublishState);
        assert_eq!(kind_from_code(16), AgoraEventKind::FirstRemoteVideoFrame);
        assert_eq!(kind_from_code(20), AgoraEventKind::RemoteUserState);
        #[cfg(target_os = "android")]
        assert_eq!(kind_from_code(22), AgoraEventKind::CallState);
        #[cfg(not(target_os = "android"))]
        assert_eq!(kind_from_code(22), AgoraEventKind::SnapshotTaken);
        assert_eq!(kind_from_code(99), AgoraEventKind::Unknown(99));
    }
}
