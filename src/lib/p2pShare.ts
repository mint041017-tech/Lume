// 屏幕分享 P2P（声网优先时的兜底通道）—— 发送端与接收端（支持多路同时分享）。
//
// 协议（与 Web 观看端 viewer/src/App.vue 保持一致）：
//   观看端 -> 分享者：{ kind: "offer", sdp, session, shareId }
//   分享者 -> 观看端：{ kind: "answer", sdp, session, shareId }
//   双方双向：        { kind: "ice", candidate, session, shareId }
//   观看端 -> 分享者：{ kind: "fallback-needed", session, shareId }
//
// 每一路分享用全局唯一的 shareId 标识；同一个分享者可以同时发起多路。
// 信令统一通过 room.ts 的 sendSignal(to, data) 走房间 WebSocket。

import { ref } from "vue";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { P2POutboundData, P2PSignalData } from "./room";

export type P2PSharePhase = "idle" | "starting" | "live" | "failed" | "stopped";
export type P2PPeerState = "connecting" | "connected" | "failed" | "closed";

export function rtcConfiguration(stunServers: string[]): RTCConfiguration {
  const urls = (stunServers ?? []).map((url) => url.trim()).filter(Boolean);
  return {
    iceServers: urls.length > 0 ? urls.map((u) => ({ urls: u })) : undefined,
    bundlePolicy: "max-bundle",
  };
}

/** P2P 发送端（Piik 原生屏幕采集，仅 Windows 桌面端）是否可用。 */
export function isP2PCaptureSupported(): boolean {
  if (!isTauri()) return false;
  const ua = navigator.userAgent || "";
  return /Windows/i.test(ua) && !/Android|iPhone|iPad|iPod/i.test(ua);
}

/* ------------------------------------------------------------------ */
/* 发送端（分享者）：Piik 原生采集 + str0m WebRTC 推给每个观看端         */
/* ------------------------------------------------------------------ */

export interface P2PSourceInfo {
  id: string;
  name: string;
  kind: string;
}

export interface P2PShareStartInfo {
  shareId: string;
  sourceName: string;
  fps: number;
  bitrate: number;
  codec: string;
  hardware: boolean;
}

type P2PShareEvent =
  | { type: "signal"; shareId: string; to: string; data: P2PSignalData }
  | { type: "peer"; shareId: string; peerId: string; state: P2PPeerState }
  | { type: "fallback"; shareId: string; peerId: string; reason: string }
  | { type: "bitrate"; shareId: string; bitrate: number }
  | { type: "share"; shareId: string; state: "live" | "paused" | "resumed" }
  | { type: "ended"; shareId: string; reason?: string; message?: string };

export interface SenderCallbacks {
  /** 通过房间信令把消息发给指定 peer。 */
  send: (to: string, data: P2POutboundData) => void;
  /** 某个观看端请求/被迫切到声网兜底。 */
  onFallbackNeeded: (peerId: string, reason: string) => void;
  /** 原生采集结束（屏幕源消失等）。 */
  onEnded: () => void;
  /** 连接状态变化（用于 UI 展示）。 */
  onPeerState?: (peerId: string, state: P2PPeerState) => void;
  /** 暂停/恢复状态变化。 */
  onPaused?: (paused: boolean) => void;
  /** 自适应码率变化（bps）。 */
  onBitrate?: (bps: number) => void;
}

function shareErrorText(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

/** 一路屏幕分享（一个采集源 + 一个 shareId）。 */
export class P2PShareSender {
  readonly phase = ref<P2PSharePhase>("idle");
  readonly paused = ref(false);
  readonly error = ref<string | null>(null);
  readonly sourceName = ref("");
  readonly sourceId = ref("");
  readonly codec = ref("");
  readonly hardware = ref(false);
  readonly bitrate = ref(0);
  readonly fps = ref(0);
  readonly connected = ref(0);
  readonly totalPeers = ref(0);
  /** 原生采集没有 MediaStream（本地预览走 Piik 预览帧）。 */
  readonly stream = ref<MediaStream | null>(null);

  private readonly callbacks: SenderCallbacks;
  private readonly stunServers: string[];
  private unlisten: UnlistenFn | null = null;
  private peers = new Map<string, P2PPeerState>();
  private starting = false;
  private currentShareId = "";

  constructor(stunServers: string[], callbacks: SenderCallbacks) {
    this.stunServers = stunServers;
    this.callbacks = callbacks;
  }

  get shareId(): string {
    return this.currentShareId;
  }

  /** 发起 Piik 原生采集 + str0m 打洞。返回 false 表示已有共享在跑。 */
  async start(
    sourceId?: string,
    options?: { fps?: number; bitrate?: number; width?: number; height?: number },
  ): Promise<boolean> {
    if (this.phase.value === "starting" || this.phase.value === "live") return true;
    if (this.starting) return false;
    this.starting = true;
    this.phase.value = "starting";
    this.error.value = null;
    try {
      let id = sourceId;
      if (!id) {
        const sources = await invoke<P2PSourceInfo[]>("p2p_sources");
        const pick =
          sources.find((s) => s.kind === "display") ??
          sources.find((s) => s.kind === "window") ??
          sources[0];
        if (!pick) throw new Error("没有可用的屏幕源");
        id = pick.id;
      }
      const info = await invoke<P2PShareStartInfo>("p2p_share_start", {
        sourceId: id,
        fps: options?.fps ?? 30,
        bitrate: options?.bitrate ?? 4_000_000,
        width: options?.width ?? 1920,
        height: options?.height ?? 1080,
        stunServers: this.stunServers,
      });
      this.currentShareId = info?.shareId ?? "";
      if (!this.currentShareId) throw new Error("未返回分享 ID");
      await this.ensureListener();
      this.sourceId.value = id;
      this.sourceName.value = (info?.sourceName || "").trim() || "屏幕";
      this.codec.value = info?.codec || "";
      this.hardware.value = Boolean(info?.hardware);
      this.bitrate.value = info?.bitrate || 0;
      this.fps.value = info?.fps || 0;
      this.paused.value = false;
      this.peers.clear();
      this.connected.value = 0;
      this.totalPeers.value = 0;
      this.phase.value = "live";
      return true;
    } catch (err) {
      this.phase.value = "failed";
      this.error.value = shareErrorText(err, "启动屏幕采集失败");
      throw new Error(this.error.value);
    } finally {
      this.starting = false;
    }
  }

  private async ensureListener() {
    if (this.unlisten) return;
    this.unlisten = await listen<P2PShareEvent>("p2p-share-event", (event) =>
      this.onEvent(event.payload),
    );
  }

  private onEvent(event: P2PShareEvent) {
    if (!event || typeof event !== "object") return;
    if (!this.currentShareId || event.shareId !== this.currentShareId) return;
    switch (event.type) {
      case "signal":
        this.callbacks.send(event.to, event.data as P2POutboundData);
        break;
      case "peer": {
        if (event.state === "closed" || event.state === "failed") this.peers.delete(event.peerId);
        else this.peers.set(event.peerId, event.state);
        this.recount();
        this.callbacks.onPeerState?.(event.peerId, event.state);
        break;
      }
      case "fallback":
        this.callbacks.onFallbackNeeded(event.peerId, event.reason || "p2p_failed");
        break;
      case "bitrate":
        this.bitrate.value = event.bitrate;
        this.callbacks.onBitrate?.(event.bitrate);
        break;
      case "share": {
        const next = event.state === "paused";
        if (next !== this.paused.value) {
          this.paused.value = next;
          this.callbacks.onPaused?.(next);
        }
        break;
      }
      case "ended":
        this.callbacks.onEnded();
        break;
      default:
        break;
    }
  }

  private recount() {
    this.totalPeers.value = this.peers.size;
    let count = 0;
    for (const state of this.peers.values()) if (state === "connected") count++;
    this.connected.value = count;
  }

  /** 房间信令来的 peer 消息（offer / ice / fallback-needed）转给 Rust。 */
  handleSignal(from: string, data: P2PSignalData) {
    if (!data || typeof data !== "object") return;
    void invoke("p2p_signal", { from, data }).catch((err) => console.warn("p2p_signal failed", err));
  }

  /** 暂停 / 恢复采集编码（画面冻结，但对端连接保持）。 */
  async setPaused(paused: boolean) {
    if (!this.currentShareId) return;
    try {
      await invoke("p2p_share_pause", { shareId: this.currentShareId, paused });
      if (this.paused.value !== paused) {
        this.paused.value = paused;
        this.callbacks.onPaused?.(paused);
      }
    } catch (err) {
      console.warn("p2p_share_pause failed", err);
    }
  }

  /** 停止共享（不发送信令；由调用方决定是否发送 share-stop）。 */
  stop() {
    const un = this.unlisten;
    this.unlisten = null;
    try {
      un?.();
    } catch {
      // ignore
    }
    const id = this.currentShareId;
    this.currentShareId = "";
    if (id) void invoke("p2p_share_stop", { shareId: id }).catch(() => {});
    else void invoke("p2p_share_stop").catch(() => {});
    this.peers.clear();
    this.connected.value = 0;
    this.totalPeers.value = 0;
    this.sourceName.value = "";
    this.sourceId.value = "";
    this.codec.value = "";
    this.hardware.value = false;
    this.bitrate.value = 0;
    this.fps.value = 0;
    this.paused.value = false;
    this.stream.value = null;
    this.phase.value = "idle";
    this.error.value = null;
  }

  /** 当前正在连接的观看端数量（含连接中）。 */
  get peerCount(): number {
    return this.peers.size;
  }

  dispose() {
    this.stop();
    this.phase.value = "stopped";
  }
}

/* ------------------------------------------------------------------ */
/* 接收端（桌面端观看别人的 P2P 分享）：向分享者发 offer 并接收视频/音频 */
/* ------------------------------------------------------------------ */

export type ReceiverPhase = "idle" | "connecting" | "connected" | "failed" | "closed";

export interface ReceiverCallbacks {
  send: (to: string, data: P2POutboundData) => void;
  onStream: (stream: MediaStream) => void;
  onPhase: (phase: ReceiverPhase, detail?: string) => void;
  /** P2P 失败时向分享者请求切换声网。 */
  onFallbackNeeded: (reason: string) => void;
}

export class P2PShareReceiver {
  readonly phase = ref<ReceiverPhase>("idle");
  private readonly sharerId: string;
  private readonly shareId: string;
  private readonly stunServers: string[];
  private readonly callbacks: ReceiverCallbacks;
  private pc: RTCPeerConnection | null = null;
  private session = 0;
  private remoteSet = false;
  private pendingIce: RTCIceCandidateInit[] = [];
  private timeoutId: number | null = null;
  private ready = false;
  private fallbackSent = false;
  private stream: MediaStream | null = null;

  constructor(sharerId: string, shareId: string, stunServers: string[], callbacks: ReceiverCallbacks) {
    this.sharerId = sharerId;
    this.shareId = shareId;
    this.stunServers = stunServers;
    this.callbacks = callbacks;
  }

  private setPhase(phase: ReceiverPhase, detail?: string) {
    if (this.phase.value === phase) return;
    this.phase.value = phase;
    this.callbacks.onPhase(phase, detail);
  }

  async start() {
    if (this.pc) return;
    this.session = Date.now() % 1_000_000_000 + Math.floor(Math.random() * 1000);
    this.remoteSet = false;
    this.pendingIce = [];
    this.ready = false;
    this.fallbackSent = false;
    this.setPhase("connecting");

    const pc = new RTCPeerConnection(rtcConfiguration(this.stunServers));
    this.pc = pc;
    this.stream = new MediaStream();

    pc.addTransceiver("video", { direction: "recvonly" });
    pc.addTransceiver("audio", { direction: "recvonly" });

    pc.onicecandidate = (event) => {
      if (this.pc !== pc || !event.candidate) return;
      this.callbacks.send(this.sharerId, {
        kind: "ice",
        shareId: this.shareId,
        candidate: event.candidate.toJSON(),
        session: this.session,
      });
    };

    pc.ontrack = (event) => {
      if (this.pc !== pc) return;
      const stream = this.stream ?? new MediaStream();
      this.stream = stream;
      if (event.track.kind === "video") {
        try {
          const receiver = event.receiver as RTCRtpReceiver & {
            jitterBufferTarget?: number | null;
            playoutDelayHint?: number | null;
          };
          if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
          if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0;
        } catch {
          // ignore
        }
        for (const existing of stream.getVideoTracks()) {
          if (existing !== event.track) stream.removeTrack(existing);
        }
      }
      stream.addTrack(event.track);
      this.callbacks.onStream(stream);
      const markReady = () => {
        if (this.pc !== pc || this.ready) return;
        this.ready = true;
        this.setPhase("connected");
      };
      if (event.track.kind === "video") {
        event.track.onunmute = markReady;
        if (event.track.muted === false) markReady();
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const state = pc.connectionState;
      if (state === "connected") {
        const video = this.stream?.getVideoTracks()[0];
        if (video && video.muted === false) {
          this.ready = true;
          this.setPhase("connected");
        }
      } else if (state === "failed") {
        this.fail("p2p_failed");
      } else if (state === "disconnected") {
        window.setTimeout(() => {
          if (this.pc === pc && pc.connectionState === "disconnected") this.fail("p2p_disconnected");
        }, 4000);
      }
    };

    this.timeoutId = window.setTimeout(() => {
      if (this.pc === pc && !this.ready) this.fail("p2p_timeout");
    }, 9000);

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.pc !== pc) return;
      this.callbacks.send(this.sharerId, {
        kind: "offer",
        shareId: this.shareId,
        sdp: pc.localDescription?.sdp ?? offer.sdp,
        session: this.session,
      });
    } catch (err) {
      console.warn("P2P offer failed", err);
      this.fail("negotiation_failed");
    }
  }

  private fail(reason: string) {
    if (this.pc === null) return;
    this.setPhase("failed", reason);
    if (!this.fallbackSent) {
      this.fallbackSent = true;
      this.callbacks.onFallbackNeeded(reason);
    }
    this.teardown();
  }

  async handleSignal(from: string, data: P2PSignalData) {
    if (from !== this.sharerId || !data) return;
    if (data.shareId && data.shareId !== this.shareId) return;
    if (typeof data.session === "number" && data.session !== this.session) return;
    const pc = this.pc;
    if (!pc) return;
    if (data.kind === "answer") {
      const sdp = typeof data.sdp === "string" ? data.sdp : "";
      if (!sdp || pc.signalingState !== "have-local-offer") return;
      try {
        await pc.setRemoteDescription({ type: "answer", sdp });
        if (this.pc !== pc) return;
        this.remoteSet = true;
        for (const candidate of this.pendingIce.splice(0)) {
          await pc.addIceCandidate(candidate).catch(() => {});
        }
      } catch (err) {
        console.warn("P2P apply answer failed", err);
        this.fail("answer_failed");
      }
    } else if (data.kind === "ice") {
      if (!data.candidate) return;
      const target = this.remoteSet ? this.pc : null;
      if (!target) {
        this.pendingIce.push(data.candidate);
        return;
      }
      await target.addIceCandidate(data.candidate).catch(() => {});
    } else if (data.kind === "error") {
      this.fail(data.message || "sharer_error");
    }
  }

  private teardown() {
    if (this.timeoutId !== null) {
      window.clearTimeout(this.timeoutId);
      this.timeoutId = null;
    }
    const pc = this.pc;
    this.pc = null;
    if (pc) {
      try {
        pc.onicecandidate = null;
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        pc.close();
      } catch {
        // ignore
      }
    }
    try {
      this.stream?.getTracks().forEach((track) => track.stop());
    } catch {
      // ignore
    }
    this.stream = null;
    this.ready = false;
  }

  stop() {
    this.teardown();
    this.setPhase("closed");
  }
}
