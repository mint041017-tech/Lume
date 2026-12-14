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
    load_default_runtime, load_runtime, runtime_candidates, runtime_loaded, AgoraEngine,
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
        assert_eq!(kind_from_code(99), AgoraEventKind::Unknown(99));
    }
}
