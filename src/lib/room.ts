// Lume 房间核心协议（无账号、无群组）：房间、信令、语音、身份。
// 所有请求与媒体都由 Rust 侧完成，这里只做 typed invoke 封装和事件监听。

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  arch: string;
  debug: boolean;
}

export interface AgoraCredentialInfo {
  credential: "primary" | "backup" | string;
  appId: string;
}

export interface AppConfig {
  ok: boolean;
  product: string;
  stunServers: string[];
  agoraCredentials: AgoraCredentialInfo[];
}

export interface LocalIdentity {
  userId: string;
  name: string;
}

export interface RoomCreated {
  ok: boolean;
  code: string;
  createdAt?: number | null;
}

export interface PeerInfo {
  userId: string;
  name: string;
  role: "app" | "viewer" | string;
  joinedAt: number;
}

export interface ShareInfo {
  active: boolean;
  shareId?: string | null;
  sharerId: string | null;
  sharerName: string | null;
  mode: "p2p" | "agora" | string;
  sourceName?: string | null;
  agoraUid?: number | null;
  paused?: boolean;
  updatedAt: number;
}

export interface RoomStatus {
  ok: boolean;
  code: string;
  createdAt?: number | null;
  peers: PeerInfo[];
  shares?: ShareInfo[] | null;
}

export interface RoomToken {
  ok: boolean;
  appId: string;
  credential: string;
  token: string;
  channelName: string;
  userAccount: string;
  role: string;
  issuedAt: number;
  expiresAt: number;
}

export interface VoiceJoinInfo {
  roomCode: string;
  appId: string;
  credential: string;
  channelName: string;
  account: string;
  uid: number | null;
  muted: boolean;
  expiresAt: number;
}

export interface VoiceEventPayload {
  kind: string;
  code: number;
  reason: number;
  elapsedMs: number;
  uid: number;
  channel?: string | null;
  userAccount?: string | null;
  message?: string | null;
  roomCode?: string | null;
  expiresAt?: number | null;
  credential?: string | null;
  appId?: string | null;
}

export interface WsStatus {
  status: "connecting" | "open" | "closed" | string;
  detail?: string | null;
}

export interface VoiceCredentialEvent {
  credential: string;
  appId: string;
  roomCode: string;
}

export interface ScreenAudioApp {
  processId: number;
  appName: string;
}

export interface VoiceMusicStatus {
  active: boolean;
  kind?: "system" | "app" | string | null;
  label?: string | null;
  processId?: number | null;
  appName?: string | null;
}

export interface VoiceMusicEvent {
  active: boolean;
  kind?: string | null;
  label?: string | null;
  processId?: number | null;
  appName?: string | null;
  message?: string | null;
}

/** 服务端房间 WebSocket 下行消息。 */
export type RoomEvent =
  | { type: "welcome"; self: PeerInfo; room: { code: string; createdAt: number } }
  | { type: "room-state"; peers: PeerInfo[]; shares?: ShareInfo[] }
  | { type: "peer-joined"; peer: PeerInfo }
  | { type: "peer-updated"; peer: PeerInfo }
  | { type: "peer-left"; userId: string }
  | { type: "share-state"; shares?: ShareInfo[] }
  | { type: "signal"; from: string; fromName: string; fromRole: string; data: P2PSignalData }
  | { type: "signal-error"; to: string; reason: string }
  | { type: "pong"; t: number };

export interface P2PSignalData {
  kind: "offer" | "answer" | "ice" | "fallback-needed" | "error" | string;
  shareId?: string;
  sdp?: string;
  candidate?: RTCIceCandidateInit | null;
  session?: number;
  message?: string;
}

export interface P2POutboundData {
  kind: "offer" | "answer" | "ice" | "fallback-needed" | "error";
  shareId?: string;
  sdp?: string;
  candidate?: RTCIceCandidateInit | null;
  session?: number;
  message?: string;
}

/* ------------------------------ 基础调用 ------------------------------ */

export const api = {
  appInfo: () => invoke<AppInfo>("app_info"),
  apiBaseUrl: () => invoke<string>("api_base_url"),
  appConfig: () => invoke<AppConfig>("app_config"),
  identityGet: () => invoke<LocalIdentity>("identity_get"),
  identitySetName: (name: string) => invoke<LocalIdentity>("identity_set_name", { name }),
  roomCreate: (code: string) => invoke<RoomCreated>("room_create", { code }),
  roomGet: (code: string) => invoke<RoomStatus>("room_get", { code }),

  wsConnect: (args: { code: string; userId: string; name: string; role: string }) =>
    invoke<void>("ws_connect", args),
  wsDisconnect: () => invoke<void>("ws_disconnect"),
  wsSend: (payload: Record<string, unknown>) => invoke<void>("room_ws_send", { payload }),

  roomToken: (code: string, userId: string, role: string, credential?: string) =>
    invoke<RoomToken>("room_token", {
      code,
      userId,
      role,
      credential: credential ?? null,
    }),

  voiceJoin: (code: string, userId: string, credential?: string) =>
    invoke<VoiceJoinInfo>("voice_join", {
      code,
      userId,
      credential: credential ?? null,
    }),
  voiceLeave: () => invoke<void>("voice_leave"),
  voiceSetMuted: (muted: boolean) => invoke<unknown>("voice_set_muted", { muted }),
  voiceSetMicVolume: (volume: number) => invoke<unknown>("voice_set_mic_volume", { volume }),
  voiceSetSpeakerVolume: (volume: number) =>
    invoke<unknown>("voice_set_speaker_volume", { volume }),
  voiceSetUserVolume: (uid: number, volume: number) =>
    invoke<unknown>("voice_set_user_volume", { uid, volume }),
  voiceCurrent: () => invoke<VoiceJoinInfo | null>("voice_current"),

  voiceMusicApps: () => invoke<ScreenAudioApp[]>("voice_music_apps"),
  voiceMusicStatus: () => invoke<VoiceMusicStatus>("voice_music_status"),
  voiceMusicStart: (args: { kind: "system" | "app"; processId?: number | null; appName?: string | null }) =>
    invoke<VoiceMusicStatus>("voice_music_start", {
      kind: args.kind,
      processId: args.processId ?? null,
      appName: args.appName ?? null,
    }),
  voiceMusicStop: () => invoke<unknown>("voice_music_stop"),
};

/* ------------------------------ 事件订阅 ------------------------------ */

export interface RoomEventHandlers {
  onRoomEvent?: (event: RoomEvent) => void;
  onWsStatus?: (status: WsStatus) => void;
  onVoiceEvent?: (event: VoiceEventPayload) => void;
  onVoiceCredential?: (event: VoiceCredentialEvent) => void;
  onVoiceMusic?: (event: VoiceMusicEvent) => void;
}

export async function listenRoomEvents(handlers: RoomEventHandlers): Promise<UnlistenFn> {
  const unlisteners: UnlistenFn[] = [];
  try {
    unlisteners.push(
      await listen<RoomEvent>("room-event", (event) => handlers.onRoomEvent?.(event.payload)),
    );
  } catch {
    // ignore
  }
  try {
    unlisteners.push(
      await listen<WsStatus>("ws-status", (event) => handlers.onWsStatus?.(event.payload)),
    );
  } catch {
    // ignore
  }
  try {
    unlisteners.push(
      await listen<VoiceEventPayload>("voice-event", (event) =>
        handlers.onVoiceEvent?.(event.payload),
      ),
    );
  } catch {
    // ignore
  }
  try {
    unlisteners.push(
      await listen<VoiceCredentialEvent>("voice-credential", (event) =>
        handlers.onVoiceCredential?.(event.payload),
      ),
    );
  } catch {
    // ignore
  }
  try {
    unlisteners.push(
      await listen<VoiceMusicEvent>("voice-music-event", (event) =>
        handlers.onVoiceMusic?.(event.payload),
      ),
    );
  } catch {
    // ignore
  }
  return () => {
    for (const fn of unlisteners) {
      try {
        fn();
      } catch {
        // ignore
      }
    }
  };
}

/* ------------------------------ 工具函数 ------------------------------ */

export function errorMessage(error: unknown, fallback = "操作失败，请稍后重试"): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record.error === "string" && record.error.trim()) return record.error.trim();
    if (record.error && typeof record.error === "object") {
      const nested = record.error as Record<string, unknown>;
      if (typeof nested.message === "string" && nested.message.trim()) {
        return nested.message.trim();
      }
    }
  }
  return fallback;
}

export function sendSignal(to: string, data: P2POutboundData): Promise<void> {
  return api.wsSend({ type: "signal", to, data });
}

export function sendShareStart(
  mode: "p2p" | "agora",
  sourceName?: string,
  shareId?: string,
  agoraUid?: number | null,
): Promise<void> {
  return api.wsSend({
    type: "share-start",
    mode,
    ...(shareId ? { shareId } : {}),
    ...(sourceName ? { sourceName: sourceName.slice(0, 120) } : {}),
    ...(mode === "agora" && typeof agoraUid === "number" && agoraUid > 0 ? { agoraUid } : {}),
  });
}

export function sendShareStop(shareId?: string): Promise<void> {
  return api.wsSend({ type: "share-stop", ...(shareId ? { shareId } : {}) });
}

export function sendSharePause(shareId: string, paused: boolean): Promise<void> {
  return api.wsSend({ type: "share-pause", shareId, paused });
}

export function sendRename(name: string): Promise<void> {
  return api.wsSend({ type: "rename", name });
}
