// Android 端不启用 Piik 原生采集/str0m 发送端：屏幕分享走前端 WebRTC/声网兜底，
// 这里仅保留与桌面端同名的命令与类型，保证 Tauri 命令注册在 Android 上可编译。

use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, State};

pub struct P2PShareManager;

impl P2PShareManager {
    pub fn new(_app: AppHandle) -> Self {
        Self
    }

    pub fn stop(&self) -> bool {
        false
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct P2PSourceInfo {
    pub id: String,
    pub name: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct P2PShareStart {
    pub share_id: String,
    pub source_name: String,
    pub fps: u32,
    pub bitrate: u32,
    pub codec: String,
    pub hardware: bool,
}

#[tauri::command]
pub fn p2p_sources() -> Result<Vec<P2PSourceInfo>, String> {
    Ok(Vec::new())
}

#[tauri::command]
pub async fn p2p_preview(_source_id: String) -> Result<Option<String>, String> {
    Ok(None)
}

#[tauri::command]
pub async fn p2p_share_start(
    _state: State<'_, Arc<P2PShareManager>>,
    _source_id: String,
    _fps: Option<u32>,
    _bitrate: Option<u32>,
    _stun_servers: Option<Vec<String>>,
) -> Result<P2PShareStart, String> {
    Err("P2P 屏幕分享当前仅支持 Windows 桌面端".into())
}

#[tauri::command]
pub fn p2p_share_stop(
    _state: State<'_, Arc<P2PShareManager>>,
    _share_id: Option<String>,
) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub fn p2p_share_pause(
    _state: State<'_, Arc<P2PShareManager>>,
    _share_id: Option<String>,
    _paused: bool,
) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
pub fn p2p_signal(
    _state: State<'_, Arc<P2PShareManager>>,
    _from: String,
    _data: Value,
) -> Result<(), String> {
    Ok(())
}
