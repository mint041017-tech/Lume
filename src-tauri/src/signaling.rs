// 房间 WebSocket 信令客户端。
//
// Rust 维持与 Cloudflare Durable Object 的连接，把房间事件（成员、屏幕分享状态、
// WebRTC offer/answer/ICE）转发给 Vue；Vue 通过 `room_ws_send` 发送信令。
// 媒体数据本身不经过这里：语音和屏幕分享兜底走声网，P2P 屏幕分享走浏览器 WebRTC。

use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tokio_tungstenite::tungstenite::Message;

use crate::api::{encode_component, ApiError};

pub struct SignalHandle {
    sender: tokio::sync::mpsc::UnboundedSender<String>,
    task: tauri::async_runtime::JoinHandle<()>,
}

impl SignalHandle {
    pub fn send_text(&self, text: String) -> Result<(), ApiError> {
        self.sender
            .send(text)
            .map_err(|_| ApiError::new("signaling_closed", "房间连接已断开，请重新加入房间"))
    }

    pub fn close(&self) {
        self.task.abort();
    }
}

fn ws_url(base_url: &str, code: &str, user_id: &str, name: &str, role: &str) -> String {
    let scheme_end = base_url.find("://").map(|i| i + 3).unwrap_or(0);
    let (scheme, rest) = base_url.split_at(scheme_end);
    let ws_scheme = if scheme.eq_ignore_ascii_case("https://") {
        "wss://"
    } else {
        "ws://"
    };
    format!(
        "{ws_scheme}{rest}/api/rooms/{}/ws?userId={}&name={}&role={}",
        encode_component(code),
        encode_component(user_id),
        encode_component(name),
        encode_component(role)
    )
}

/// 连接房间 WebSocket；断线后自动重连，直到 `SignalHandle::close` 被调用。
pub fn connect(
    app: AppHandle,
    base_url: String,
    code: String,
    user_id: String,
    name: String,
    role: String,
) -> SignalHandle {
    let (sender, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let url = ws_url(&base_url, &code, &user_id, &name, &role);
    let task = tauri::async_runtime::spawn(async move {
        let mut attempt: u32 = 0;
        loop {
            let emit_status = |status: &str, detail: Option<String>| {
                let _ = app.emit(
                    "ws-status",
                    serde_json::json!({ "status": status, "detail": detail }),
                );
            };
            let _ = app.emit("ws-status", serde_json::json!({ "status": "connecting" }));
            let connect_result = tokio::time::timeout(
                Duration::from_secs(12),
                tokio_tungstenite::connect_async(url.as_str()),
            )
            .await;
            match connect_result {
                Ok(Ok((stream, _response))) => {
                    attempt = 0;
                    emit_status("open", None);
                    let (mut write, mut read) = stream.split();
                    let mut ping = tokio::time::interval(Duration::from_secs(20));
                    ping.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
                    ping.tick().await;
                    let mut last_seen = Instant::now();
                    loop {
                        tokio::select! {
                            incoming = read.next() => {
                                match incoming {
                                    Some(Ok(Message::Text(text))) => {
                                        last_seen = Instant::now();
                                        if let Ok(value) = serde_json::from_str::<Value>(&text) {
                                            let _ = app.emit("room-event", value);
                                        }
                                    }
                                    Some(Ok(Message::Binary(bytes))) => {
                                        last_seen = Instant::now();
                                        if let Ok(value) = serde_json::from_slice::<Value>(&bytes) {
                                            let _ = app.emit("room-event", value);
                                        }
                                    }
                                    Some(Ok(Message::Ping(payload))) => {
                                        let _ = write.send(Message::Pong(payload)).await;
                                    }
                                    Some(Ok(Message::Pong(_))) => {
                                        last_seen = Instant::now();
                                    }
                                    Some(Ok(Message::Close(frame))) => {
                                        emit_status("closed", frame.map(|f| f.reason.to_string()));
                                        break;
                                    }
                                    Some(Ok(_)) => {}
                                    Some(Err(error)) => {
                                        emit_status("closed", Some(error.to_string()));
                                        break;
                                    }
                                    None => {
                                        emit_status("closed", None);
                                        break;
                                    }
                                }
                            }
                            outgoing = rx.recv() => {
                                match outgoing {
                                    Some(text) => {
                                        if write.send(Message::Text(text.into())).await.is_err() {
                                            break;
                                        }
                                    }
                                    None => return,
                                }
                            }
                            _ = ping.tick() => {
                                // 服务器每 20 秒回一次 pong；连续两个周期没有收到任何
                                // 消息说明连接已经“假在线”，主动断开并重连。
                                if last_seen.elapsed() > Duration::from_secs(55) {
                                    emit_status("closed", Some("心跳超时，正在重连".into()));
                                    break;
                                }
                                if write
                                    .send(Message::Text("{\"type\":\"ping\"}".into()))
                                    .await
                                    .is_err()
                                {
                                    break;
                                }
                            }
                        }
                    }
                }
                Ok(Err(error)) => {
                    emit_status("closed", Some(error.to_string()));
                }
                Err(_) => {
                    emit_status("closed", Some("连接超时".into()));
                }
            }
            attempt = attempt.saturating_add(1);
            let delay_ms = (800u64.saturating_mul(1u64 << attempt.min(3))).min(6000);
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
    });
    SignalHandle { sender, task }
}
