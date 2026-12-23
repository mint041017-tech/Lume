<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import Icon from "./Icon.vue";
import P2PSourceDialog from "./P2PSourceDialog.vue";
import ScreenShareDialog from "./ScreenShareDialog.vue";
import ShareStage from "./share/ShareStage.vue";
import type { StageShare } from "./share/types";
import {
  api,
  errorMessage,
  listenRoomEvents,
  sendSharePause,
  sendShareStart,
  sendShareStop,
  sendSignal,
  type AppConfig,
  type LocalIdentity,
  type PeerInfo,
  type P2POutboundData,
  type RoomEvent,
  type ScreenAudioApp,
  type ShareInfo,
  type VoiceEventPayload,
  type VoiceJoinInfo,
  type VoiceMusicStatus,
  type WsStatus,
} from "../lib/room";
import {
  P2PShareReceiver,
  P2PShareSender,
  isP2PCaptureSupported,
  type ReceiverPhase,
  type P2PSourceInfo,
} from "../lib/p2pShare";
import {
  DEFAULT_SCREEN_OPTIONS,
  isAndroidRuntime,
  enterAndroidPip,
  isSharing as agoraSharing,
  isScreenShareSupported,
  listScreenSources,
  localFirstFrame,
  localShare,
  localStreamType,
  remoteShareList,
  screenShareErrorMessage,
  shareBusy as agoraShareBusy,
  startScreenShare,
  stopScreenShare,
  switchScreenShare,
  type ScreenShareOptions,
} from "../lib/screenShare";
import { toast, type ToastTone } from "../lib/toast";
import { useTheme } from "../lib/theme";

const props = defineProps<{
  roomCode: string;
  identity: LocalIdentity;
  config: AppConfig | null;
  apiBaseUrl: string;
}>();

const emit = defineEmits<{ (e: "leave"): void }>();

const { theme, toggleTheme } = useTheme();

/* ------------------------------ 基础状态 ------------------------------ */

const wsStatus = ref<"connecting" | "open" | "closed">("connecting");
const selfId = computed(() => props.identity.userId);
const peers = ref<PeerInfo[]>([]);
const shares = ref<ShareInfo[]>([]);

const stunServers = computed(() => props.config?.stunServers ?? []);
const memberNames = computed(() => {
  const map = new Map<string, string>();
  for (const peer of peers.value) map.set(peer.userId, peer.name);
  return map;
});

const sortedPeers = computed(() =>
  [...peers.value].sort((a, b) => {
    if (a.userId === selfId.value) return -1;
    if (b.userId === selfId.value) return 1;
    return a.joinedAt - b.joinedAt;
  }),
);

function initial(name: string): string {
  return (name.trim()[0] ?? "?").toUpperCase();
}

function peerName(userId: string | null): string {
  if (!userId) return "";
  return memberNames.value.get(userId) ?? "";
}

/* ------------------------------ 提示（toast 弱提示） ------------------------------ */

function notify(text: string, tone: ToastTone = "info", ms = 4000) {
  toast(text, tone, ms);
}

/* ------------------------------ 房间事件 ------------------------------ */

let unlisten: (() => void) | null = null;

function handleRoomEvent(event: RoomEvent) {
  switch (event.type) {
    case "welcome":
      break;
    case "room-state":
      peers.value = event.peers;
      applyShares(event.shares);
      break;
    case "peer-joined":
      peers.value = [...peers.value.filter((p) => p.userId !== event.peer.userId), event.peer];
      break;
    case "peer-updated":
      peers.value = peers.value.map((p) => (p.userId === event.peer.userId ? event.peer : p));
      break;
    case "peer-left":
      peers.value = peers.value.filter((p) => p.userId !== event.userId);
      break;
    case "share-state":
      applyShares(event.shares);
      break;
    case "signal": {
      // 多路分享：把信令分发给所有匹配 shareId 的发送端。
      for (const sender of senders.value) {
        if (!event.data.shareId || sender.shareId === event.data.shareId) {
          sender.handleSignal(event.from, event.data);
        }
      }
      if (event.data.kind === "fallback-needed") {
        void handleAgoraFallbackRequest(event.from, event.data.shareId);
      }
      for (const [key, receiver] of receiverByKey) {
        const entry = remoteP2p.value.find((item) => item.key === key);
        if (
          entry &&
          entry.sharerId === event.from &&
          (!event.data.shareId || event.data.shareId === entry.shareId)
        ) {
          void receiver.handleSignal(event.from, event.data);
        }
      }
      break;
    }
    case "signal-error":
      notify("信令发送失败，对方可能已离开房间", "warn", 3500);
      break;
    case "pong":
      break;
    default:
      break;
  }
}


function applyShares(list: ShareInfo[] | undefined | null) {
  const source = Array.isArray(list) ? list : [];
  shares.value = source.filter((item) => item && item.active && item.sharerId);
}

function handleWsStatus(payload: WsStatus) {
  const prev = wsStatus.value;
  const status = payload.status;
  if (status === "open") {
    wsStatus.value = "open";
    if (prev === "closed") {
      notify("信令已重新连接", "ok", 2500);
      void refreshStatus();
      void reannounceShares();
    }
  } else if (status === "closed") {
    wsStatus.value = "closed";
    if (prev === "open") notify("信令连接断开，正在重连…", "warn", 4000);
  } else if (status === "connecting") {
    wsStatus.value = "connecting";
  }
}

async function refreshStatus() {
  try {
    const status = await api.roomGet(props.roomCode);
    peers.value = status.peers;
    applyShares(status.shares);
  } catch {
    // ignore
  }
}

async function connectWs() {
  wsStatus.value = "connecting";
  try {
    await api.wsConnect({
      code: props.roomCode,
      userId: props.identity.userId,
      name: props.identity.name,
      role: "app",
    });
  } catch (err) {
    wsStatus.value = "closed";
    notify(errorMessage(err, "连接房间信令失败"), "bad");
  }
}

async function reconnectWs() {
  if (wsStatus.value === "connecting") return;
  try {
    await api.wsDisconnect();
  } catch {
    // ignore
  }
  await connectWs();
}

/* ------------------------------ 语音 ------------------------------ */

const voice = ref<VoiceJoinInfo | null>(null);
const voiceBusy = ref(false);
const voiceError = ref<string | null>(null);
const muted = ref(false);
let leaving = false;

type NoiseMode = "off" | "balanced" | "aggressive";
const NOISE_MODES: ReadonlyArray<{ key: NoiseMode; label: string }> = [
  { key: "off", label: "关闭" },
  { key: "balanced", label: "均衡" },
  { key: "aggressive", label: "强力" },
];
const noiseMode = ref<NoiseMode>("balanced");
const noiseBusy = ref(false);
const micVolume = ref(100);
const speakerVolume = ref(100);
const speakerMuted = ref(false);
const speakerLastVolume = ref(100);
const recording = ref(false);
const recordingBusy = ref(false);

type VoicePop = "mic" | "speaker" | "noise" | "music";
const openPop = ref<VoicePop | null>(null);
const popPlacement = ref<"top" | "bottom">("top");
const popStyle = ref<Record<string, string>>({});
let popHideTimer: number | null = null;
/** Android WebView 没有 hover：按钮改为“先点开浮层，再点执行动作”。 */
const touchPopMode = isAndroidRuntime();

const music = ref<VoiceMusicStatus | null>(null);
const musicApps = ref<ScreenAudioApp[]>([]);
const musicAppsLoading = ref(false);
const musicBusy = ref(false);

const voiceUidByAccount = ref<Record<string, number>>({});
const peerVolumes = ref<Record<string, number>>({});
const peerMenu = ref<{ userId: string; name: string; x: number; y: number; volume: number } | null>(null);

const credentialLabel = computed(() => {
  const credential = voice.value?.credential;
  if (credential === "backup") return "备用声网";
  if (credential === "primary") return "主用声网";
  return "声网";
});

const voiceStatusText = computed(() => {
  if (voiceBusy.value) return voice.value ? "正在切换语音…" : "正在加入语音…";
  if (!voice.value) return voiceError.value ? "语音未连接" : "未加入语音";
  return `${credentialLabel.value}已连接${muted.value ? " · 已静音" : ""}`;
});

async function joinVoice(credential?: string) {
  if (voiceBusy.value) return;
  voiceBusy.value = true;
  voiceError.value = null;
  try {
    const info = await api.voiceJoin(props.roomCode, props.identity.userId, credential);
    voice.value = info;
    muted.value = info.muted;
    void loadMusicStatus();
    notify(`已加入语音（${info.credential === "backup" ? "备用声网" : "主用声网"}）`, "ok", 3000);
  } catch (err) {
    voiceError.value = errorMessage(err, "加入语音失败，请稍后重试");
    notify(voiceError.value, "bad", 5000);
  } finally {
    voiceBusy.value = false;
  }
}

async function toggleMute() {
  if (!voice.value) return;
  const next = !muted.value;
  try {
    await api.voiceSetMuted(next);
    muted.value = next;
    voice.value.muted = next;
  } catch (err) {
    notify(errorMessage(err, "切换静音失败"), "bad");
  }
}

async function toggleSpeakerMute() {
  if (!voice.value) return;
  const next = !speakerMuted.value;
  const target = next
    ? 0
    : speakerLastVolume.value > 0
      ? speakerLastVolume.value
      : 100;
  try {
    await api.voiceSetSpeakerVolume(target);
    if (next) {
      if (speakerVolume.value > 0) speakerLastVolume.value = speakerVolume.value;
      speakerVolume.value = 0;
      speakerMuted.value = true;
    } else {
      speakerVolume.value = target;
      speakerMuted.value = false;
    }
  } catch (err) {
    notify(errorMessage(err, "切换扬声器静音失败"), "bad");
  }
}

async function applyMicVolume() {
  try {
    await api.voiceSetMicVolume(micVolume.value);
  } catch (err) {
    notify(errorMessage(err, "调整麦克风音量失败"), "bad");
  }
}

async function applySpeakerVolume() {
  try {
    await api.voiceSetSpeakerVolume(speakerVolume.value);
    if (speakerVolume.value > 0) {
      speakerLastVolume.value = speakerVolume.value;
      speakerMuted.value = false;
    } else {
      speakerMuted.value = true;
    }
  } catch (err) {
    notify(errorMessage(err, "调整扬声器音量失败"), "bad");
  }
}

async function setNoiseMode(mode: NoiseMode) {
  if (noiseBusy.value || noiseMode.value === mode) return;
  noiseBusy.value = true;
  try {
    await invoke("voice_set_noise_suppression", { mode });
    noiseMode.value = mode;
    notify(`降噪等级：${NOISE_MODES.find((item) => item.key === mode)?.label ?? mode}`, "ok", 1800);
  } catch (err) {
    notify(errorMessage(err, "切换降噪等级失败"), "bad");
  } finally {
    noiseBusy.value = false;
  }
}

function showPop(key: VoicePop, event: Event) {
  const target = event.currentTarget as HTMLElement | null;
  if (!target) return;
  if (popHideTimer !== null) {
    window.clearTimeout(popHideTimer);
    popHideTimer = null;
  }
  openPop.value = key;
  const rect = target.getBoundingClientRect();
  const width = key === "music" ? 280 : 220;
  const left = Math.min(
    Math.max(12, rect.left + rect.width / 2 - width / 2),
    window.innerWidth - width - 12,
  );
  const placeBelow = rect.top < 320;
  popPlacement.value = placeBelow ? "bottom" : "top";
  popStyle.value = {
    left: `${left}px`,
    top: placeBelow ? `${rect.bottom + 10}px` : `${rect.top - 10}px`,
  };
  if (key === "music" && voice.value) {
    void refreshMusicApps();
    void loadMusicStatus();
  }
}

/** 桌面端 hover 打开浮层；Android 触摸端不响应 hover。 */
function onDockEnter(key: VoicePop, event: Event) {
  if (touchPopMode) return;
  showPop(key, event);
}

function onDockLeave() {
  if (touchPopMode) return;
  scheduleHidePop();
}

/**
 * 桌面端：点击按钮直接执行原动作（麦克风/扬声器静音切换）。
 * Android：第一次点击打开浮层；再次点击麦克风/扬声器触发静音，
 * 降噪/音乐按钮再次点击收起浮层。
 */
function onDockButton(key: VoicePop, event: Event) {
  if (touchPopMode) {
    if (openPop.value !== key) {
      showPop(key, event);
      return;
    }
    if (key === "mic") {
      void toggleMute();
      return;
    }
    if (key === "speaker") {
      void toggleSpeakerMute();
      return;
    }
    closePop();
    return;
  }
  if (key === "mic") void toggleMute();
  else if (key === "speaker") void toggleSpeakerMute();
}

function closePop() {
  if (popHideTimer !== null) {
    window.clearTimeout(popHideTimer);
    popHideTimer = null;
  }
  openPop.value = null;
}

function onWindowClick() {
  closePeerMenu();
  if (touchPopMode) closePop();
}

function keepPop() {
  if (popHideTimer !== null) {
    window.clearTimeout(popHideTimer);
    popHideTimer = null;
  }
}

function scheduleHidePop() {
  if (touchPopMode) return;
  if (popHideTimer !== null) window.clearTimeout(popHideTimer);
  popHideTimer = window.setTimeout(() => {
    openPop.value = null;
    popHideTimer = null;
  }, 160);
}

async function loadMusicStatus() {
  try {
    music.value = await api.voiceMusicStatus();
  } catch {
    // ignore
  }
}

async function refreshMusicApps() {
  musicAppsLoading.value = true;
  try {
    musicApps.value = await api.voiceMusicApps();
  } catch {
    musicApps.value = [];
  } finally {
    musicAppsLoading.value = false;
  }
}

async function startMusicSystem() {
  if (musicBusy.value || !voice.value) return;
  musicBusy.value = true;
  try {
    music.value = await api.voiceMusicStart({ kind: "system" });
    notify("已开始共享系统音频", "ok", 2500);
  } catch (err) {
    notify(errorMessage(err, "开启系统音频共享失败"), "bad");
  } finally {
    musicBusy.value = false;
  }
}

async function startMusicApp(app: ScreenAudioApp) {
  if (musicBusy.value || !voice.value) return;
  musicBusy.value = true;
  try {
    music.value = await api.voiceMusicStart({
      kind: "app",
      processId: app.processId,
      appName: app.appName,
    });
    notify(`已开始共享 ${app.appName} 的音频`, "ok", 2500);
  } catch (err) {
    notify(errorMessage(err, "开启应用音频共享失败"), "bad");
  } finally {
    musicBusy.value = false;
  }
}

async function stopMusic() {
  if (musicBusy.value) return;
  musicBusy.value = true;
  try {
    await api.voiceMusicStop();
    music.value = { active: false };
    notify("已停止音乐共享", "info", 2000);
  } catch (err) {
    notify(errorMessage(err, "停止音乐共享失败"), "bad");
  } finally {
    musicBusy.value = false;
  }
}

async function toggleRecording() {
  if (recordingBusy.value) return;
  if (!voice.value) {
    notify("请先加入语音后再录音", "warn", 3000);
    return;
  }
  recordingBusy.value = true;
  try {
    if (recording.value) {
      const result = await invoke<{ path: string; durationMs: number }>("voice_recording_stop");
      recording.value = false;
      notify(`录音已保存：${result.path}`, "ok", 4000);
    } else {
      const result = await invoke<{ recording: boolean }>("voice_recording_start", {
        byLabel: props.identity.name,
      });
      recording.value = result.recording;
      notify("已开始录音", "ok", 2500);
    }
  } catch (err) {
    notify(errorMessage(err, "录音操作失败"), "bad");
  } finally {
    recordingBusy.value = false;
  }
}

function handleVoiceEvent(event: VoiceEventPayload) {
  switch (event.kind) {
    case "joinSuccess":
    case "rejoinSuccess":
      if (voice.value && event.uid) voice.value.uid = event.uid;
      if (event.kind === "rejoinSuccess") notify("语音已重新连接", "ok", 2500);
      break;
    case "credentialFallback":
      notify(event.message || "主用声网凭据不可用，正在切换备用凭据", "warn", 5000);
      break;
    case "credentialSwitched":
      if (voice.value) {
        if (event.credential) voice.value.credential = event.credential;
        if (event.appId) voice.value.appId = event.appId;
        if (event.expiresAt) voice.value.expiresAt = event.expiresAt;
        if (event.channel) voice.value.channelName = event.channel;
        if (event.userAccount) voice.value.account = event.userAccount;
        voice.value.uid = null;
      }
      notify(event.message || "已切换到备用声网凭据", "ok", 4000);
      break;
    case "tokenRenewed":
      if (voice.value && event.expiresAt) voice.value.expiresAt = event.expiresAt;
      break;
    case "tokenRenewFailed":
      notify(event.message || "语音凭据续期失败，请重新加入语音", "bad", 6000);
      break;
    case "error":
      if (event.message) {
        voiceError.value = event.message;
        notify(event.message, "bad", 5000);
      }
      break;
    case "left":
      if (!leaving && voice.value) {
        voice.value = null;
        notify("语音连接已断开，可点击「加入语音」重新连接", "warn", 5000);
      }
      break;
    case "userJoined":
    case "userInfo":
      if (event.userAccount) {
        voiceUidByAccount.value = { ...voiceUidByAccount.value, [event.userAccount]: event.uid };
      }
      break;
    case "userOffline": {
      if (event.userAccount) {
        const next = { ...voiceUidByAccount.value };
        delete next[event.userAccount];
        voiceUidByAccount.value = next;
      }
      break;
    }
    default:
      break;
  }
}

function openPeerMenu(peer: PeerInfo, event: MouseEvent) {
  if (peer.userId === selfId.value) return;
  event.preventDefault();
  // 菜单限制在侧栏范围内，避免盖住左侧共享画面（原生视频层在 HTML 之上）。
  const sideRect = (event.currentTarget as HTMLElement | null)?.closest(".side")?.getBoundingClientRect();
  const menuW = 210;
  const menuH = 96;
  let x: number;
  let y: number;
  if (sideRect && sideRect.width > menuW + 16 && sideRect.height > menuH + 16) {
    x = Math.min(Math.max(sideRect.left + 8, event.clientX), sideRect.right - menuW - 8);
    y = Math.min(Math.max(sideRect.top + 8, event.clientY), sideRect.bottom - menuH - 8);
  } else {
    x = Math.min(event.clientX, Math.max(12, window.innerWidth - menuW - 20));
    y = Math.min(event.clientY, Math.max(12, window.innerHeight - menuH - 24));
  }
  peerMenu.value = {
    userId: peer.userId,
    name: peer.name,
    x,
    y,
    volume: peerVolumes.value[peer.userId] ?? 100,
  };
}

function closePeerMenu() {
  peerMenu.value = null;
}

async function onPeerVolumeInput(event: Event) {
  const menu = peerMenu.value;
  if (!menu) return;
  const raw = Number((event.target as HTMLInputElement).value);
  const value = Math.min(300, Math.max(0, Number.isFinite(raw) ? raw : 0));
  menu.volume = value;
  peerVolumes.value = { ...peerVolumes.value, [menu.userId]: value };
  const uid = voiceUidByAccount.value[menu.userId];
  if (uid === undefined) return;
  try {
    await api.voiceSetUserVolume(uid, value);
  } catch (err) {
    notify(errorMessage(err, "调整成员音量失败"), "bad");
  }
}

/* ------------------------------ P2P 屏幕分享 ------------------------------ */

interface RemoteP2PEntry {
  key: string;
  shareId: string;
  sharerId: string;
  sharerName: string;
  sourceName: string;
  paused: boolean;
  phase: ReceiverPhase;
  stream: MediaStream | null;
}

/** 本机正在发送的 P2P 分享（原始实例，模板里显式用 .value 访问内部 ref）。 */
const senders = shallowRef<P2PShareSender[]>([]);
const senderByShareId = new Map<string, P2PShareSender>();
/** 远端正在接收的 P2P 分享。 */
const remoteP2p = ref<RemoteP2PEntry[]>([]);
const receiverByKey = new Map<string, P2PShareReceiver>();
const shareStarting = ref(false);
const sourcePickerOpen = ref(false);
const shareErrorText = ref<string | null>(null);
const agoraDialogMode = ref<"start" | "switch" | null>(null);
const agoraDialogError = ref<string | null>(null);
/** 本机声网屏幕分享在房间状态里的 shareId（服务端按它去重、暂停与结束）。 */
const agoraShareId = ref<string | null>(null);

function newAgoraShareId(): string {
  return `${selfId.value}-${Date.now().toString(36)}-a${Math.random().toString(36).slice(2, 6)}`;
}

function agoraTitle(): string {
  const local = localShare.value;
  return local?.sourceTitle?.trim() || local?.sourceName?.trim() || "屏幕";
}

async function announceAgoraShare(title?: string): Promise<void> {
  if (!agoraSharing.value) return;
  if (!agoraShareId.value) agoraShareId.value = newAgoraShareId();
  const local = localShare.value;
  await sendShareStart("agora", title?.trim() || agoraTitle(), agoraShareId.value, local?.uid ?? null);
}

// 声网加入成功后才拿到发布 uid：拿到后用同一个 shareId 重新登记，观看端据此匹配视频轨。
watch(
  () => localShare.value?.uid ?? null,
  (uid) => {
    if (uid === null || !agoraSharing.value || !agoraShareId.value) return;
    void sendShareStart("agora", agoraTitle(), agoraShareId.value, uid).catch(() => {});
  },
);
watch(agoraSharing, (on) => {
  if (!on) agoraShareId.value = null;
});

const localP2pShares = computed(() =>
  senders.value.filter((sender) => sender.phase.value === "live"),
);

/* ---------- 本地 P2P 分享实时预览（Piik capture::preview 帧） ---------- */
const localPreviews = ref<Record<string, string | null>>({});
const localPreviewTimers = new Map<string, number>();

function stopLocalPreview(shareId: string) {
  const timer = localPreviewTimers.get(shareId);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    localPreviewTimers.delete(shareId);
  }
  if (shareId in localPreviews.value) {
    const next = { ...localPreviews.value };
    delete next[shareId];
    localPreviews.value = next;
  }
}

function stopAllLocalPreviews() {
  for (const id of [...localPreviewTimers.keys()]) stopLocalPreview(id);
  if (Object.keys(localPreviews.value).length > 0) localPreviews.value = {};
}

function armLocalPreview(sender: P2PShareSender) {
  const shareId = sender.shareId;
  if (!shareId || localPreviewTimers.has(shareId)) return;
  const tick = async () => {
    localPreviewTimers.delete(shareId);
    if (sender.phase.value !== "live") return;
    const sourceId = sender.sourceId.value;
    if (!sender.paused.value && sourceId && !document.hidden) {
      try {
        const data = await invoke<string | null>("p2p_preview", { sourceId });
        if (sender.phase.value === "live" && sender.shareId === shareId && data) {
          localPreviews.value = { ...localPreviews.value, [shareId]: data };
        }
      } catch {
        // 预览失败不影响分享本身
      }
    }
    if (sender.phase.value === "live") {
      localPreviewTimers.set(shareId, window.setTimeout(tick, 2000));
    }
  };
  localPreviewTimers.set(shareId, window.setTimeout(tick, 250));
}

watch(
  localP2pShares,
  (list) => {
    const ids = new Set(list.map((sender) => sender.shareId));
    for (const id of [...localPreviewTimers.keys()]) {
      if (!ids.has(id)) stopLocalPreview(id);
    }
    for (const sender of list) armLocalPreview(sender);
  },
  { immediate: true },
);

const iAmSharing = computed(
  () =>
    localP2pShares.value.length > 0 ||
    shares.value.some((item) => item.sharerId === selfId.value),
);
const remoteP2pActive = computed(
  () => remoteP2p.value.length > 0,
);

/** 声网模式下交给 ShareStage 渲染的分享列表（本地 + 远端）。 */
const agoraShares = computed<StageShare[]>(() => {
  const list: StageShare[] = [];
  const local = localShare.value;
  if (agoraSharing.value && local) {
    const kind = localStreamType.value;
    const localTitle = local.sourceTitle?.trim() || (kind === "window" ? "共享的窗口" : "共享的屏幕");
    list.push({
      key: "local",
      viewId: "local-preview",
      uid: null,
      label: localTitle,
      sourceTitle: local.sourceTitle?.trim() || "",
      kind,
      self: true,
      ready: localFirstFrame.value,
      paused: Boolean(local.paused),
      switching: Boolean(local.switching),
      audioMode: local.audioMode ?? "none",
      audioActive: local.audioActive !== false,
      allowSnapshot: true,
      startedAt: local.startedAt ?? 0,
      width: local.width ?? undefined,
      height: local.height ?? undefined,
    });
  }
  for (const remote of remoteShareList.value) {
    const account = remote.userAccount?.trim() ?? "";
    list.push({
      key: `remote-${remote.uid}`,
      viewId: `remote-${remote.uid}`,
      uid: remote.uid,
      label: (account ? memberNames.value.get(account) : undefined) ?? account ?? `成员 ${remote.uid}`,
      sourceTitle: remote.streamTitle ?? "",
      kind: remote.streamType,
      self: false,
      ready: remote.firstFrame,
      paused: remote.paused,
      switching: remote.switching,
      audioMode: "none",
      audioActive: false,
      allowSnapshot: remote.allowSnapshot !== false,
      startedAt: remote.startedAt,
    });
  }
  return list;
});

/**
 * 任何悬浮面板 / 弹窗 / 菜单打开时，让声网画面的原生叠加层暂时隐藏，
 * 否则 Windows 上置顶的原生窗口会盖住 HTML 的音量条和菜单。
 */
const shareOverlaySuspended = computed(
  () => sourcePickerOpen.value || agoraDialogMode.value !== null,
);

function createSender(): P2PShareSender {
  const sender: P2PShareSender = new P2PShareSender(stunServers.value, {
    send: (to, data: P2POutboundData) => {
      void sendSignal(to, data).catch(() => {});
    },
    onFallbackNeeded: (peerId, _reason) => {
      if (leaving) return;
      const name = peerName(peerId) || "观看端";
      notify(`与 ${name} 的 P2P 连接失败，正在切换到声网分享…`, "warn", 4000);
      void switchToAgora(sender.sourceId.value || undefined);
    },
    onEnded: () => {
      if (leaving) return;
      const id = sender.shareId;
      const name = sender.sourceName.value || "屏幕";
      notify(`「${name}」分享已结束`, "info", 3000);
      unregisterSender(sender);
      sender.dispose();
      if (id) void sendShareStop(id).catch(() => {});
    },
    onPeerState: (peerId, state) => {
      if (state === "connected") {
        notify(`P2P 已直连 ${peerName(peerId) || "观看端"}`, "ok", 2500);
      }
    },
  });
  return sender;
}

function registerSender(sender: P2PShareSender) {
  if (!sender.shareId) return;
  senderByShareId.set(sender.shareId, sender);
  senders.value = [...senders.value, sender];
}

function unregisterSender(sender: P2PShareSender) {
  for (const [key, value] of senderByShareId) {
    if (value === sender) senderByShareId.delete(key);
  }
  senders.value = senders.value.filter((item) => item !== sender);
}

function startShare() {
  if (shareStarting.value) return;
  shareErrorText.value = null;
  // 共享期间再次点击 = 停止自己的全部共享（声网 + P2P）。
  if (iAmSharing.value) {
    void stopAllShares();
    return;
  }
  if (!isScreenShareSupported()) {
    shareErrorText.value = "当前平台暂不支持发起屏幕分享，仅可观看其他人的分享";
    notify(shareErrorText.value, "warn", 3500);
    return;
  }
  // 声网优先；声网不可用（启动失败 / 无语音）时才用 P2P 兜底。
  openAgoraDialog("start");
}

function closeSourcePicker() {
  sourcePickerOpen.value = false;
}

async function onSourcePicked(
  sourceId: string,
  options?: { width: number; height: number; fps: number; bitrate: number },
) {
  sourcePickerOpen.value = false;
  await startShareWithSource(sourceId, options);
}

async function startShareWithSource(
  sourceId: string,
  options?: { width: number; height: number; fps: number; bitrate: number },
) {
  shareErrorText.value = null;
  shareStarting.value = true;
  const sender = createSender();
  try {
    const started = await sender.start(sourceId, options);
    if (!started) {
      sender.dispose();
      return;
    }
    registerSender(sender);
    await sendShareStart("p2p", sender.sourceName.value, sender.shareId);
    notify("已开始 P2P 屏幕分享，等待观看端直连", "ok", 3000);
  } catch (err) {
    sender.dispose();
    shareErrorText.value = errorMessage(err, "P2P 屏幕采集失败");
    notify(shareErrorText.value, "bad", 4000);
    const stillHaveLocalAgora = shares.value.some(
      (item) => item.sharerId === selfId.value && item.mode === "agora",
    );
    if (stillHaveLocalAgora && !leaving) {
      notify("P2P 兜底不可用，尝试切回声网分享…", "warn", 4000);
      void switchToAgora(sourceId);
    }
  } finally {
    shareStarting.value = false;
  }
}

async function togglePauseShare(sender: P2PShareSender) {
  const next = !sender.paused.value;
  await sender.setPaused(next);
  const id = sender.shareId;
  if (id) void sendSharePause(id, next).catch(() => {});
}

async function stopShareById(shareId: string) {
  const sender = senderByShareId.get(shareId);
  if (!sender) return;
  unregisterSender(sender);
  sender.dispose();
  await sendShareStop(shareId).catch(() => {});
}

async function stopAllShares(notifyServer = true) {
  const all = [...senders.value];
  const ids = all.map((sender) => sender.shareId).filter(Boolean);
  for (const sender of all) {
    unregisterSender(sender);
    sender.dispose();
  }
  if (agoraSharing.value) {
    await stopScreenShare().catch(() => {});
  }
  const agoraId = agoraShareId.value;
  agoraShareId.value = null;
  if (notifyServer) {
    for (const id of ids) await sendShareStop(id).catch(() => {});
    if (agoraId) await sendShareStop(agoraId).catch(() => {});
    if (shares.value.some((item) => item.sharerId === selfId.value)) {
      await sendShareStop().catch(() => {});
    }
  }
  shareErrorText.value = null;
}

let switchingToAgora = false;
async function switchToAgora(preferredSourceId?: string) {
  if (switchingToAgora || leaving) return;
  switchingToAgora = true;
  try {
    const all = [...senders.value];
    const previousSource = all[0]?.sourceName.value ?? "";
    const sourceIds = all.map((sender) => sender.shareId).filter(Boolean);
    for (const sender of all) {
      unregisterSender(sender);
      sender.dispose();
    }
    if (!voice.value) await joinVoice();
    if (!voice.value) {
      await sendShareStop().catch(() => {});
      notify("无法切换到声网：语音未连接", "bad");
      return;
    }
    if (agoraSharing.value) await stopScreenShare().catch(() => {});
    agoraShareId.value = null;
    for (const id of sourceIds) await sendShareStop(id).catch(() => {});
    await sendShareStop().catch(() => {});

    // 自动兜底：优先指定/主屏幕，其次同名窗口，再其次任意可用源；失败再让用户手动选择
    try {
      const sources = await listScreenSources();
      const screens = sources.filter((s) => s.kind === "screen");
      const pick =
        (preferredSourceId ? sources.find((s) => s.id === preferredSourceId) : undefined) ??
        screens.find((s) => s.primary) ??
        (previousSource
          ? sources.find((s) => (s.title || "").trim() === previousSource.trim())
          : undefined) ??
        screens[0] ??
        sources[0];
      if (pick) {
        const state = await startScreenShare(pick.id, { ...DEFAULT_SCREEN_OPTIONS });
        const name = state.sourceTitle?.trim() || state.sourceName?.trim() || pick.title || "屏幕";
        await announceAgoraShare(name);
        notify("已自动切换到声网屏幕分享", "ok", 3000);
        return;
      }
    } catch (err) {
      agoraDialogError.value = screenShareErrorMessage(err);
    }
    openAgoraDialog("start");
  } finally {
    switchingToAgora = false;
  }
}

let fallbackToP2pBusy = false;

/** 声网分享不可用时，用 P2P 直连兜底（仅 Windows 桌面端可做发送端）。 */
async function fallbackAgoraToP2P(reason: string, preferredTitle?: string) {
  if (fallbackToP2pBusy || leaving) return;
  if (!isP2PCaptureSupported()) {
    notify(`${reason}；当前平台不支持 P2P 兜底`, "warn", 4000);
    return;
  }
  fallbackToP2pBusy = true;
  try {
    const own = shares.value.find((item) => item.sharerId === selfId.value && item.mode === "agora");
    const stopId = agoraShareId.value ?? own?.shareId ?? "";
    if (agoraSharing.value) await stopScreenShare().catch(() => {});
    agoraShareId.value = null;
    agoraDialogMode.value = null;
    agoraDialogError.value = null;
    if (stopId) await sendShareStop(stopId).catch(() => {});
    let sources: P2PSourceInfo[] = [];
    try {
      sources = await invoke<P2PSourceInfo[]>("p2p_sources");
    } catch (err) {
      notify(errorMessage(err, "无法列出 P2P 屏幕源"), "bad", 4000);
      return;
    }
    const title = (preferredTitle || "").trim().toLowerCase();
    const pick =
      (title ? sources.find((s) => (s.name || "").trim().toLowerCase() === title) : undefined) ??
      sources.find((s) => s.kind === "display") ??
      sources[0];
    if (!pick) {
      notify(`${reason}，也没有可用于 P2P 兜底的屏幕源`, "bad", 4000);
      return;
    }
    notify(`${reason}，改用 P2P 直连兜底…`, "warn", 4000);
    await startShareWithSource(pick.id, { width: 1920, height: 1080, fps: 30, bitrate: 4_000_000 });
  } finally {
    fallbackToP2pBusy = false;
  }
}

async function handleAgoraFallbackRequest(fromPeer: string, shareId?: string) {
  if (leaving || fallbackToP2pBusy) return;
  const own = shares.value.find(
    (item) =>
      item.sharerId === selfId.value &&
      item.mode === "agora" &&
      (!shareId || item.shareId === shareId),
  );
  if (!own) return;
  await fallbackAgoraToP2P(
    `${peerName(fromPeer) || "观看端"} 无法接收声网画面`,
    own.sourceName || agoraTitle(),
  );
}

function openAgoraDialog(mode: "start" | "switch") {
  agoraDialogError.value = null;
  agoraDialogMode.value = mode;
  if (mode === "start" && !voice.value) void joinVoice();
}

function closeAgoraDialog() {
  if (agoraSharing.value) {
    void stopScreenShare().catch(() => {});
    const id = agoraShareId.value;
    agoraShareId.value = null;
    if (id) void sendShareStop(id).catch(() => {});
  }
  agoraDialogMode.value = null;
  agoraDialogError.value = null;
}

async function onAgoraDialogStart(sourceId: string, options: ScreenShareOptions) {
  agoraDialogError.value = null;
  const mode = agoraDialogMode.value;
  if (!voice.value) await joinVoice();
  if (!voice.value) {
    agoraDialogError.value = "需要先加入语音才能用声网分享屏幕";
    if (mode !== "switch") await fallbackAgoraToP2P(agoraDialogError.value);
    return;
  }
  try {
    if (mode === "switch") {
      await switchScreenShare(sourceId, options);
      agoraDialogMode.value = null;
      notify("已切换分享源", "ok", 2500);
    } else {
      const state = await startScreenShare(sourceId, options);
      agoraDialogMode.value = null;
      const name = state.sourceTitle?.trim() || state.sourceName?.trim() || "屏幕";
      await announceAgoraShare(name);
      notify("已开始声网屏幕分享", "ok", 3000);
    }
  } catch (err) {
    agoraDialogError.value = screenShareErrorMessage(err);
    if (mode !== "switch") await fallbackAgoraToP2P(agoraDialogError.value);
  }
}

/* ------------------------------ P2P 接收端 ------------------------------ */

const remoteVideoEls = new Map<string, HTMLVideoElement>();

function remoteStreamOf(key: string): MediaStream | null {
  return remoteP2p.value.find((item) => item.key === key)?.stream ?? null;
}

function applyRemoteStream(key: string) {
  const el = remoteVideoEls.get(key);
  if (!el) return;
  const stream = remoteStreamOf(key);
  if (el.srcObject !== stream) {
    el.srcObject = stream;
    if (stream) void el.play().catch(() => {});
  }
}

function setRemoteVideoEl(key: string, el: unknown) {
  if (el instanceof HTMLVideoElement) {
    remoteVideoEls.set(key, el);
    applyRemoteStream(key);
  } else {
    remoteVideoEls.delete(key);
  }
}

function patchRemote(key: string, patch: Partial<RemoteP2PEntry>) {
  remoteP2p.value = remoteP2p.value.map((item) =>
    item.key === key ? { ...item, ...patch } : item,
  );
  if (patch.stream !== undefined) applyRemoteStream(key);
}

function receiverKeyOf(item: ShareInfo): string {
  return `${item.sharerId}:${item.shareId || "legacy"}`;
}

function syncReceivers() {
  const activeRemote = shares.value.filter(
    (item) =>
      item.active && item.sharerId && item.sharerId !== selfId.value && item.mode === "p2p",
  );
  const desired = new Set(activeRemote.map(receiverKeyOf));

  for (const [key, receiver] of receiverByKey) {
    if (!desired.has(key)) {
      receiver.stop();
      receiverByKey.delete(key);
    }
  }
  if (remoteP2p.value.some((item) => !desired.has(item.key))) {
    remoteP2p.value = remoteP2p.value.filter((item) => desired.has(item.key));
  }

  for (const item of activeRemote) {
    const key = receiverKeyOf(item);
    const sharerId = item.sharerId!;
    const shareId = item.shareId || "";
    const sharerName = item.sharerName || peerName(sharerId) || "成员";
    const sourceName = item.sourceName || "屏幕";
    const paused = Boolean(item.paused);
    if (receiverByKey.has(key)) {
      const entry = remoteP2p.value.find((e) => e.key === key);
      if (
        entry &&
        (entry.sharerName !== sharerName ||
          entry.sourceName !== sourceName ||
          entry.paused !== paused)
      ) {
        patchRemote(key, { sharerName, sourceName, paused });
      }
      continue;
    }
    const entry: RemoteP2PEntry = {
      key,
      shareId,
      sharerId,
      sharerName,
      sourceName,
      paused,
      phase: "connecting",
      stream: null,
    };
    remoteP2p.value = [...remoteP2p.value, entry];
    const receiver = new P2PShareReceiver(sharerId, shareId, stunServers.value, {
      send: (to, data) => {
        void sendSignal(to, data).catch(() => {});
      },
      onStream: (stream) => patchRemote(key, { stream }),
      onPhase: (phase) => {
        patchRemote(key, { phase });
        if (phase === "connected") notify(`已连接 ${sharerName} 的 P2P 画面`, "ok", 2500);
        else if (phase === "failed") {
          notify(`与 ${sharerName} 的 P2P 直连失败，已请求对方切到声网…`, "warn", 5000);
        }
      },
      onFallbackNeeded: (reason) => {
        void sendSignal(sharerId, {
          kind: "fallback-needed",
          shareId: shareId || undefined,
          message: reason,
        }).catch(() => {});
      },
    });
    receiverByKey.set(key, receiver);
    void receiver.start();
  }
}

function cleanupAllReceivers() {
  for (const receiver of receiverByKey.values()) receiver.stop();
  receiverByKey.clear();
  remoteP2p.value = [];
  remoteVideoEls.clear();
}

/** 信令重连后把本机仍在进行的分享重新登记到服务端（服务端按 shareId 去重）。 */
async function reannounceShares() {
  for (const sender of senders.value) {
    if (sender.phase.value === "live") {
      await sendShareStart("p2p", sender.sourceName.value, sender.shareId).catch(() => {});
    }
  }
  if (agoraSharing.value) {
    await announceAgoraShare().catch(() => {});
  }
}

watch(shares, syncReceivers, { deep: true, immediate: true });

/* ------------------------------ 链接 / 复制 ------------------------------ */

const watchUrl = computed(() => {
  const base = (props.apiBaseUrl || "").replace(/\/+$/, "");
  if (!base) return "";
  try {
    const url = new URL(base);
    if (url.hostname.endsWith("chimu-claw.xyz")) {
      return `${url.protocol}//watch.chimu-claw.xyz/?room=${encodeURIComponent(props.roomCode)}`;
    }
    return `${base}/?room=${encodeURIComponent(props.roomCode)}`;
  } catch {
    return `${base}/?room=${encodeURIComponent(props.roomCode)}`;
  }
});
const watchLinkLabel = computed(() => watchUrl.value.replace(/\?room=.*$/, ""));

async function copyRoomCode() {
  try {
    await navigator.clipboard.writeText(props.roomCode);
    notify("已复制房间码", "ok", 2000);
  } catch {
    notify("复制失败，请手动选择房间码", "warn", 3000);
  }
}

async function copyShareLink() {
  if (!watchUrl.value) return;
  try {
    await navigator.clipboard.writeText(watchUrl.value);
    notify("已复制观看链接", "ok", 2000);
  } catch {
    notify("复制失败，请手动复制链接", "warn", 3000);
  }
}

/* ------------------------------ 画中画（桌面端悬浮小窗） ------------------------------ */

const pipOpen = ref(false);
let pipWindow: WebviewWindow | null = null;

async function openPip() {
  if (!watchUrl.value) return;
  if (isAndroidRuntime()) {
    pipOpen.value = true;
    await enterAndroidPip();
    return;
  }
  try {
    const existing = await WebviewWindow.getByLabel("lume-pip");
    if (existing) await existing.close().catch(() => {});
    const w = new WebviewWindow("lume-pip", {
      url: `${watchUrl.value}&pip=1`,
      title: `Lume 画中画 · ${props.roomCode}`,
      width: 480,
      height: 320,
      minWidth: 320,
      minHeight: 200,
      alwaysOnTop: true,
      resizable: true,
      focus: true,
    });
    pipWindow = w;
    pipOpen.value = true;
    void w.once("tauri://destroyed", () => {
      if (pipWindow === w) {
        pipWindow = null;
        pipOpen.value = false;
      }
    });
  } catch (err) {
    notify(errorMessage(err, "无法打开画中画窗口"), "bad");
  }
}

async function closePip() {
  if (isAndroidRuntime()) {
    pipOpen.value = false;
    return;
  }
  const w = pipWindow ?? (await WebviewWindow.getByLabel("lume-pip").catch(() => null));
  pipWindow = null;
  pipOpen.value = false;
  if (w) await w.close().catch(() => {});
}

async function togglePip() {
  if (pipOpen.value) {
    await closePip();
    return;
  }
  await openPip();
}

function handlePipChange(event: Event) {
  const detail = (event as CustomEvent<{ pip?: boolean }>).detail;
  if (typeof detail?.pip === "boolean") pipOpen.value = detail.pip;
}

/* ------------------------------ 生命周期 ------------------------------ */

let cleaned = false;
let unlistenRecording: UnlistenFn | null = null;

async function loadVoiceExtras() {
  try {
    const prefs = await invoke<{ noiseSuppression?: string }>("voice_prefs_get");
    const mode = prefs.noiseSuppression;
    if (mode === "off" || mode === "balanced" || mode === "aggressive") noiseMode.value = mode;
  } catch {
    // ignore
  }
  try {
    const status = await invoke<{ recording: boolean }>("voice_recording_status");
    recording.value = Boolean(status?.recording);
  } catch {
    // ignore
  }
}

async function teardown(sendStop: boolean) {
  if (cleaned) return;
  cleaned = true;
  leaving = true;
  if (unlisten) {
    try {
      unlisten();
    } catch {
      // ignore
    }
    unlisten = null;
  }
  if (unlistenRecording) {
    try {
      unlistenRecording();
    } catch {
      // ignore
    }
    unlistenRecording = null;
  }
  cleanupAllReceivers();
  stopAllLocalPreviews();
  void closePip();
  await stopAllShares(false);
  if (sendStop) {
    if (shares.value.some((item) => item.sharerId === selfId.value)) {
      await sendShareStop().catch(() => {});
    }
    await api.voiceLeave().catch(() => {});
    await api.wsDisconnect().catch(() => {});
  }
  voice.value = null;
}

async function leaveRoom() {
  await teardown(true);
  emit("leave");
}

onMounted(async () => {
  unlisten = await listenRoomEvents({
    onRoomEvent: handleRoomEvent,
    onWsStatus: handleWsStatus,
    onVoiceEvent: handleVoiceEvent,
    onVoiceMusic: (event) => {
      if (event.active) {
        music.value = {
          active: true,
          kind: event.kind,
          label: event.label,
          processId: event.processId,
          appName: event.appName,
        };
      } else {
        music.value = { active: false };
        if (event.message) notify(event.message, "warn", 3500);
      }
    },
  });
  try {
    unlistenRecording = await listen<{ recording: boolean }>("voice-recording-event", (event) => {
      recording.value = Boolean(event.payload?.recording);
    });
  } catch {
    // ignore
  }
  void loadVoiceExtras();
  void loadMusicStatus();
  window.addEventListener("click", onWindowClick);
  window.addEventListener("lume-pip-change", handlePipChange);
  void connectWs();
  void joinVoice();
});

onBeforeUnmount(() => {
  window.removeEventListener("click", onWindowClick);
  window.removeEventListener("lume-pip-change", handlePipChange);
  void teardown(true);
});

/* ------------------------------ 模板辅助 ------------------------------ */

const wsLabel = computed(() => {
  if (wsStatus.value === "open") return "已连接";
  if (wsStatus.value === "connecting") return "连接中";
  return "已断开";
});

const hasStageContent = computed(
  () => localP2pShares.value.length > 0 || remoteP2pActive.value || agoraShares.value.length > 0,
);

const wsBadgeClass = computed(() => (wsStatus.value === "open" ? "badge-ok" : wsStatus.value === "closed" ? "badge-danger" : "badge-warn"));

function handleStageToast(message: string, tone?: "ok" | "bad") {
  notify(message, tone === "bad" ? "bad" : "ok");
}
</script>

<template>
  <div class="room">
    <header class="room-bar">
      <div class="room-id">
        <span class="room-tag">房间</span>
        <button
          type="button"
          class="room-code"
          :title="`点击复制房间码：${roomCode}`"
          aria-label="复制房间码"
          @click="copyRoomCode"
        >
          {{ roomCode }}
        </button>
        <button class="btn btn-ghost btn-sm share-link-btn" title="复制观看链接" @click="copyShareLink">
          <Icon name="external-link" :size="14" />
          <span class="share-link-label">分享链接</span>
        </button>
      </div>
      <div class="room-tools">
        <button
          class="badge ws-badge"
          :class="wsBadgeClass"
          :title="wsStatus === 'closed' ? '点击重新连接' : '房间信令状态'"
          @click="reconnectWs"
        >
          <span class="status-dot" :class="wsStatus === 'open' ? 'online' : wsStatus === 'closed' ? 'offline' : 'idle'" />
          {{ wsLabel }}
        </button>
        <button class="icon-btn sm" :title="theme === 'dark' ? '切换到浅色' : '切换到深色'" @click="toggleTheme">
          <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="15" />
        </button>
        <button class="btn btn-danger btn-sm" title="离开房间" @click="leaveRoom">
          <Icon name="logout" :size="14" />
          离开
        </button>
      </div>
    </header>

    <main class="room-main">
      <section class="stage" :class="{ 'has-content': hasStageContent }">
        <div v-if="hasStageContent" class="stage-grid">
          <!-- 自己正在 P2P 分享：本地占位 + 暂停/停止 -->
          <div
            v-for="sender in localP2pShares"
            :key="'local-' + sender.shareId"
            class="stage-item local-preview"
          >
            <div
              class="local-capture-placeholder"
              :class="{ paused: sender.paused.value, 'has-preview': localPreviews[sender.shareId] }"
            >
              <img
                v-if="localPreviews[sender.shareId]"
                class="local-preview-img"
                :src="localPreviews[sender.shareId]!"
                alt=""
                draggable="false"
              />
              <template v-else>
                <span v-if="!sender.paused.value" class="spinner" />
                <Icon v-else name="pause" :size="26" />
                <p>{{ sender.paused.value ? "分享已暂停" : "正在获取本地画面预览…" }}</p>
                <p class="local-capture-hint">
                  {{ sender.paused.value ? "点击暂停按钮继续恢复画面" : "共享期间约每秒刷新一次实时预览" }}
                </p>
              </template>
              <div v-if="sender.paused.value && localPreviews[sender.shareId]" class="stage-paused">
                <Icon name="pause" :size="26" />
                <span>分享已暂停</span>
              </div>
            </div>
            <div class="stage-overlay top-left">
              <span class="live-chip">{{ sender.paused.value ? "已暂停" : "P2P 分享中" }}</span>
              <span class="stage-source">{{ sender.sourceName.value || "屏幕" }}</span>
            </div>
            <div class="stage-overlay bottom-left">
              <span class="peer-chip">
                {{ sender.hardware.value ? "H.264 硬件" : sender.codec.value === "h264" ? "H.264 软件" : "VP8" }}
                · {{ Math.max(0, Math.round(sender.bitrate.value / 1000)) }} kbps
              </span>
            </div>
            <div class="stage-overlay bottom-right stage-actions">
              <span class="peer-chip">直连 {{ sender.connected.value }}/{{ sender.totalPeers.value }}</span>
              <button
                class="stage-action-btn"
                :title="sender.paused.value ? '恢复分享' : '暂停分享'"
                :aria-label="sender.paused.value ? '恢复分享' : '暂停分享'"
                @click="togglePauseShare(sender)"
              >
                <Icon :name="sender.paused.value ? 'play' : 'pause'" :size="14" />
              </button>
              <button
                class="stage-action-btn danger"
                title="停止这路分享"
                aria-label="停止这路分享"
                @click="stopShareById(sender.shareId)"
              >
                <Icon name="square" :size="12" />
              </button>
            </div>
          </div>

          <!-- 远端成员正在 P2P 分享（支持多路） -->
          <div v-for="entry in remoteP2p" :key="entry.key" class="stage-item remote-p2p">
            <video
              :ref="(el) => setRemoteVideoEl(entry.key, el)"
              class="stage-video"
              playsinline
              autoplay
              controls
            />
            <div v-if="entry.phase !== 'connected'" class="stage-connecting">
              <span v-if="entry.phase !== 'failed'" class="spinner" />
              <p>
                {{
                  entry.phase === "failed"
                    ? "P2P 直连失败，已请求对方切换到声网…"
                    : "正在与分享者建立 P2P 直连…"
                }}
              </p>
            </div>
            <div v-if="entry.paused" class="stage-paused">
              <Icon name="pause" :size="26" />
              <span>分享已暂停</span>
            </div>
            <div class="stage-overlay top-left">
              <span class="live-chip">{{ entry.paused ? "已暂停" : "P2P 直连" }}</span>
              <span class="stage-source">{{ entry.sharerName }} · {{ entry.sourceName }}</span>
            </div>
          </div>

          <!-- 声网模式：复用原有 ShareStage 渲染 -->
          <div v-if="agoraShares.length > 0" class="stage-item agora-stage">
            <ShareStage
              :shares="agoraShares"
              :suspended="shareOverlaySuspended"
              :mic-muted="muted"
              :speaker-muted="speakerMuted || speakerVolume === 0"
              :voice-joined="!!voice"
        :pip-supported="true"
              :pip-active="pipOpen"
              @toast="handleStageToast"
              @switch-source="openAgoraDialog('switch')"
              @toggle-mute="toggleMute"
              @toggle-speaker-mute="toggleSpeakerMute"
              @toggle-pip="togglePip"
            />
          </div>
        </div>

        <!-- 空舞台 -->
        <div v-else class="stage-empty">
          <div class="empty-art"><Icon name="screen-share" :size="30" /></div>
          <h2>还没有人在分享屏幕</h2>
          <p>点击右侧「分享屏幕」开始。分享优先声网，声网不可用时自动改用 P2P 直连兜底。</p>
          <p class="empty-hint">
            Web 仅观看端：
            <a :href="watchUrl" target="_blank" rel="noreferrer">{{ watchLinkLabel }}</a>
            输入房间码即可观看屏幕和收听语音。
          </p>
        </div>
      </section>

      <aside class="side">
        <section class="side-card members-card">
          <header class="side-head">
            <h3>房间成员</h3>
            <span class="count">{{ peers.length }}</span>
          </header>
          <ul class="peer-list">
            <li
              v-for="peer in sortedPeers"
              :key="peer.userId"
              class="peer-item"
              :class="{ 'peer-item-menuable': peer.userId !== selfId }"
              @contextmenu="openPeerMenu(peer, $event)"
            >
              <span class="peer-avatar">{{ initial(peer.name) }}</span>
              <span class="peer-name truncate">{{ peer.name }}</span>
              <span v-if="peer.userId === selfId" class="peer-tag me">我</span>
              <span v-if="peer.role === 'viewer'" class="peer-tag viewer">观看端</span>
            </li>
            <li v-if="peers.length === 0" class="peer-empty">等待成员加入…</li>
          </ul>
        </section>

        <section class="side-card voice-card">
          <div class="voice-hero" :class="{ connected: voice }">
            <span class="voice-hero-icon">
              <Icon name="headphones" :size="17" />
            </span>
            <div class="voice-hero-text">
              <strong>{{ voice ? "语音已连接" : "语音未连接" }}</strong>
              <span class="truncate">{{ voice ? voiceStatusText : "加入语音，和房间里的朋友聊聊" }}</span>
            </div>
            <span v-if="voice" class="voice-hero-dot" :class="{ muted }" />
          </div>

          <div v-if="!voice" class="voice-join">
            <button class="btn btn-primary voice-join-btn" :disabled="voiceBusy" @click="joinVoice()">
              <span v-if="voiceBusy" class="spinner sm" />
              <Icon v-else name="headphones" :size="15" />
              {{ voiceBusy ? "正在加入语音…" : "加入语音" }}
            </button>
          </div>

          <template v-else>
            <div class="voice-dock" role="toolbar" aria-label="语音控制">
              <div
                class="dock-item"
                @mouseenter="onDockEnter('mic', $event)"
                @mouseleave="onDockLeave"
                @focusin="onDockEnter('mic', $event)"
                @focusout="onDockLeave"
              >
                <button
                  class="dock-btn"
                  :class="{ 'is-danger': muted }"
                  :title="muted ? '取消静音' : '静音'"
                  :aria-label="muted ? '取消静音' : '静音'"
                  :aria-pressed="muted"
                  @click.stop="onDockButton('mic', $event)"
                >
                  <Icon :name="muted ? 'mic-off' : 'mic'" :size="17" />
                </button>
                <span class="dock-label">{{ muted ? "已静音" : "麦克风" }}</span>
              </div>

              <div
                class="dock-item"
                @mouseenter="onDockEnter('speaker', $event)"
                @mouseleave="onDockLeave"
                @focusin="onDockEnter('speaker', $event)"
                @focusout="onDockLeave"
              >
                <button
                  class="dock-btn"
                  :class="{ 'is-danger': speakerMuted }"
                  :title="speakerMuted ? '取消扬声器静音' : '静音扬声器'"
                  :aria-label="speakerMuted ? '取消扬声器静音' : '静音扬声器'"
                  :aria-pressed="speakerMuted"
                  @click.stop="onDockButton('speaker', $event)"
                >
                  <Icon
                    :name="speakerMuted || speakerVolume === 0 ? 'volume-x' : speakerVolume < 50 ? 'volume-1' : 'volume-2'"
                    :size="17"
                  />
                </button>
                <span class="dock-label">{{ speakerMuted ? "已静音" : "扬声器" }}</span>
              </div>

              <div
                class="dock-item"
                @mouseenter="onDockEnter('noise', $event)"
                @mouseleave="onDockLeave"
                @focusin="onDockEnter('noise', $event)"
                @focusout="onDockLeave"
              >
                <button
                  class="dock-btn"
                  :class="{ active: noiseMode !== 'off' }"
                  :disabled="noiseBusy"
                  title="降噪等级"
                  aria-label="降噪等级"
                  @click.stop="onDockButton('noise', $event)"
                >
                  <Icon name="sliders-horizontal" :size="17" />
                </button>
                <span class="dock-label">降噪</span>
              </div>

              <div
                class="dock-item"
                @mouseenter="onDockEnter('music', $event)"
                @mouseleave="onDockLeave"
                @focusin="onDockEnter('music', $event)"
                @focusout="onDockLeave"
              >
                <button
                  class="dock-btn"
                  :class="{ active: music?.active }"
                  title="共享音乐 / 应用音频"
                  aria-label="共享音乐 / 应用音频"
                  @click.stop="onDockButton('music', $event)"
                >
                  <Icon name="music" :size="17" />
                </button>
                <span class="dock-label">{{ music?.active ? "音乐中" : "音乐" }}</span>
              </div>

              <div class="dock-item">
                <button
                  class="dock-btn"
                  :class="{ active: iAmSharing }"
                  :disabled="shareStarting"
                  :title="iAmSharing ? '停止屏幕分享' : '共享屏幕'"
                  :aria-label="iAmSharing ? '停止屏幕分享' : '共享屏幕'"
                  @click="startShare()"
                >
                  <span v-if="shareStarting" class="spinner sm" />
                  <Icon v-else name="screen-share" :size="17" />
                </button>
                <span class="dock-label">{{ shareStarting ? "启动中" : iAmSharing ? "停止共享" : "共享屏幕" }}</span>
              </div>

              <div class="dock-item">
                <button
                  class="dock-btn"
                  :class="{ 'is-danger': recording }"
                  :title="recording ? '停止录音' : '开始录音'"
                  :aria-label="recording ? '停止录音' : '开始录音'"
                  @click="toggleRecording"
                >
                  <Icon name="circle-dot" :size="17" />
                </button>
                <span class="dock-label">{{ recording ? "录音中" : "录音" }}</span>
              </div>
            </div>

          </template>

          <p v-if="shareErrorText" class="share-error">{{ shareErrorText }}</p>
          <p v-if="voiceError" class="voice-error">{{ voiceError }}</p>
        </section>
      </aside>
    </main>

    <ScreenShareDialog
      v-if="agoraDialogMode"
      :busy="agoraShareBusy"
      :error="agoraDialogError"
      @close="closeAgoraDialog"
      @start="onAgoraDialogStart"
    />
    <P2PSourceDialog
      v-if="sourcePickerOpen"
      :busy="shareStarting"
      @close="closeSourcePicker"
      @start="onSourcePicked"
    />
    <Teleport to="body">
      <div
        v-if="openPop && voice"
        class="voice-popover"
        :class="[`pop-${popPlacement}`, `pop-${openPop}`]"
        :style="popStyle"
        data-screen-hole
        @mouseenter="keepPop"
        @mouseleave="scheduleHidePop"
        @click.stop
      >
        <template v-if="openPop === 'mic' || openPop === 'speaker'">
          <div class="pop-title-row">
            <span class="voice-pop-label">{{ openPop === "mic" ? "麦克风音量" : "扬声器音量" }}</span>
            <span class="voice-pop-value">{{ (openPop === "mic" ? micVolume : speakerVolume) }}%</span>
          </div>
          <div class="pop-slider">
            <Icon :name="openPop === 'mic' ? 'mic' : 'volume-2'" :size="14" />
            <input
              v-if="openPop === 'mic'"
              class="voice-slider"
              type="range"
              min="0"
              max="100"
              v-model.number="micVolume"
              @input="applyMicVolume"
            />
            <input
              v-else
              class="voice-slider"
              type="range"
              min="0"
              max="100"
              v-model.number="speakerVolume"
              @input="applySpeakerVolume"
            />
          </div>
        </template>

        <template v-else-if="openPop === 'noise'">
          <span class="voice-pop-label">降噪等级</span>
          <div class="noise-options">
            <button
              v-for="item in NOISE_MODES"
              :key="item.key"
              type="button"
              class="noise-option"
              :class="{ active: noiseMode === item.key }"
              @click="setNoiseMode(item.key)"
            >
              {{ item.label }}
            </button>
          </div>
        </template>

        <template v-else-if="openPop === 'music'">
          <div class="music-head">
            <span class="voice-pop-label">音乐共享</span>
            <button
              v-if="music?.active"
              type="button"
              class="music-stop"
              :disabled="musicBusy"
              @click="stopMusic"
            >
              停止共享
            </button>
          </div>

          <div v-if="music?.active" class="music-now">
            <span class="music-now-dot" />
            <span class="truncate">
              正在共享：{{ music.label || (music.kind === "system" ? "系统音频" : music.appName || "应用音频") }}
            </span>
          </div>

          <button
            type="button"
            class="music-option"
            :class="{ active: music?.active && music.kind === 'system' }"
            :disabled="musicBusy"
            @click="startMusicSystem"
          >
            <Icon name="volume-2" :size="15" />
            <span>共享系统音频</span>
          </button>

          <div class="music-section">共享单个应用的音频</div>
          <div class="music-apps">
            <div v-if="musicAppsLoading" class="music-empty">
              <span class="spinner sm" aria-hidden="true" />
              正在查找应用…
            </div>
            <div v-else-if="musicApps.length === 0" class="music-empty">没有找到可共享音频的应用</div>
            <template v-else>
              <button
                v-for="app in musicApps"
                :key="app.processId"
                type="button"
                class="music-option"
                :class="{
                  active:
                    music?.active && music.kind === 'app' && music.processId === app.processId,
                }"
                :disabled="musicBusy"
                @click="startMusicApp(app)"
              >
                <Icon name="app-window" :size="15" />
                <span class="truncate">{{ app.appName }}</span>
              </button>
            </template>
          </div>
          <button type="button" class="music-refresh" :disabled="musicAppsLoading" @click="refreshMusicApps">
            <Icon name="refresh" :size="12" />
            刷新应用列表
          </button>
        </template>
      </div>
    </Teleport>

    <Teleport to="body">
      <div
        v-if="peerMenu"
        class="peer-menu"
        :style="{ left: peerMenu.x + 'px', top: peerMenu.y + 'px' }"
        @click.stop
      >
        <div class="peer-menu-title">{{ peerMenu.name }} 的收听音量</div>
        <div class="peer-menu-row">
          <Icon name="volume-2" :size="14" />
          <input
            class="voice-slider"
            type="range"
            min="0"
            max="300"
            step="5"
            :value="peerMenu.volume"
            @input="onPeerVolumeInput"
          />
          <span class="peer-menu-value">{{ peerMenu.volume }}%</span>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.room {
  display: flex;
  flex-direction: column;
  height: 100%;
  width: 100%;
  min-height: 0;
  background: var(--bg);
}

.room-bar {
  flex: none;
  height: 52px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 0 18px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}

.room-id {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.room-tag {
  flex: none;
  font-size: 11.5px;
  font-weight: 620;
  color: var(--text-3);
  letter-spacing: 0.06em;
}

.room-code {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 15px;
  font-weight: 650;
  color: var(--text);
  cursor: pointer;
  text-align: left;
  line-height: 1.4;
  max-width: min(46vw, 380px);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 3px 9px;
  border-radius: 8px;
  background: var(--surface-2);
  border: 1px solid var(--border);
  -webkit-tap-highlight-color: transparent;
  transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
}
.room-code:hover,
.room-code:focus-visible {
  border-color: var(--accent);
  color: var(--accent);
  outline: none;
}
.room-code:active {
  background: color-mix(in srgb, var(--accent) 14%, var(--surface-2));
}

.room-tools {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}

.ws-badge {
  cursor: pointer;
  border: 1px solid var(--border);
  background: var(--surface);
}

.banner {
  flex: none;
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 10px 18px 0;
  padding: 8px 12px;
  border-radius: var(--r-md);
  font-size: 12.5px;
  border: 1px solid var(--border);
  background: var(--surface);
}

.banner.tone-ok {
  color: var(--ok, #1f8f5f);
  border-color: color-mix(in srgb, var(--ok, #1f8f5f) 35%, var(--border));
}
.banner.tone-warn {
  color: var(--warn, #9a6a00);
  border-color: color-mix(in srgb, var(--warn, #9a6a00) 35%, var(--border));
}
.banner.tone-bad {
  color: var(--danger, #d93025);
  border-color: color-mix(in srgb, var(--danger, #d93025) 35%, var(--border));
}

.room-main {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 296px;
  gap: 14px;
  padding: 14px 18px 18px;
}

.stage {
  position: relative;
  min-width: 0;
  min-height: 0;
  display: flex;
  border-radius: var(--r-xl);
  border: 1px solid var(--border);
  background: var(--surface-2);
  overflow: hidden;
}

.stage-item {
  position: relative;
  min-width: 0;
  min-height: 0;
  display: flex;
  overflow: hidden;
  border-radius: var(--r-lg);
  background: #0a0a0c;
}

.stage-grid {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  grid-auto-rows: minmax(0, 1fr);
  gap: 8px;
  padding: 8px;
}

.stage-video {
  width: 100%;
  height: 100%;
  object-fit: contain;
  background: #000;
}

.stage-overlay {
  position: absolute;
  display: flex;
  align-items: center;
  gap: 8px;
  pointer-events: none;
  font-size: 12px;
}

.stage-overlay.top-left {
  top: 12px;
  left: 12px;
}

.stage-overlay.bottom-right {
  right: 12px;
  bottom: 12px;
}

.stage-overlay.bottom-left {
  left: 12px;
  bottom: 12px;
}

.stage-actions {
  pointer-events: auto;
}

.stage-action-btn {
  width: 28px;
  height: 28px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.18);
  background: rgba(10, 10, 12, 0.78);
  color: #fff;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 140ms ease, transform 140ms ease;
}

.stage-action-btn:hover {
  background: rgba(40, 40, 48, 0.92);
  transform: translateY(-1px);
}

.stage-action-btn.danger:hover {
  background: rgba(217, 48, 37, 0.9);
}

.stage-paused {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: rgba(8, 8, 10, 0.62);
  color: #fff;
  font-size: 13px;
  font-weight: 600;
  pointer-events: none;
}

.local-capture-placeholder.paused {
  opacity: 0.82;
}

.live-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  background: rgba(10, 10, 12, 0.72);
  color: #fff;
  font-size: 11px;
  font-weight: 620;
  letter-spacing: 0.02em;
}

.stage-source {
  color: #fff;
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.7);
  max-width: 40vw;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.peer-chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 8px;
  border-radius: 999px;
  background: rgba(10, 10, 12, 0.72);
  color: #fff;
  font-size: 11px;
}

.stage-connecting {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  background: rgba(8, 8, 10, 0.55);
  color: #fff;
  font-size: 13px;
  text-align: center;
  padding: 20px;
}

.local-capture-placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  text-align: center;
  background: #141b24;
  color: #e9f3f8;
  font-size: 14px;
  font-weight: 600;
}

.local-capture-placeholder.has-preview {
  padding: 0;
  background: #0b0b0d;
}

.local-preview-img {
  width: 100%;
  height: 100%;
  display: block;
  object-fit: contain;
}

.local-capture-hint {
  margin: 0;
  font-size: 12px;
  font-weight: 400;
  opacity: 0.62;
}

.stage-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 28px;
  text-align: center;
}

.empty-art {
  width: 64px;
  height: 64px;
  border-radius: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--accent);
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
  margin-bottom: 4px;
}

.stage-empty h2 {
  font-size: 17px;
}

.stage-empty p {
  max-width: 420px;
  font-size: 12.5px;
  color: var(--text-3);
  line-height: 1.6;
}

.empty-hint a {
  color: var(--accent);
  text-decoration: underline;
}

.side {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
  overflow: auto;
}

.side-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 13px;
  border-radius: var(--r-lg);
  border: 1px solid var(--border);
  background: var(--surface);
}

.members-card {
  flex: 1;
  min-height: 140px;
  overflow: hidden;
}

.side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex: none;
}

.side-head h3 {
  font-size: 12.5px;
  font-weight: 650;
  color: var(--text-2);
  letter-spacing: 0.02em;
}

.count {
  font-size: 11.5px;
  color: var(--text-3);
  font-variant-numeric: tabular-nums;
}

.peer-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow: auto;
  min-height: 0;
  flex: 1;
}

.peer-item {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 4px 6px;
  border-radius: 9px;
}

.peer-item:hover {
  background: var(--surface-2);
}

.peer-avatar {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11.5px;
  font-weight: 650;
  color: var(--accent);
  background: var(--accent-soft);
  border: 1px solid var(--accent-border);
}

.peer-name {
  flex: 1;
  min-width: 0;
  font-size: 12.5px;
}

.peer-tag {
  flex: none;
  font-size: 10px;
  font-weight: 620;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--border);
  color: var(--text-3);
}

.peer-tag.me {
  color: var(--accent);
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.peer-empty {
  padding: 8px 4px;
  font-size: 12px;
  color: var(--text-3);
}

.voice-hero {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 10px;
  border-radius: 12px;
  border: 1px solid var(--border-subtle);
  background: var(--surface-2);
  transition: border-color 0.2s ease, background 0.2s ease;
}

.voice-hero.connected {
  border-color: color-mix(in srgb, #23a55a 30%, var(--border));
  background: linear-gradient(
    135deg,
    color-mix(in srgb, #23a55a 10%, var(--surface-2)),
    var(--surface-2)
  );
}

.voice-hero-icon {
  flex: none;
  width: 34px;
  height: 34px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text-2);
}

.voice-hero.connected .voice-hero-icon {
  color: #23a55a;
}

.voice-hero-text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.voice-hero-text strong {
  font-size: 13px;
  font-weight: 650;
  color: var(--text);
}

.voice-hero-text span {
  font-size: 11.5px;
  color: var(--text-3);
}

.voice-hero-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #23a55a;
  box-shadow: 0 0 0 3px color-mix(in srgb, #23a55a 22%, transparent);
}

.voice-hero-dot.muted {
  background: var(--danger, #d93025);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--danger, #d93025) 22%, transparent);
}

.voice-join {
  display: flex;
}

.voice-join-btn {
  flex: 1;
  justify-content: center;
  height: 38px;
}

.voice-dock {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 2px;
  padding: 6px 0 0;
}

.dock-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.dock-btn {
  width: 38px;
  height: 38px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid transparent;
  border-radius: 12px;
  background: var(--surface-2);
  color: var(--text-2);
  cursor: pointer;
  transition:
    border-color 0.16s ease,
    background 0.16s ease,
    color 0.16s ease,
    transform 0.16s ease;
}

.dock-btn:hover:not(:disabled),
.dock-item:focus-within .dock-btn:not(:disabled) {
  border-color: var(--border);
  background: var(--surface-3);
  color: var(--text);
  transform: translateY(-1px);
}

.dock-btn.active {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}

.dock-btn.is-danger {
  border-color: var(--danger, #d93025);
  background: var(--danger, #d93025);
  color: var(--accent-contrast, #fff);
}

.dock-btn.is-danger:hover:not(:disabled),
.dock-item:focus-within .dock-btn.is-danger:not(:disabled) {
  border-color: var(--danger-hover, var(--danger, #d93025));
  background: var(--danger-hover, var(--danger, #d93025));
  color: var(--accent-contrast, #fff);
}

.dock-btn.is-danger.active {
  border-color: var(--danger, #d93025);
  background: var(--danger, #d93025);
  color: var(--accent-contrast, #fff);
}

.dock-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.dock-label {
  font-size: 10.5px;
  color: var(--text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.voice-popover {
  position: fixed;
  z-index: 900;
  width: 220px;
  padding: 12px;
  border-radius: 14px;
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.28);
  animation: voicePopFade 0.16s ease both;
}

.voice-popover.pop-top {
  transform: translateY(-100%);
}

.voice-popover.pop-music {
  width: 280px;
}

@keyframes voicePopFade {
  from {
    opacity: 0;
  }
  to {
    opacity: 1;
  }
}

.pop-title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.pop-slider {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text-3);
}

.voice-pop-label {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-3);
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.voice-pop-value {
  font-size: 11.5px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}

.voice-slider {
  width: 100%;
  accent-color: var(--accent);
  cursor: pointer;
}

.noise-options {
  display: flex;
  gap: 4px;
  margin-top: 8px;
  padding: 3px;
  border-radius: 9px;
  background: var(--surface-2);
  border: 1px solid var(--border);
}

.noise-option {
  flex: 1;
  height: 26px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-3);
  font-size: 11.5px;
  cursor: pointer;
  transition: background 0.16s ease, color 0.16s ease;
}

.noise-option:hover {
  color: var(--text);
}

.noise-option.active {
  background: var(--accent);
  color: #fff;
  font-weight: 600;
}

.music-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.music-stop {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--danger, #d93025);
  font-size: 11.5px;
  cursor: pointer;
}

.music-stop:disabled {
  opacity: 0.5;
}

.music-now {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 8px;
  margin-bottom: 8px;
  border-radius: 8px;
  background: color-mix(in srgb, #23a55a 10%, var(--surface-2));
  color: var(--text-2);
  font-size: 11.5px;
}

.music-now-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #23a55a;
}

.music-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  text-align: left;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}

.music-option:hover:not(:disabled) {
  background: var(--surface-2);
  color: var(--text);
}

.music-option.active {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}

.music-option:disabled {
  opacity: 0.5;
  cursor: default;
}

.music-section {
  margin: 9px 2px 4px;
  font-size: 10.5px;
  color: var(--text-3);
  letter-spacing: 0.04em;
}

.music-apps {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 150px;
  overflow: auto;
}

.music-empty {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px;
  font-size: 11.5px;
  color: var(--text-3);
}

.music-refresh {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-top: 6px;
  padding: 4px 2px;
  border: 0;
  background: transparent;
  color: var(--text-3);
  font-size: 11px;
  cursor: pointer;
}

.music-refresh:hover:not(:disabled) {
  color: var(--text);
}

.peer-item-menuable {
  cursor: context-menu;
}

.peer-menu {
  position: fixed;
  z-index: 950;
  min-width: 190px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--border);
  background: var(--surface);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.25);
}

.peer-menu-title {
  margin-bottom: 8px;
  font-size: 11.5px;
  color: var(--text-3);
}

.peer-menu-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.peer-menu-value {
  min-width: 34px;
  text-align: right;
  font-size: 11.5px;
  color: var(--text-2);
  font-variant-numeric: tabular-nums;
}

.voice-error,
.share-error {
  font-size: 12px;
  color: var(--danger, #d93025);
  line-height: 1.5;
  word-break: break-word;
}

.share-hint {
  font-size: 11.5px;
  color: var(--text-3);
  line-height: 1.55;
}

.agora-stage {
  background: #0a0a0c;
  display: flex;
  min-height: 0;
}

@media (max-width: 860px) {
  .room-bar {
    height: auto;
    min-height: 0;
    flex-wrap: wrap;
    padding: 7px 10px 6px;
    gap: 6px 8px;
  }
  .room-id {
    flex: 1 1 100%;
    gap: 6px;
    min-width: 0;
  }
  .room-tag {
    font-size: 11px;
  }
  .room-code {
    max-width: 100%;
    min-width: 0;
    flex: 1 1 auto;
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
    word-break: break-all;
    line-height: 1.35;
    font-size: 14px;
    padding: 4px 8px;
  }
  .share-link-btn {
    flex: none;
    padding: 0 8px;
    height: 30px;
    font-size: 12px;
  }
  .room-tools {
    flex: 1 1 100%;
    justify-content: flex-end;
    gap: 6px;
  }
  .room-tools .ws-badge {
    margin-right: auto;
  }
  .room-tools .btn-danger {
    padding: 0 10px;
  }
  .room-main {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: minmax(180px, 1fr) auto;
    padding: 10px 12px 12px;
    gap: 10px;
  }
  .side {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    overflow: visible;
  }
  .members-card {
    grid-column: 1 / -1;
    min-height: 0;
    max-height: 150px;
  }
  .peer-list {
    flex-direction: row;
    flex-wrap: wrap;
    overflow: visible;
  }
  .peer-item {
    flex: 0 0 auto;
    padding-right: 10px;
  }
  .stage-source {
    max-width: 55vw;
  }
}

@media (max-width: 420px) {
  .share-link-label {
    display: none;
  }
  .share-link-btn {
    padding: 0 7px;
  }
}
</style>
