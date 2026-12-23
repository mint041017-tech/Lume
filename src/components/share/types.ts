import type { ScreenAudioMode, ScreenStreamType } from "../../lib/screenShare";

/** UI model of one share rendered by ShareStage (local preview or a remote). */
export interface StageShare {
  /** Stable identity: "local" or `remote-${uid}`. */
  key: string;
  /** Native view id: "local-preview" or `remote-${uid}`. */
  viewId: string;
  uid: number | null;
  /** Sharer display name. */
  label: string;
  /** Source title (local source title, or a nice fallback for remotes). */
  sourceTitle: string;
  kind: ScreenStreamType;
  self: boolean;
  ready: boolean;
  paused: boolean;
  switching: boolean;
  audioMode: ScreenAudioMode | null;
  audioActive: boolean | null;
  allowSnapshot: boolean;
  startedAt: number | null;
  width?: number | null;
  height?: number | null;
}

export interface ZoomState {
  zoom: number;
  panX: number;
  panY: number;
}
