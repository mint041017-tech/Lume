// 语音会话的控制面封装。只传状态与指令，实时音频由 Rust/原生层处理。

import { invoke } from "@tauri-apps/api/core";

export interface VoiceJoinInfo {
  channelId: string;
  groupId: string;
  channelName: string;
  account: string;
  uid: number | null;
  muted: boolean;
  expiresAt: number;
}

export type VoiceConnection = "connecting" | "connected" | "reconnecting" | "failed";

export interface VoiceParticipantView {
  uid: number;
  label: string;
  volume: number;
  speaking: boolean;
  isSelf: boolean;
}

export interface VoiceEventPayload {
  kind: string;
  code: number;
  reason: number;
  elapsedMs: number;
  uid: number;
  channel: string | null;
  userAccount: string | null;
  message: string | null;
  channelId: string | null;
  expiresAt: number | null;
}

export const voice = {
  join: (channelId: string, groupId: string, channelName: string, groupName?: string) =>
    invoke<VoiceJoinInfo>("voice_join", {
      channelId,
      groupId,
      channelName,
      groupName: groupName ?? null,
    }),
  leave: () => invoke<void>("voice_leave"),
  setMuted: (muted: boolean) => invoke<void>("voice_set_muted", { muted }),
  current: () => invoke<VoiceJoinInfo | null>("voice_current"),
};
