// Screen-share control plane and lightweight shared store.
// Real capture, encoding publication and overlay rendering are owned by the
// Rust/native layer; this module only exchanges state and rectangles.

import { computed, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type ScreenStreamType = "screen" | "window";
export type ScreenAudioMode = "none" | "system" | "app";
export type ScreenQuality = "high" | "low";

export interface ScreenSource {
  id: string;
  title: string;
  kind: "screen" | "window" | string;
  appName?: string | null;
  /** Process owning a window source (for per-app audio). */
  processId?: number | null;
  /** Older/alias field for the same concept. */
  pid?: number | null;
  displayId?: number | null;
  thumbnailDataUrl?: string | null;
  width?: number | null;
  height?: number | null;
  primary?: boolean;
}

export interface ScreenShareAudioOptions {
  mode: ScreenAudioMode;
  appProcessId?: number | null;
  appName?: string | null;
}

export interface ScreenAudioApp {
  processId: number;
  appName: string;
}

export interface ScreenShareOptions {
  fps: number;
  maxWidth: number;
  maxHeight: number;
  captureCursor: boolean;
  audio?: ScreenShareAudioOptions;
}

export interface ScreenShareState {
  active: boolean;
  sharing: boolean;
  sourceId: string | null;
  sourceTitle: string | null;
  sourceName: string | null;
  startedAt: number | null;
  uid: number | null;
  width: number | null;
  height: number | null;
  paused?: boolean;
  switching?: boolean;
  audioMode?: ScreenAudioMode | null;
  audioActive?: boolean | null;
  allowRemoteSnapshot?: boolean;
}

export interface ScreenShareEvent {
  kind: string;
  uid?: number | null;
  streamType?: string | null;
  message?: string | null;
  state?: Partial<ScreenShareState> | null;
  userAccount?: string | null;
  code?: string | null;
  allowSnapshot?: boolean | null;
  paused?: boolean | null;
}

export interface ScreenViewRect {
  viewId: string;
  /** null renders the local preview, a number renders that remote uid. */
  uid: number | null;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  /** Extended sync fields (all optional; older backends ignore them). */
  streamType?: ScreenStreamType;
  /** 1 = fit; native clamps to 1..5. */
  zoom?: number;
  /** Viewport pixel offsets (CSS px); positive moves content right/down. */
  panX?: number;
  panY?: number;
  fullscreen?: boolean;
  /** CSS corner radius of the view, used to clip the native overlay. */
  cornerRadius?: number;
  /** Viewport CSS px rectangles cut out of the native overlay (HTML HUD controls). */
  holes?: number[][];
}

export interface RemoteScreenShare {
  uid: number;
  userAccount: string | null;
  streamType: ScreenStreamType;
  firstFrame: boolean;
  startedAt: number;
  paused: boolean;
  switching: boolean;
  /** Whether the sharer allows viewers to snapshot this share. */
  allowSnapshot: boolean;
  streamTitle: string | null;
}

export interface ScreenViewMetrics {
  uid: number | null;
  local: boolean;
  streamType: ScreenStreamType;
  width: number;
  height: number;
  fps: number;
  bitrateKbps: number;
  rttMs: number | null;
  lossRate: number | null;
  quality: ScreenQuality;
  autoLow: boolean;
}

export interface ScreenMetricsPayload {
  views: ScreenViewMetrics[];
  at: number;
}

export interface ScreenSnapshotResult {
  path: string;
  at: number;
}

export const DEFAULT_SCREEN_OPTIONS: ScreenShareOptions = {
  fps: 15,
  maxWidth: 1920,
  maxHeight: 1080,
  captureCursor: true,
};

export const localShare = ref<ScreenShareState | null>(null);
export const localFirstFrame = ref(false);
export const localStreamType = ref<ScreenStreamType>("screen");
export const remoteShares = ref<Record<number, RemoteScreenShare>>({});
export const shareError = ref<string | null>(null);
export const shareBusy = ref(false);
export const screenMetrics = ref<ScreenMetricsPayload | null>(null);
/** True while voice music mode suppresses screen-share audio (set by voice). */
export const musicModeBlocked = ref(false);

export const isSharing = computed(() => Boolean(localShare.value?.sharing));
export const paused = computed(() => Boolean(localShare.value?.paused));
export const hasActiveShare = computed(
  () => isSharing.value || Object.keys(remoteShares.value).length > 0,
);

const remoteShareList = computed(() =>
  Object.values(remoteShares.value).sort((a, b) => a.startedAt - b.startedAt),
);
export { remoteShareList };

export function isScreenShareSupported(): boolean {
  if (typeof window === "undefined") return false;
  const ua = navigator.userAgent || "";
  const windows = /Windows/i.test(ua) || /^Win/i.test(navigator.platform || "");
  const embedded = "__TAURI_INTERNALS__" in window;
  return embedded && windows && !/Android|iPhone|iPad|iPod/i.test(ua);
}

/** 当前是否跑在 Android 客户端里（只有它需要切横屏看分享）。 */
export function isAndroidRuntime(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android/i.test(navigator.userAgent || "");
}

let lastViewerOrientation: "auto" | "portrait" | "landscape" = "auto";

/**
 * 观看屏幕分享时切换 Android 方向；桌面端静默忽略。
 *
 * 失败不抛：方向只是观看的附加体验，不该打断播放。
 */
export async function applyViewerOrientation(
  mode: "auto" | "portrait" | "landscape",
): Promise<void> {
  if (!isAndroidRuntime()) return;
  if (lastViewerOrientation === mode) return;
  lastViewerOrientation = mode;
  try {
    await invoke("screen_view_orientation", { mode });
  } catch {
    // 忽略：方向切换失败不影响共享画面
  }
}

/** Android 沉浸式全屏（隐藏系统栏）；桌面端由窗口全屏接管，此调用为空操作。 */
export async function applyImmersiveFullscreen(on: boolean): Promise<void> {
  if (!isAndroidRuntime()) return;
  try {
    await invoke("screen_view_fullscreen", { on });
  } catch {
    // 忽略：沉浸式全屏失败不影响共享画面
  }
}

/** Android 系统画中画；桌面端使用独立悬浮窗口，不走这里。 */
export async function enterAndroidPip(): Promise<void> {
  if (!isAndroidRuntime()) return;
  try {
    await invoke("screen_view_pip");
  } catch {
    // 忽略：设备不支持或系统拒绝时不影响共享画面
  }
}

export function screenShareErrorMessage(error: unknown): string {
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
    if (typeof record.error === "string" && record.error.trim()) return record.error.trim();
    if (typeof record.code === "string" && record.code.trim()) {
      return mapShareErrorCode(record.code);
    }
  }
  return "屏幕分享暂时不可用";
}

function mapShareErrorCode(code: string): string {
  switch (code) {
    case "screen_share_unsupported":
      return "当前平台暂不支持屏幕分享";
    case "screen_source_not_found":
      return "所选窗口或屏幕已不存在，请重新选择";
    case "screen_share_no_voice_session":
      return "请先加入语音频道再共享屏幕";
    case "screen_share_already_active":
      return "你已经正在共享屏幕";
    case "screen_share_start_failed":
      return "屏幕分享启动失败，请重试";
    case "screen_share_busy":
      return "屏幕分享正在切换，请稍候";
    case "screen_share_switch_failed":
      return "切换共享来源失败，当前共享未受影响";
    case "screen_share_pause_failed":
      return "暂停共享失败，请稍后重试";
    case "screen_share_resume_failed":
      return "恢复共享失败，请稍后重试";
    case "screen_share_audio_invalid":
      return "所选应用声音不可用，请重新选择声音选项";
    case "screen_share_audio_unavailable":
      return "当前无法共享声音，请检查系统音频设备";
    case "screen_set_quality_failed":
    case "screen_quality_failed":
      return "切换画质失败，请稍后重试";
    case "screen_snapshot_forbidden":
      return "分享者已关闭截图";
    case "screen_snapshot_failed":
      return "截图失败，请稍后重试";
    case "screen_snapshot_unsupported":
      return "当前环境暂不支持截图";
    case "screen_view_not_found":
      return "共享画面尚未就绪，请稍后重试";
    default:
      return "屏幕分享暂时不可用";
  }
}

function normalizeStreamType(value: unknown): ScreenStreamType {
  return value === "window" ? "window" : "screen";
}

function normalizeAudioMode(value: unknown): ScreenAudioMode | null {
  if (value === "none" || value === "system" || value === "app") return value;
  return null;
}

function normalizeQuality(value: unknown): ScreenQuality {
  return value === "low" ? "low" : "high";
}

function normalizeShareOptions(options: Partial<ScreenShareOptions>): ScreenShareOptions {
  const merged: ScreenShareOptions = { ...DEFAULT_SCREEN_OPTIONS, ...options };
  if (merged.audio) {
    const mode = normalizeAudioMode(merged.audio.mode) ?? "none";
    const audio: ScreenShareAudioOptions = { mode };
    if (mode === "app") {
      if (typeof merged.audio.appProcessId === "number" && Number.isFinite(merged.audio.appProcessId)) {
        audio.appProcessId = merged.audio.appProcessId;
      }
      if (typeof merged.audio.appName === "string" && merged.audio.appName.trim()) {
        audio.appName = merged.audio.appName.trim();
      }
    }
    merged.audio = audio;
  }
  return merged;
}

function itemMetaAudioMode(state: Partial<ScreenShareState> | null | undefined): ScreenAudioMode | null | undefined {
  if (!state || !("audioMode" in state)) return undefined;
  return normalizeAudioMode(state.audioMode);
}

function applyLocalState(next: Partial<ScreenShareState> | null | undefined) {
  if (!next) return;
  const previous = localShare.value;
  const audioMode = itemMetaAudioMode(next);
  const merged: ScreenShareState = {
    active: next.active ?? previous?.active ?? false,
    sharing: next.sharing ?? previous?.sharing ?? false,
    sourceId: next.sourceId ?? previous?.sourceId ?? null,
    sourceTitle: next.sourceTitle ?? previous?.sourceTitle ?? null,
    sourceName: next.sourceName ?? previous?.sourceName ?? null,
    startedAt: next.startedAt ?? previous?.startedAt ?? null,
    uid: next.uid ?? previous?.uid ?? null,
    width: next.width ?? previous?.width ?? null,
    height: next.height ?? previous?.height ?? null,
    paused: next.paused ?? previous?.paused ?? false,
    switching: next.switching ?? previous?.switching ?? false,
    audioMode: audioMode === undefined ? (previous?.audioMode ?? null) : audioMode,
    audioActive:
      next.audioActive === undefined ? (previous?.audioActive ?? null) : next.audioActive,
    allowRemoteSnapshot:
      next.allowRemoteSnapshot ?? previous?.allowRemoteSnapshot ?? true,
  };
  localShare.value = merged;
  if (!merged.sharing || merged.paused) {
    // A paused share hides its old picture; readiness is re-armed by the next
    // first-frame after resume (or when a new share starts).
    localFirstFrame.value = false;
  }
  if (merged.sharing && merged.sourceName) {
    localStreamType.value = normalizeStreamType(merged.sourceName);
  }
}

function clearRemotes() {
  remoteShares.value = {};
  localShare.value = null;
  localFirstFrame.value = false;
  shareError.value = null;
  screenMetrics.value = null;
}

function updateRemote(uid: number, patch: Partial<RemoteScreenShare>) {
  const existing = remoteShares.value[uid];
  if (!existing) return;
  remoteShares.value = {
    ...remoteShares.value,
    [uid]: { ...existing, ...patch, uid },
  };
}

function createRemote(uid: number, patch: Partial<RemoteScreenShare> = {}): RemoteScreenShare {
  return {
    uid,
    userAccount: null,
    streamType: "screen",
    firstFrame: false,
    startedAt: Date.now(),
    paused: false,
    switching: false,
    allowSnapshot: true,
    streamTitle: null,
    ...patch,
  };
}

function setRemotePaused(uid: number, nextPaused: boolean, streamType?: string | null) {
  let entry = remoteShares.value[uid];
  if (!entry) {
    entry = createRemote(uid, {
      paused: nextPaused,
      streamType: normalizeStreamType(streamType),
    });
  }
  remoteShares.value = {
    ...remoteShares.value,
    [uid]: {
      ...entry,
      streamType: streamType ? normalizeStreamType(streamType) : entry.streamType,
      paused: nextPaused,
      // Paused shares hide their old picture; resume waits for a fresh frame.
      firstFrame: false,
      switching: nextPaused ? entry.switching : false,
    },
  };
}

function applyRemoteSwitching(uid: number, switching: boolean, streamType?: string | null) {
  let entry = remoteShares.value[uid];
  if (!entry) {
    if (!switching) return;
    entry = createRemote(uid, { streamType: normalizeStreamType(streamType) });
  }
  remoteShares.value = {
    ...remoteShares.value,
    [uid]: {
      ...entry,
      streamType: streamType ? normalizeStreamType(streamType) : entry.streamType,
      switching,
    },
  };
}

function applyRemotePublished(payload: ScreenShareEvent) {
  const uid = payload.uid ?? 0;
  if (uid <= 0) return;
  const existing = remoteShares.value[uid];
  if (existing) {
    const next: RemoteScreenShare = {
      ...existing,
      userAccount: payload.userAccount ?? existing.userAccount,
      streamType: payload.streamType
        ? normalizeStreamType(payload.streamType)
        : existing.streamType,
      allowSnapshot: payload.allowSnapshot ?? existing.allowSnapshot,
    };
    if (!existing.firstFrame) {
      // A re-published generation starts waiting for a fresh first frame;
      // keep an already-known paused state so a late-join pause is not lost.
      next.firstFrame = false;
      next.paused = existing.paused;
      next.switching = false;
    }
    remoteShares.value = { ...remoteShares.value, [uid]: next };
  } else {
    remoteShares.value = {
      ...remoteShares.value,
      [uid]: createRemote(uid, {
        userAccount: payload.userAccount ?? null,
        streamType: normalizeStreamType(payload.streamType),
        allowSnapshot: payload.allowSnapshot ?? true,
      }),
    };
  }
}

function handleScreenEvent(payload: ScreenShareEvent) {
  if (!payload || typeof payload !== "object") return;
  switch (payload.kind) {
    case "state":
    case "local-state": {
      const uid = payload.uid ?? payload.state?.uid ?? 0;
      if (uid && uid > 0) {
        applyRemoteStateEvent(uid, payload, undefined);
      } else {
        applyLocalState(payload.state);
      }
      break;
    }
    case "paused":
    case "resumed": {
      const nextPaused = payload.kind === "paused";
      const uid = payload.uid ?? payload.state?.uid ?? 0;
      if (uid && uid > 0) {
        setRemotePaused(uid, nextPaused, payload.streamType);
      } else {
        applyLocalState(payload.state ?? { paused: nextPaused });
      }
      break;
    }
    case "switching":
    case "switched": {
      const switching = payload.kind === "switching";
      const uid = payload.uid ?? payload.state?.uid ?? 0;
      if (uid && uid > 0) {
        applyRemoteSwitching(uid, switching, payload.streamType);
      } else if (payload.state) {
        applyLocalState({ ...payload.state, switching });
      } else {
        applyLocalState({ switching });
      }
      break;
    }
    case "snapshot-permission": {
      const uid = payload.uid ?? 0;
      const allowed = payload.allowSnapshot ?? true;
      if (uid && uid > 0) {
        updateRemote(uid, { allowSnapshot: allowed });
      } else {
        applyLocalState({ allowRemoteSnapshot: allowed });
      }
      break;
    }
    case "capture-state": {
      if (payload.state) applyLocalState(payload.state);
      if (payload.message && !payload.state?.sharing) {
        shareError.value = payload.message;
      }
      break;
    }
    case "first-frame": {
      if (payload.uid && payload.uid > 0) {
        // The remote first-frame event can beat the publish event; create the
        // entry optimistically instead of dropping the readiness signal.
        const existing = remoteShares.value[payload.uid];
        const entry = existing ?? createRemote(payload.uid);
        remoteShares.value = {
          ...remoteShares.value,
          [payload.uid]: {
            ...entry,
            userAccount: payload.userAccount ?? entry.userAccount,
            streamType: payload.streamType
              ? normalizeStreamType(payload.streamType)
              : entry.streamType,
            firstFrame: true,
            paused: false,
            switching: false,
          },
        };
      } else {
        localFirstFrame.value = true;
      }
      break;
    }
    case "published": {
      applyRemotePublished(payload);
      break;
    }
    case "unpublished": {
      const uid = payload.uid ?? 0;
      if (uid > 0 && remoteShares.value[uid]) {
        const next = { ...remoteShares.value };
        delete next[uid];
        remoteShares.value = next;
        if (Object.keys(next).length === 0) screenMetrics.value = null;
      } else if (uid === 0) {
        applyLocalState({
          sharing: false,
          active: false,
          sourceId: null,
          sourceTitle: null,
          sourceName: null,
          paused: false,
          switching: false,
          audioActive: false,
        });
        if (Object.keys(remoteShares.value).length === 0) screenMetrics.value = null;
      }
      break;
    }
    case "error": {
      const message = payload.message || mapShareErrorCode(payload.code ?? "");
      shareError.value = message;
      break;
    }
    default: {
      // Unknown kinds carrying a state are still applied; remote state events
      // are forwarded by uid when present.
      if (payload.state) {
        const uid = payload.uid ?? payload.state.uid ?? 0;
        if (uid && uid > 0) applyRemoteStateEvent(uid, payload, undefined);
        else applyLocalState(payload.state);
      }
      break;
    }
  }
}

function applyRemoteStateEvent(
  uid: number,
  payload: ScreenShareEvent,
  explicitPaused: boolean | undefined,
) {
  const state = payload.state ?? null;
  if (state?.sharing === false || state?.active === false) {
    if (remoteShares.value[uid]) {
      const next = { ...remoteShares.value };
      delete next[uid];
      remoteShares.value = next;
      if (Object.keys(next).length === 0) screenMetrics.value = null;
    }
    return;
  }
  const existing = remoteShares.value[uid];
  const paused = explicitPaused ?? state?.paused ?? payload.paused ?? existing?.paused ?? false;
  const switching = state?.switching ?? existing?.switching ?? false;
  const streamType = payload.streamType ?? existing?.streamType ?? "screen";
  if (!existing && !state && explicitPaused === undefined) return;
  const base = existing ?? createRemote(uid, { streamType: normalizeStreamType(streamType) });
  remoteShares.value = {
    ...remoteShares.value,
    [uid]: {
      ...base,
      userAccount: payload.userAccount ?? base.userAccount,
      streamType: normalizeStreamType(streamType),
      paused,
      switching,
      firstFrame: paused || switching ? false : base.firstFrame,
      allowSnapshot: payload.allowSnapshot ?? base.allowSnapshot,
      streamTitle: state?.sourceTitle ?? base.streamTitle,
    },
  };
}

export function normalizeScreenMetrics(raw: unknown): ScreenMetricsPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const rawViews = Array.isArray(record.views) ? record.views : [];
  const views: ScreenViewMetrics[] = [];
  for (const item of rawViews) {
    if (!item || typeof item !== "object") continue;
    const view = item as Record<string, unknown>;
    const uid = typeof view.uid === "number" && Number.isFinite(view.uid) ? view.uid : null;
    const num = (value: unknown) =>
      typeof value === "number" && Number.isFinite(value) ? value : 0;
    views.push({
      uid,
      local: Boolean(view.local) || uid == null,
      streamType: normalizeStreamType(view.streamType),
      width: num(view.width),
      height: num(view.height),
      fps: num(view.fps),
      bitrateKbps: num(view.bitrateKbps),
      rttMs: typeof view.rttMs === "number" && Number.isFinite(view.rttMs) ? view.rttMs : null,
      lossRate:
        typeof view.lossRate === "number" && Number.isFinite(view.lossRate) ? view.lossRate : null,
      quality: normalizeQuality(view.quality),
      autoLow: Boolean(view.autoLow),
    });
  }
  return {
    views,
    at: typeof record.at === "number" && Number.isFinite(record.at) ? record.at : Date.now(),
  };
}

let eventUnlisten: (() => void) | null = null;
let metricsUnlisten: (() => void) | null = null;
let initPromise: Promise<void> | null = null;

export function initScreenShare(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    try {
      eventUnlisten = await listen<ScreenShareEvent>("screen-event", (event) => {
        handleScreenEvent(event.payload);
      });
    } catch {
      eventUnlisten = null;
    }
    try {
      metricsUnlisten = await listen<ScreenMetricsPayload>("screen-metrics", (event) => {
        const next = normalizeScreenMetrics(event.payload);
        if (next) screenMetrics.value = next;
      });
    } catch {
      metricsUnlisten = null;
    }
  })();
  return initPromise;
}

export function disposeScreenShare() {
  eventUnlisten?.();
  eventUnlisten = null;
  metricsUnlisten?.();
  metricsUnlisten = null;
  initPromise = null;
}

export async function listScreenSources(): Promise<ScreenSource[]> {
  const sources = await invoke<ScreenSource[]>("screen_sources");
  return (Array.isArray(sources) ? sources : []).map((source) => ({
    ...source,
    kind: source.kind === "window" ? "window" : "screen",
  }));
}

/** Apps that can provide per-app audio (best effort; empty when unavailable). */
export async function listScreenAudioApps(): Promise<ScreenAudioApp[]> {
  try {
    const raw = await invoke<unknown>("screen_audio_apps");
    const list = Array.isArray(raw) ? raw : [];
    const out: ScreenAudioApp[] = [];
    for (const item of list as Array<Record<string, unknown>>) {
      const processId = Number(item?.processId ?? item?.appProcessId ?? item?.pid);
      const appName = String(item?.appName ?? item?.name ?? "").trim();
      if (Number.isFinite(processId) && processId > 0 && appName && !out.some((a) => a.processId === processId)) {
        out.push({ processId, appName });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function refreshScreenShareState(): Promise<ScreenShareState | null> {
  try {
    const next = await invoke<ScreenShareState | null>("screen_share_state");
    if (next && (next.active || next.sharing)) {
      // A full state snapshot: normalize new optional fields so a stale local
      // flag never survives a refresh.
      applyLocalState({
        paused: false,
        switching: false,
        allowRemoteSnapshot: true,
        ...next,
      });
    } else {
      localShare.value = next ?? null;
      localFirstFrame.value = false;
    }
    return next;
  } catch {
    return null;
  }
}

export async function refreshScreenMetrics(): Promise<ScreenMetricsPayload | null> {
  try {
    const raw = await invoke<ScreenMetricsPayload>("screen_metrics_get");
    const next = normalizeScreenMetrics(raw);
    if (next) screenMetrics.value = next;
    return next;
  } catch {
    return null;
  }
}

export async function startScreenShare(
  sourceId: string,
  options: Partial<ScreenShareOptions> = {},
): Promise<ScreenShareState> {
  if (shareBusy.value) throw new Error("屏幕分享正在切换，请稍候");
  shareBusy.value = true;
  shareError.value = null;
  // 先清首帧标记：screen_share_start 期间 Rust 可能已经补发 first-frame 事件，
  // 若在 await 之后才重置会把刚收到的首帧覆盖掉。
  localFirstFrame.value = false;
  try {
    const state = await invoke<ScreenShareState>("screen_share_start", {
      sourceId,
      options: normalizeShareOptions(options),
    });
    localShare.value = {
      paused: false,
      switching: false,
      audioMode: options.audio?.mode ?? null,
      allowRemoteSnapshot: true,
      ...state,
    };
    if (state?.sourceName) localStreamType.value = normalizeStreamType(state.sourceName);
    return state;
  } catch (error) {
    shareError.value = screenShareErrorMessage(error);
    throw error;
  } finally {
    shareBusy.value = false;
  }
}

export async function stopScreenShare(): Promise<void> {
  if (shareBusy.value) return;
  shareBusy.value = true;
  try {
    await invoke<void>("screen_share_stop");
  } catch {
    // 即使停止指令失败，也以 Rust 状态为准刷新
  } finally {
    shareBusy.value = false;
  }
  try {
    const next = await invoke<ScreenShareState | null>("screen_share_state");
    localShare.value = next && (next.active || next.sharing) ? { paused: false, switching: false, ...next } : null;
  } catch {
    localShare.value = null;
  }
  localFirstFrame.value = false;
  if (Object.keys(remoteShares.value).length === 0) screenMetrics.value = null;
}

export async function pauseScreenShare(): Promise<void> {
  if (shareBusy.value) throw new Error("屏幕分享正在切换，请稍候");
  if (!localShare.value?.sharing) return;
  shareBusy.value = true;
  shareError.value = null;
  try {
    await invoke<{ ok?: boolean }>("screen_share_pause");
    applyLocalState({ paused: true });
  } catch (error) {
    shareError.value = screenShareErrorMessage(error);
    throw error;
  } finally {
    shareBusy.value = false;
  }
}

export async function resumeScreenShare(): Promise<void> {
  if (shareBusy.value) throw new Error("屏幕分享正在切换，请稍候");
  if (!localShare.value?.sharing) return;
  shareBusy.value = true;
  shareError.value = null;
  try {
    await invoke<{ ok?: boolean }>("screen_share_resume");
    // localFirstFrame stays false until the fresh first-frame after resume.
    applyLocalState({ paused: false });
  } catch (error) {
    shareError.value = screenShareErrorMessage(error);
    throw error;
  } finally {
    shareBusy.value = false;
  }
}

export async function switchScreenShare(
  sourceId: string,
  options: Partial<ScreenShareOptions> = {},
): Promise<void> {
  if (shareBusy.value) throw new Error("屏幕分享正在切换，请稍候");
  if (!localShare.value?.sharing) throw new Error("当前没有正在进行的屏幕共享");
  const previous = localShare.value;
  shareBusy.value = true;
  shareError.value = null;
  // Keep the old share (and its preview) until the native switch succeeds.
  applyLocalState({ switching: true });
  try {
    const cmd: Record<string, unknown> = { sourceId };
    // Contract: omitted options keep the old fps/size/cursor/audio settings.
    if (options && Object.keys(options).length > 0) cmd.options = normalizeShareOptions(options);
    await invoke<{ ok?: boolean }>("screen_share_switch_source", cmd);
    // `switched` + `state` events carry the new source; only clear the flag.
    applyLocalState({ switching: false });
    if (options.audio) {
      const mode = normalizeAudioMode(options.audio.mode) ?? "none";
      applyLocalState({
        audioMode: mode,
        audioActive: mode === "none" ? false : (localShare.value?.audioActive ?? true),
      });
    }
  } catch (error) {
    shareError.value = screenShareErrorMessage(error);
    applyLocalState({ switching: false });
    // Old share must remain untouched; restore the snapshot if a partial
    // event had altered it while the switch was failing.
    if (!localShare.value) localShare.value = previous;
    throw error;
  } finally {
    shareBusy.value = false;
  }
}

export async function suppressScreenShareAudio(suppressed: boolean): Promise<void> {
  musicModeBlocked.value = suppressed;
  if (localShare.value) {
    localShare.value = {
      ...localShare.value,
      audioActive: suppressed
        ? false
        : localShare.value.audioMode === "system" || localShare.value.audioMode === "app",
    };
  }
  try {
    await invoke<{ ok?: boolean }>("screen_share_audio_suppress", { suppressed });
  } catch {
    // Tolerate backends where screen audio is not available yet.
  }
}

export async function setSnapshotAllowed(allowed: boolean): Promise<void> {
  try {
    await invoke<{ ok?: boolean }>("screen_share_set_snapshot_allowed", { allowed });
    applyLocalState({ allowRemoteSnapshot: allowed });
  } catch (error) {
    throw new Error(screenShareErrorMessage(error));
  }
}

export async function snapshotScreenView(
  viewId: string,
  label?: string | null,
): Promise<ScreenSnapshotResult> {
  const args: Record<string, unknown> = { viewId };
  if (label && label.trim()) args.label = label.trim();
  const result = await invoke<ScreenSnapshotResult>("screen_snapshot", args);
  if (!result || typeof result.path !== "string" || !result.path.trim()) {
    throw new Error("截图失败，请稍后重试");
  }
  return result;
}

export async function snapshotReveal(path: string): Promise<void> {
  await invoke<{ ok?: boolean }>("screen_snapshot_reveal", { path });
}

export async function setRemoteQuality(uid: number, quality: ScreenQuality): Promise<void> {
  await invoke<{ ok?: boolean }>("screen_set_remote_quality", {
    uid,
    quality: quality === "low" ? "low" : "high",
  });
}

export async function syncScreenView(rect: ScreenViewRect): Promise<void> {
  try {
    await invoke<void>("screen_view_sync", {
      viewId: rect.viewId,
      uid: rect.uid,
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      visible: rect.visible,
      streamType: rect.streamType,
      zoom: rect.zoom ?? 1,
      panX: Math.round(rect.panX ?? 0),
      panY: Math.round(rect.panY ?? 0),
      fullscreen: Boolean(rect.fullscreen),
      cornerRadius: Math.round(rect.cornerRadius ?? 0),
      holes: (rect.holes ?? []).map((hole) => [
        Math.round(hole[0] ?? 0),
        Math.round(hole[1] ?? 0),
        Math.round(hole[2] ?? 0),
        Math.round(hole[3] ?? 0),
      ]),
    });
  } catch {
    // 视图同步失败不影响语音与共享本身
  }
}

export async function clearScreenView(viewId: string): Promise<void> {
  try {
    await invoke<void>("screen_view_clear", { viewId });
  } catch {
    // ignore
  }
}

export function resetScreenShare(): void {
  clearRemotes();
}

export { handleScreenEvent };

export function useScreenShare() {
  return {
    supported: isScreenShareSupported,
    localShare,
    localFirstFrame,
    localStreamType,
    remoteShares,
    remoteShareList,
    shareError,
    shareBusy,
    screenMetrics,
    musicModeBlocked,
    isSharing,
    paused,
    hasActiveShare,
    initScreenShare,
    disposeScreenShare,
    refreshScreenShareState,
    refreshScreenMetrics,
    startScreenShare,
    stopScreenShare,
    pauseScreenShare,
    resumeScreenShare,
    switchScreenShare,
    suppressScreenShareAudio,
    setSnapshotAllowed,
    snapshotScreenView,
    snapshotReveal,
    setRemoteQuality,
    listScreenSources,
    listScreenAudioApps,
    syncScreenView,
    clearScreenView,
    resetScreenShare,
  };
}
