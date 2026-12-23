// 屏幕分享 P2P 发送端：Piik 原生采集/编码 + str0m WebRTC。
//
// 观看端（Web 观看端 / 桌面 WebView）发来标准 WebRTC offer（video + audio recvonly），
// 这里作为 answerer 应答。支持多路同时分享、暂停/恢复、H.264 硬编（Media Foundation）
// 优先并带自适应码率/丢帧，以及 UPnP/PCP/NAT-PMP 端口映射。
// 打洞失败由前端收到 fallback 事件后自动切声网兜底。

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4};
use std::num::NonZeroU16;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State};
use tokio::net::UdpSocket;
use tokio::sync::{broadcast, mpsc, watch};

use piik_native::capture::{
    self, Capture, DegradationPreference, Encoding, EncodingControl, EncodingExecution, Settings,
    TargetKind, VideoCodec,
};
use piik_native::EncodedFrame;
use str0m::bwe::{BweKind, Bitrate};
use str0m::change::SdpOffer;
use str0m::format::Codec;
use str0m::media::{MediaKind, MediaTime};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, RtcConfig};

const EVENT_NAME: &str = "p2p-share-event";
const DEFAULT_STUN: [&str; 2] = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"];
const MAX_SHARES: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShareCodec {
    H264,
    Vp8,
}

impl ShareCodec {
    fn as_str(self) -> &'static str {
        match self {
            ShareCodec::H264 => "h264",
            ShareCodec::Vp8 => "vp8",
        }
    }
}

pub struct P2PShareManager {
    app: AppHandle,
    next_id: AtomicU64,
    inner: Mutex<Inner>,
}

struct Inner {
    shares: HashMap<String, ActiveShare>,
}

struct ActiveShare {
    key: String,
    epoch: Instant,
    fps: u32,
    requested_bitrate: u32,
    current_bitrate: Arc<AtomicU32>,
    codec: ShareCodec,
    hardware: bool,
    stun_servers: Vec<String>,
    stop_tx: watch::Sender<bool>,
    pause_tx: watch::Sender<bool>,
    frames_tx: broadcast::Sender<Arc<EncodedFrame>>,
    control: EncodingControl,
    capture: Option<Capture>,
    peers: HashMap<String, PeerEntry>,
    bandwidths: HashMap<String, u32>,
}

struct PeerEntry {
    session: u64,
    tx: mpsc::UnboundedSender<PeerCommand>,
}

enum PeerCommand {
    Ice(Value),
    Close,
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

impl P2PShareManager {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            next_id: AtomicU64::new(1),
            inner: Mutex::new(Inner {
                shares: HashMap::new(),
            }),
        }
    }

    fn emit(&self, value: Value) {
        let _ = self.app.emit(EVENT_NAME, value);
    }

    /// 停掉全部共享（应用退出/离开房间时用）。返回是否确实停掉了一个共享。
    pub fn stop(&self) -> bool {
        let shares = match self.inner.lock() {
            Ok(mut g) => std::mem::take(&mut g.shares),
            Err(_) => return false,
        };
        let had = !shares.is_empty();
        for (key, share) in shares {
            shutdown_share(share);
            self.emit(json!({"type":"ended","shareId":key,"reason":"stopped"}));
        }
        had
    }

    pub fn stop_share(&self, share_id: &str) -> bool {
        let share = match self.inner.lock() {
            Ok(mut g) => g.shares.remove(share_id),
            Err(_) => None,
        };
        if let Some(share) = share {
            shutdown_share(share);
            self.emit(json!({"type":"ended","shareId":share_id,"reason":"stopped"}));
            true
        } else {
            false
        }
    }

    fn finish_share(&self, share_id: &str, reason: &str, message: Option<String>) {
        let share = match self.inner.lock() {
            Ok(mut g) => g.shares.remove(share_id),
            Err(_) => None,
        };
        if let Some(share) = share {
            shutdown_share(share);
            let mut value = json!({"type":"ended","shareId":share_id,"reason":reason});
            if let Some(message) = message {
                value["message"] = Value::String(message);
            }
            self.emit(value);
        }
    }

    fn set_paused(&self, share_id: Option<&str>, paused: bool) -> bool {
        let Ok(inner) = self.inner.lock() else {
            return false;
        };
        let mut changed = false;
        for (key, share) in inner.shares.iter() {
            if share_id.is_none() || share_id == Some(key.as_str()) {
                let _ = share.pause_tx.send(paused);
                changed = true;
            }
        }
        changed
    }

    fn resolve_share_key(&self, hint: &str, peer_id: &str) -> Option<String> {
        let inner = self.inner.lock().ok()?;
        if !hint.is_empty() && inner.shares.contains_key(hint) {
            return Some(hint.to_string());
        }
        for (key, share) in inner.shares.iter() {
            if share.peers.contains_key(peer_id) {
                return Some(key.clone());
            }
        }
        if inner.shares.len() == 1 {
            return inner.shares.keys().next().cloned();
        }
        None
    }

    fn start_peer(
        self: &Arc<Self>,
        share_key: String,
        peer_id: String,
        session: u64,
        offer_sdp: String,
    ) {
        let (spawn_ctx, replaced) = {
            let mut inner = match self.inner.lock() {
                Ok(g) => g,
                Err(_) => return,
            };
            let Some(active) = inner.shares.get_mut(&share_key) else {
                return;
            };
            let replaced = active.peers.remove(&peer_id).map(|entry| entry.tx);
            let frames = active.frames_tx.subscribe();
            let stop_rx = active.stop_tx.subscribe();
            let (tx, rx) = mpsc::unbounded_channel();
            let ctx = PeerContext {
                app: self.app.clone(),
                peer_id: peer_id.clone(),
                session,
                offer_sdp,
                stun_servers: active.stun_servers.clone(),
                frames,
                stop_rx,
                control: active.control.clone(),
                epoch: active.epoch,
                manager: Arc::clone(self),
                share_key: share_key.clone(),
                commands: rx,
                codec: active.codec,
                bitrate: active.requested_bitrate,
            };
            active.peers.insert(
                peer_id.clone(),
                PeerEntry {
                    session,
                    tx,
                },
            );
            (ctx, replaced)
        };

        if let Some(old) = replaced {
            let _ = old.send(PeerCommand::Close);
        }
        self.emit(json!({"type":"peer","shareId":share_key,"peerId":peer_id,"state":"connecting"}));

        let mut ctx = spawn_ctx;
        tauri::async_runtime::spawn(async move {
            let result = peer_session(&mut ctx).await;
            let failed = result.is_err();
            let share_key = ctx.share_key.clone();
            ctx.manager
                .peer_done(&share_key, &ctx.peer_id, ctx.session);
            match result {
                Ok(()) => {
                    let _ = ctx.app.emit(
                        EVENT_NAME,
                        json!({"type":"peer","shareId":share_key,"peerId":ctx.peer_id,"state":"closed"}),
                    );
                }
                Err(reason) => {
                    let _ = ctx.app.emit(
                        EVENT_NAME,
                        json!({"type":"peer","shareId":share_key,"peerId":ctx.peer_id,"state":"failed"}),
                    );
                    let _ = ctx.app.emit(
                        EVENT_NAME,
                        json!({"type":"fallback","shareId":share_key,"peerId":ctx.peer_id,"reason":reason}),
                    );
                }
            }
            let _ = failed;
        });
    }

    fn peer_done(&self, share_key: &str, peer_id: &str, session: u64) {
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(active) = inner.shares.get_mut(share_key) {
                if let Some(entry) = active.peers.get(peer_id) {
                    if entry.session == session {
                        active.peers.remove(peer_id);
                        active.bandwidths.remove(peer_id);
                    }
                }
            }
        }
    }

    fn forward_ice(&self, share_key: &str, peer_id: &str, data: Value) {
        if let Ok(inner) = self.inner.lock() {
            if let Some(active) = inner.shares.get(share_key) {
                if let Some(entry) = active.peers.get(peer_id) {
                    let _ = entry.tx.send(PeerCommand::Ice(data));
                }
            }
        }
    }

    fn drop_peer(&self, share_key: &str, peer_id: &str, reason: &str) {
        if let Ok(mut inner) = self.inner.lock() {
            if let Some(active) = inner.shares.get_mut(share_key) {
                if let Some(entry) = active.peers.remove(peer_id) {
                    let _ = entry.tx.send(PeerCommand::Close);
                }
            }
        }
        self.emit(json!({"type":"fallback","shareId":share_key,"peerId":peer_id,"reason":reason}));
    }

    /// 观看端的带宽估计回传：按该路分享所有连接的最小估计调整编码码率（自适应）。
    fn report_bandwidth(&self, share_key: &str, peer_id: &str, bps: u32) {
        let (target, changed) = {
            let Ok(mut inner) = self.inner.lock() else { return };
            let Some(share) = inner.shares.get_mut(share_key) else {
                return;
            };
            share.bandwidths.insert(peer_id.to_string(), bps.max(1));
            let min = share.bandwidths.values().copied().min().unwrap_or(bps);
            let target = ((min as u64 * 85) / 100).min(share.requested_bitrate as u64) as u32;
            let target = target.max(300_000);
            let current = share.current_bitrate.load(Ordering::Relaxed);
            let threshold = (current / 10).max(50_000);
            if target.abs_diff(current) < threshold {
                return;
            }
            share.current_bitrate.store(target, Ordering::Relaxed);
            let _ = share.control.set_bitrate(target);
            (target, true)
        };
        if changed {
            self.emit(json!({"type":"bitrate","shareId":share_key,"bitrate":target}));
        }
    }
}

fn shutdown_share(mut share: ActiveShare) {
    let _ = share.stop_tx.send(true);
    let _ = share.pause_tx.send(false);
    for (_, entry) in share.peers.drain() {
        let _ = entry.tx.send(PeerCommand::Close);
    }
    if let Some(capture) = share.capture.take() {
        let _ = capture.stop();
    }
}

/* ------------------------------- commands ------------------------------- */

#[tauri::command]
pub fn p2p_sources() -> Result<Vec<P2PSourceInfo>, String> {
    let targets = capture::targets().map_err(|e| format!("列举屏幕源失败：{e}"))?;
    Ok(targets
        .into_iter()
        .filter(|t| t.kind != TargetKind::Picker)
        .map(|t| P2PSourceInfo {
            id: t.source_id,
            name: t.title,
            kind: match t.kind {
                TargetKind::Window => "window".into(),
                TargetKind::Display => "display".into(),
                _ => "other".into(),
            },
        })
        .collect())
}

#[tauri::command]
pub async fn p2p_preview(source_id: String) -> Result<Option<String>, String> {
    let targets = capture::targets().map_err(|e| format!("列举屏幕源失败：{e}"))?;
    let Some(target) = targets
        .into_iter()
        .find(|target| target.source_id == source_id)
    else {
        return Ok(None);
    };
    if target.kind == TargetKind::Picker {
        return Ok(None);
    }
    let (cancel_tx, cancel_rx) = tokio::sync::oneshot::channel::<()>();
    let preview = capture::preview(target, cancel_rx)
        .await
        .map_err(|e| format!("生成预览失败：{e}"))?;
    drop(cancel_tx);
    Ok(preview)
}

#[tauri::command]
pub async fn p2p_share_start(
    state: State<'_, Arc<P2PShareManager>>,
    source_id: String,
    fps: Option<u32>,
    bitrate: Option<u32>,
    width: Option<u32>,
    height: Option<u32>,
    stun_servers: Option<Vec<String>>,
) -> Result<P2PShareStart, String> {
    let manager = Arc::clone(state.inner());
    {
        let inner = manager.inner.lock().map_err(|_| "共享状态异常".to_string())?;
        if inner.shares.len() >= MAX_SHARES {
            return Err(format!("最多同时共享 {MAX_SHARES} 路屏幕"));
        }
    }

    let targets = capture::targets().map_err(|e| format!("列举屏幕源失败：{e}"))?;
    let target = targets
        .iter()
        .find(|t| t.source_id == source_id)
        .cloned()
        .or_else(|| targets.iter().find(|t| t.kind == TargetKind::Display).cloned())
        .ok_or_else(|| "没有可用的屏幕源".to_string())?;
    let source_name = if target.title.trim().is_empty() {
        "屏幕".to_string()
    } else {
        target.title.clone()
    };

    let fps = fps.unwrap_or(30).clamp(5, 60);
    let bitrate = bitrate.unwrap_or(4_000_000).clamp(300_000, 20_000_000);
    let width = width.unwrap_or(1920).clamp(320, 3840);
    let height = height.unwrap_or(1080).clamp(180, 2160);

    let capture_handle = Capture::start(target.clone(), fps, true, Some(true))
        .map_err(|e| format!("启动屏幕采集失败：{e}"))?;

    // 优先 H.264 硬件（Windows Media Foundation），失败再回退 H.264 软编、VP8。
    let mut chosen: Option<(Encoding, ShareCodec, bool)> = None;
    let mut errors: Vec<String> = Vec::new();
    for (share_codec, execution, hardware) in [
        (ShareCodec::H264, EncodingExecution::Hardware, true),
        (ShareCodec::H264, EncodingExecution::Software, false),
        (ShareCodec::Vp8, EncodingExecution::Software, false),
    ] {
        let codec = match share_codec {
            ShareCodec::H264 => VideoCodec::H264,
            ShareCodec::Vp8 => VideoCodec::Vp8,
        };
        let settings = Settings {
            degradation_preference: DegradationPreference::Balanced,
            width,
            height,
            fps,
            bitrate,
        };
        match capture_handle.encode_with_execution(settings, codec, execution) {
            Ok(encoding) => {
                chosen = Some((encoding, share_codec, hardware));
                break;
            }
            Err(error) => errors.push(format!("{}: {error}", share_codec.as_str())),
        }
    }
    let Some((mut encoding, share_codec, hardware)) = chosen else {
        let _ = capture_handle.stop();
        return Err(format!("启动视频编码失败：{}", errors.join("; ")));
    };
    let control = encoding.control();

    let (frames_tx, _) = broadcast::channel::<Arc<EncodedFrame>>(16);
    let (stop_tx, mut stop_rx) = watch::channel(false);
    let (pause_tx, mut pause_rx) = watch::channel(false);
    let share_num = manager.next_id.fetch_add(1, Ordering::SeqCst);
    // 全局唯一：时间戳 + 进程号 + 序号，避免不同分享者的 shareId 在服务端冲突。
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let share_key = format!("s{:x}-{:x}-{:x}", nanos, std::process::id(), share_num);
    let epoch = Instant::now();
    let current_bitrate = Arc::new(AtomicU32::new(bitrate));
    let mut stun = stun_servers.unwrap_or_default();
    if stun.is_empty() {
        stun = DEFAULT_STUN.iter().map(|s| s.to_string()).collect();
    }

    {
        let mut inner = manager.inner.lock().map_err(|_| "共享状态异常".to_string())?;
        if inner.shares.len() >= MAX_SHARES {
            return Err(format!("最多同时共享 {MAX_SHARES} 路屏幕"));
        }
        inner.shares.insert(
            share_key.clone(),
            ActiveShare {
                key: share_key.clone(),
                epoch,
                fps,
                requested_bitrate: bitrate,
                current_bitrate: current_bitrate.clone(),
                codec: share_codec,
                hardware,
                stun_servers: stun,
                stop_tx: stop_tx.clone(),
                pause_tx: pause_tx.clone(),
                frames_tx: frames_tx.clone(),
                control: control.clone(),
                capture: Some(capture_handle),
                peers: HashMap::new(),
                bandwidths: HashMap::new(),
            },
        );
    }
    manager.emit(json!({"type":"share","shareId":share_key,"state":"live","codec":share_codec.as_str(),"hardware":hardware}));

    let manager2 = Arc::clone(&manager);
    let share_key2 = share_key.clone();
    tauri::async_runtime::spawn(async move {
        let mut dropper = crate::p2p_adaptive::FrameDropper::new();
        let mut paused = false;
        let mut awaiting_keyframe = false;
        let fps_f = fps as f32;
        loop {
            tokio::select! {
                _ = stop_rx.changed() => {
                    if *stop_rx.borrow() { break; }
                }
                _ = pause_rx.changed() => {
                    let now_paused = *pause_rx.borrow();
                    if now_paused != paused {
                        paused = now_paused;
                        if !now_paused {
                            let _ = control.force_keyframe();
                            awaiting_keyframe = true;
                        }
                        manager2.emit(json!({"type":"share","shareId":share_key2,"state": if now_paused { "paused" } else { "resumed" }}));
                    }
                }
                frame = encoding.recv() => {
                    match frame {
                        Some(Ok(frame)) => {
                            if paused { continue; }
                            let target_kbps = (current_bitrate.load(Ordering::Relaxed) / 1000) as f32;
                            if dropper.should_drop_at_rate(target_kbps, fps_f) {
                                awaiting_keyframe = true;
                                let _ = control.force_keyframe();
                                continue;
                            }
                            dropper.fill(frame.bytes.len(), !frame.keyframe);
                            if awaiting_keyframe {
                                if frame.keyframe {
                                    awaiting_keyframe = false;
                                } else {
                                    continue;
                                }
                            }
                            let _ = frames_tx.send(Arc::new(frame));
                        }
                        Some(Err(error)) => {
                            manager2.finish_share(&share_key2, "encoder_error", Some(error.to_string()));
                            break;
                        }
                        None => {
                            manager2.finish_share(&share_key2, "source_ended", None);
                            break;
                        }
                    }
                }
            }
        }
        let _ = encoding.stop();
    });

    Ok(P2PShareStart {
        share_id: share_key,
        source_name,
        fps,
        bitrate,
        codec: share_codec.as_str().to_string(),
        hardware,
    })
}

#[tauri::command]
pub fn p2p_share_stop(
    state: State<'_, Arc<P2PShareManager>>,
    share_id: Option<String>,
) -> Result<(), String> {
    match share_id {
        Some(share_id) => {
            state.stop_share(&share_id);
        }
        None => {
            state.stop();
        }
    }
    Ok(())
}

#[tauri::command]
pub fn p2p_share_pause(
    state: State<'_, Arc<P2PShareManager>>,
    share_id: Option<String>,
    paused: bool,
) -> Result<(), String> {
    if !state.set_paused(share_id.as_deref(), paused) {
        return Err("没有找到要暂停的共享".into());
    }
    Ok(())
}

#[tauri::command]
pub fn p2p_signal(
    state: State<'_, Arc<P2PShareManager>>,
    from: String,
    data: Value,
) -> Result<(), String> {
    let kind = data
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let hint = data
        .get("shareId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match kind.as_str() {
        "offer" => {
            let sdp = data
                .get("sdp")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let session = data
                .get("session")
                .and_then(Value::as_f64)
                .unwrap_or(0.0) as u64;
            if sdp.is_empty() {
                return Ok(());
            }
            let Some(share_key) = state.resolve_share_key(&hint, &from) else {
                return Ok(());
            };
            let manager = Arc::clone(state.inner());
            manager.start_peer(share_key, from, session, sdp);
        }
        "ice" => {
            if let Some(share_key) = state.resolve_share_key(&hint, &from) {
                state.forward_ice(&share_key, &from, data);
            }
        }
        "fallback-needed" => {
            if let Some(share_key) = state.resolve_share_key(&hint, &from) {
                state.drop_peer(&share_key, &from, "viewer_requested");
            }
        }
        _ => {}
    }
    Ok(())
}

/* ------------------------------ peer session ---------------------------- */

struct PeerContext {
    app: AppHandle,
    peer_id: String,
    session: u64,
    offer_sdp: String,
    stun_servers: Vec<String>,
    frames: broadcast::Receiver<Arc<EncodedFrame>>,
    stop_rx: watch::Receiver<bool>,
    control: EncodingControl,
    epoch: Instant,
    manager: Arc<P2PShareManager>,
    share_key: String,
    commands: mpsc::UnboundedReceiver<PeerCommand>,
    codec: ShareCodec,
    bitrate: u32,
}

async fn peer_session(ctx: &mut PeerContext) -> Result<(), String> {
    // 绑定到实际网卡地址：str0m 用 Receive.destination 匹配本地候选，
    // 传入 0.0.0.0 的 socket.local_addr() 会导致 ICE 连接检查对不上。
    let host_ip = preferred_local_ip().await;
    let socket = UdpSocket::bind((host_ip, 0))
        .await
        .map_err(|e| format!("udp_socket: {e}"))?;
    let host = socket.local_addr().map_err(|e| format!("udp_addr: {e}"))?;
    let local_addr = host;

    let initial_kbps = (ctx.bitrate.max(300_000) / 1000) as u64;
    let mut config = RtcConfig::new()
        .enable_bwe(Some(Bitrate::kbps(initial_kbps)))
        .set_bwe_smoothing(false)
        .set_rtcp_report_interval_audio(Duration::from_secs(1));
    {
        let codecs = config.codec_config();
        codecs.enable_h264(matches!(ctx.codec, ShareCodec::H264));
        codecs.enable_vp8(matches!(ctx.codec, ShareCodec::Vp8));
        codecs.enable_h265(false);
        codecs.enable_h266(false);
        codecs.enable_vp9(false);
        codecs.enable_av1(false);
        codecs.enable_opus(true, false);
    }
    let mut rtc = config.build(Instant::now());

    let host_candidate =
        Candidate::host(host, "udp").map_err(|e| format!("host_candidate: {e}"))?;
    rtc.add_local_candidate(host_candidate.clone());

    if let Some(mapped) = stun_probe(&socket, &ctx.stun_servers).await {
        if let Ok(candidate) = Candidate::server_reflexive(mapped, host, "udp") {
            rtc.add_local_candidate(candidate);
        }
    }

    // UPnP / PCP / NAT-PMP 端口映射：让默认网关把外网端口映射到本 socket。
    let mut port_mapping: Option<(portmapper::Client, watch::Receiver<Option<SocketAddrV4>>)> =
        None;
    if let SocketAddr::V4(host_v4) = host {
        let router = tokio::task::spawn_blocking(netwatch::interfaces::HomeRouter::new)
            .await
            .ok()
            .flatten();
        if router.is_some() {
            let client = portmapper::Client::default();
            let rx = client.watch_external_address();
            if let Some(port) = NonZeroU16::new(host_v4.port()) {
                client.update_local_port(port);
            }
            let _ = tokio::time::timeout(Duration::from_millis(800), client.probe()).await;
            if let Some(mapped) = *rx.borrow() {
                if let Ok(candidate) =
                    Candidate::server_reflexive(SocketAddr::V4(mapped), host, "udp")
                {
                    rtc.add_local_candidate(candidate);
                }
            }
            port_mapping = Some((client, rx));
        }
    }

    let offer = SdpOffer::from_sdp_string(&ctx.offer_sdp).map_err(|e| format!("offer: {e}"))?;
    let answer = rtc
        .sdp_api()
        .accept_offer(offer)
        .map_err(|e| format!("accept_offer: {e}"))?;
    let _ = ctx.app.emit(
        EVENT_NAME,
        json!({
            "type": "signal",
            "shareId": ctx.share_key,
            "to": ctx.peer_id,
            "data": {"kind": "answer", "sdp": answer.to_sdp_string(), "session": ctx.session, "shareId": ctx.share_key}
        }),
    );

    let mut video_mid: Option<str0m::media::Mid> = None;
    let mut video_pt: Option<str0m::media::Pt> = None;
    let mut needs_keyframe = true;
    let mut connected = false;
    let mut buf = vec![0u8; 2048];
    let connect_deadline = tokio::time::Instant::now() + Duration::from_secs(12);
    let want_codec = match ctx.codec {
        ShareCodec::H264 => Codec::H264,
        ShareCodec::Vp8 => Codec::Vp8,
    };

    loop {
        if *ctx.stop_rx.borrow() {
            return Ok(());
        }

        // 端口映射地址晚到 / 变化时补发候选（trickle ICE）。
        if let Some((_, rx)) = port_mapping.as_mut() {
            if rx.has_changed().unwrap_or(false) {
                let mapped = *rx.borrow_and_update();
                if let Some(mapped) = mapped {
                    if let Ok(candidate) =
                        Candidate::server_reflexive(SocketAddr::V4(mapped), host, "udp")
                    {
                        let line = candidate.to_sdp_string();
                        rtc.add_local_candidate(candidate);
                        let _ = ctx.app.emit(
                            EVENT_NAME,
                            json!({
                                "type": "signal",
                                "shareId": ctx.share_key,
                                "to": ctx.peer_id,
                                "data": {
                                    "kind": "ice",
                                    "session": ctx.session,
                                    "shareId": ctx.share_key,
                                    "candidate": {"candidate": line, "sdpMid": "0", "sdpMLineIndex": 0}
                                }
                            }),
                        );
                    }
                }
            }
        }

        // Drain all sans-IO outputs before awaiting again.
        let mut transmits: Vec<(Vec<u8>, SocketAddr)> = Vec::new();
        let next_timeout;
        loop {
            match rtc.poll_output() {
                Ok(Output::Timeout(t)) => {
                    next_timeout = t;
                    break;
                }
                Ok(Output::Transmit(t)) => {
                    transmits.push((t.contents.to_vec(), t.destination));
                }
                Ok(Output::Event(event)) => match event {
                    Event::MediaAdded(added) => {
                        if added.kind == MediaKind::Video {
                            video_mid = Some(added.mid);
                            needs_keyframe = true;
                            // 屏幕流不受 pacer 均匀限速（与 Piik 的 unpaced display 一致），
                            // 让每帧编码后尽快发出，显著降低端到端延迟。
                            if let Some(stream) = rtc.direct_api().stream_tx_by_mid(added.mid, None) {
                                stream.set_unpaced(true);
                            }
                        }
                    }
                    Event::Connected => {
                        if !connected {
                            connected = true;
                            needs_keyframe = true;
                            let _ = ctx.app.emit(
                                EVENT_NAME,
                                json!({"type":"peer","shareId":ctx.share_key,"peerId":ctx.peer_id,"state":"connected"}),
                            );
                        }
                    }
                    Event::IceConnectionStateChange(state) => {
                        if state == IceConnectionState::Disconnected {
                            return Err("p2p_disconnected".into());
                        }
                    }
                    Event::KeyframeRequest(_) => needs_keyframe = true,
                    Event::EgressBitrateEstimate(estimate) => {
                        let bps = match estimate {
                            BweKind::Twcc { estimate, .. } => estimate.as_u64(),
                            BweKind::Remb { estimate, .. } => estimate.as_u64(),
                            _ => 0,
                        };
                        if bps > 0 {
                            ctx.manager.report_bandwidth(
                                &ctx.share_key,
                                &ctx.peer_id,
                                bps.min(u32::MAX as u64) as u32,
                            );
                        }
                    }
                    _ => {}
                },
                Err(e) => return Err(format!("rtc: {e}")),
            }
        }
        for (data, destination) in transmits {
            let _ = socket.send_to(&data, destination).await;
        }
        if needs_keyframe {
            let _ = ctx.control.force_keyframe();
            needs_keyframe = false;
        }
        if video_pt.is_none() {
            if let Some(mid) = video_mid {
                if let Some(writer) = rtc.writer(mid) {
                    video_pt = writer
                        .payload_params()
                        .find(|p| p.spec().codec == want_codec)
                        .map(|p| p.pt());
                }
            }
        }

        let deadline = tokio::time::Instant::from_std(next_timeout);
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => {
                if let Err(e) = rtc.handle_input(Input::Timeout(Instant::now())) {
                    return Err(format!("rtc input: {e}"));
                }
            }
            received = socket.recv_from(&mut buf) => {
                if let Ok((n, source)) = received {
                    if let Ok(contents) = (&buf[..n]).try_into() {
                        let input = Input::Receive(
                            Instant::now(),
                            Receive {
                                proto: Protocol::Udp,
                                source,
                                destination: local_addr,
                                contents,
                            },
                        );
                        if let Err(e) = rtc.handle_input(input) {
                            return Err(format!("rtc input: {e}"));
                        }
                    }
                }
            }
            frame = ctx.frames.recv() => {
                match frame {
                    Ok(frame) => {
                        if let (Some(mid), Some(pt)) = (video_mid, video_pt) {
                            if let Some(writer) = rtc.writer(mid) {
                                let elapsed = frame.presentation_time.saturating_duration_since(ctx.epoch);
                                let ticks = elapsed.as_secs() * 90_000
                                    + elapsed.subsec_micros() as u64 * 9 / 100;
                                let _ = writer.write(
                                    pt,
                                    Instant::now(),
                                    MediaTime::from_90khz(ticks),
                                    frame.bytes.clone(),
                                );
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => needs_keyframe = true,
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                }
            }
            command = ctx.commands.recv() => {
                match command {
                    Some(PeerCommand::Ice(data)) => {
                        if let Some(line) = candidate_line(&data) {
                            if let Ok(candidate) = Candidate::from_sdp_string(&line) {
                                rtc.add_remote_candidate(candidate);
                            }
                        }
                    }
                    Some(PeerCommand::Close) | None => return Ok(()),
                }
            }
            _ = ctx.stop_rx.changed() => {}
            _ = tokio::time::sleep_until(connect_deadline), if !connected => {
                return Err("p2p_timeout".into());
            }
        }
    }
}

fn candidate_line(data: &Value) -> Option<String> {
    let candidate = data.get("candidate")?;
    if let Some(s) = candidate.as_str() {
        return Some(s.to_string());
    }
    candidate
        .get("candidate")
        .and_then(Value::as_str)
        .map(|s| s.to_string())
}

/* -------------------------------- 网络辅助 ------------------------------- */

async fn preferred_local_ip() -> IpAddr {
    if let Ok(state) = tokio::time::timeout(
        Duration::from_millis(500),
        netwatch::interfaces::State::new(),
    )
    .await
    {
        let mut best: Option<Ipv4Addr> = None;
        if let Some(name) = state.default_route_interface.as_deref() {
            if let Some(iface) = state.interfaces.get(name) {
                for net in iface.addrs() {
                    if let netwatch::interfaces::IpNet::V4(v4) = net {
                        let addr = v4.addr();
                        if !addr.is_loopback() && !addr.is_link_local() {
                            best = Some(addr);
                            break;
                        }
                    }
                }
            }
        }
        if best.is_none() {
            for iface in state.interfaces.values() {
                if !iface.is_up() {
                    continue;
                }
                for net in iface.addrs() {
                    if let netwatch::interfaces::IpNet::V4(v4) = net {
                        let addr = v4.addr();
                        if !addr.is_loopback() && !addr.is_link_local() {
                            best = Some(addr);
                            break;
                        }
                    }
                }
                if best.is_some() {
                    break;
                }
            }
        }
        if let Some(addr) = best {
            return IpAddr::V4(addr);
        }
    }
    local_ip().unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

fn local_ip() -> Option<IpAddr> {
    let socket = std::net::UdpSocket::bind(("0.0.0.0", 0)).ok()?;
    socket.connect(("8.8.8.8", 80)).ok()?;
    socket.local_addr().ok().map(|addr| addr.ip())
}

fn random_txid() -> [u8; 12] {
    let mut out = [0u8; 12];
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    out[..8].copy_from_slice(&nanos.to_le_bytes());
    let stack = 0u8;
    let addr = &stack as *const u8 as usize as u64;
    out[8..].copy_from_slice(&addr.to_le_bytes()[..4]);
    out
}

fn parse_stun_server(input: &str) -> Option<(String, u16)> {
    let rest = input.trim();
    let rest = rest.strip_prefix("stun:").unwrap_or(rest);
    let rest = rest.split('?').next().unwrap_or(rest);
    if rest.is_empty() {
        return None;
    }
    if let Some((host, port)) = rest.rsplit_once(':') {
        if let Ok(port) = port.parse::<u16>() {
            return Some((host.to_string(), port));
        }
    }
    Some((rest.to_string(), 3478))
}

async fn stun_probe(socket: &UdpSocket, servers: &[String]) -> Option<SocketAddr> {
    for server in servers {
        let Some((host, port)) = parse_stun_server(server) else {
            continue;
        };
        let Ok(addrs) = tokio::net::lookup_host((host.as_str(), port)).await else {
            continue;
        };
        let addr = addrs.into_iter().find(|a| a.is_ipv4());
        let Some(addr) = addr else { continue };

        let txid = random_txid();
        let mut request = [0u8; 20];
        request[0] = 0x00;
        request[1] = 0x01;
        request[4] = 0x21;
        request[5] = 0x12;
        request[6] = 0xA4;
        request[7] = 0x42;
        request[8..20].copy_from_slice(&txid);

        if socket.send_to(&request, addr).await.is_err() {
            continue;
        }
        let deadline = Instant::now() + Duration::from_millis(1200);
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            let mut buf = [0u8; 512];
            match tokio::time::timeout(left, socket.recv_from(&mut buf)).await {
                Ok(Ok((n, from))) => {
                    if from == addr {
                        if let Some(mapped) = parse_stun_response(&buf[..n], &txid) {
                            return Some(mapped);
                        }
                    }
                }
                _ => break,
            }
        }
    }
    None
}

fn parse_stun_response(buf: &[u8], txid: &[u8; 12]) -> Option<SocketAddr> {
    if buf.len() < 20 {
        return None;
    }
    if u16::from_be_bytes([buf[0], buf[1]]) != 0x0101 {
        return None;
    }
    if &buf[4..8] != [0x21, 0x12, 0xA4, 0x42] || &buf[8..20] != txid {
        return None;
    }
    let mut i = 20;
    while i + 4 <= buf.len() {
        let attr = u16::from_be_bytes([buf[i], buf[i + 1]]);
        let len = u16::from_be_bytes([buf[i + 2], buf[i + 3]]) as usize;
        let start = i + 4;
        if start + len > buf.len() {
            return None;
        }
        let value = &buf[start..start + len];
        if attr == 0x0020 && len >= 8 && value[1] == 0x01 {
            let xport = u16::from_be_bytes([value[2], value[3]]) ^ 0x2112;
            let xaddr = u32::from_be_bytes([value[4], value[5], value[6], value[7]]) ^ 0x2112A442;
            return Some(SocketAddr::new(
                IpAddr::V4(Ipv4Addr::from(xaddr)),
                xport,
            ));
        }
        if attr == 0x0001 && len >= 8 && value[1] == 0x01 {
            let port = u16::from_be_bytes([value[2], value[3]]);
            let addr = u32::from_be_bytes([value[4], value[5], value[6], value[7]]);
            return Some(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(addr)), port));
        }
        i = start + len + ((4 - len % 4) % 4);
    }
    None
}
