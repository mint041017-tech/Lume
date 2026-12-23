<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import AgoraRTC, {
  type IAgoraRTCClient,
  type IAgoraRTCRemoteUser,
  type ILocalAudioTrack,
  type IRemoteVideoTrack,
} from "agora-rtc-sdk-ng";
import {
  ApiError,
  getConfig,
  getRoom,
  getToken,
  randomId,
  randomNickname,
  roomWsUrls,
  type Peer,
  type ShareState,
  type TokenTicket,
} from "./api";
import logoColor from "./assets/lume-logo-color.png";
import logoLight from "./assets/lume-logo-light.png";

AgoraRTC.setLogLevel(2);

type Theme = "light" | "dark";
const THEME_KEY = "lume:theme";
function readStoredTheme(): Theme | null {
  try {
    const value = localStorage.getItem(THEME_KEY);
    return value === "dark" || value === "light" ? value : null;
  } catch {
    return null;
  }
}
const theme = ref<Theme>(
  readStoredTheme() ??
    (window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
);
const logoSrc = computed(() => (theme.value === "dark" ? logoLight : logoColor));
function applyTheme(next: Theme) {
  theme.value = next;
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next;
  try {
    localStorage.setItem(THEME_KEY, next);
  } catch {
    // ignore
  }
}
function toggleTheme() {
  applyTheme(theme.value === "dark" ? "light" : "dark");
}
applyTheme(theme.value);

type Phase = "lobby" | "joining" | "joined";
type Credential = "primary" | "backup";
type P2PState = "idle" | "connecting" | "connected" | "failed";

interface ShareEntry {
  key: string;
  shareId: string;
  sharerId: string;
  sharerName: string;
  sourceName: string;
  mode: "p2p" | "agora";
  /** 声网分享发布者的 Agora uid（服务端 share-start 登记，用于匹配远端视频轨）。 */
  agoraUid: number | null;
  paused: boolean;
  p2pState: P2PState;
  usingAgora: boolean;
  stream: MediaStream | null;
  hasAgoraVideo: boolean;
}

interface P2PRuntime {
  pc: RTCPeerConnection | null;
  session: number;
  timer: number | null;
  pendingIce: RTCIceCandidateInit[];
  remoteDescSet: boolean;
}

const phase = ref<Phase>("lobby");
const roomCode = ref("");
const nickname = ref(localStorage.getItem("lume.viewer.name") || randomNickname());
const roomMeta = ref<{ code: string; createdAt: number } | null>(null);
const roomChecked = ref(false);
const roomExists = ref(false);
const checkingRoom = ref(false);
const lobbyError = ref("");
const joining = ref(false);

const selfId = ref("");
const peers = ref<Peer[]>([]);
const otherPeers = computed(() => peers.value.filter((p) => p.userId !== selfId.value));
const shares = ref<ShareEntry[]>([]);
const liveShares = computed(() => shares.value);

function shareModeLabel(entry: ShareEntry): string {
  if (entry.mode === "agora" || entry.usingAgora) return "声网";
  if (entry.p2pState === "connected") return "P2P 兜底";
  if (entry.p2pState === "failed") return "声网";
  return "P2P 连接中";
}

function shareModeClass(entry: ShareEntry): string {
  if (entry.p2pState === "connected" && entry.mode === "p2p") return "ok";
  if (entry.p2pState === "failed" || entry.usingAgora || entry.mode === "agora") return "warn";
  return "info";
}

function stageHintFor(entry: ShareEntry): string {
  if (entry.paused) return "";
  if (entry.mode === "agora") return entry.hasAgoraVideo ? "" : "等待声网画面…";
  if (entry.mode === "p2p" && entry.p2pState === "connecting") return "正在建立 P2P 直连（兜底）…";
  if (entry.mode === "p2p" && entry.p2pState === "connected" && !entry.stream) return "正在接收画面…";
  if (entry.usingAgora || entry.p2pState === "failed") {
    if (!entry.hasAgoraVideo) return "等待声网画面（兜底）…";
  }
  return "";
}

const wsConnected = ref(false);
const wsRetrying = ref(false);
const copied = ref(false);

const agoraStatus = ref<"idle" | "joining" | "joined" | "error">("idle");
const agoraError = ref("");
const credentialUsed = ref<Credential | "">("");
const hasRemoteAudio = ref(false);
const soundBlocked = ref(false);
const mutedByUser = ref(false);
type MicState = "off" | "starting" | "on";
const micState = ref<MicState>("off");
const micMuted = ref(false);
const micError = ref("");
/** 桌面端画中画小窗以 ?pip=1 打开本页：自动入房、只显示画面。 */
const pipMode = new URLSearchParams(location.search).get("pip") === "1";
const pipEnabled = typeof document !== "undefined" && "pictureInPictureEnabled" in document && document.pictureInPictureEnabled;

const videoEls = new Map<string, HTMLVideoElement>();
const agoraContainers = new Map<string, HTMLElement>();
const stageRef = ref<HTMLElement | null>(null);
const isFullscreen = ref(false);

function toggleFullscreen() {
  const el = stageRef.value;
  if (!el) return;
  if (document.fullscreenElement) {
    void document.exitFullscreen().catch(() => {});
  } else {
    void el.requestFullscreen?.().catch(() => {});
  }
}

function syncFullscreen() {
  isFullscreen.value = document.fullscreenElement === stageRef.value;
}

async function togglePictureInPicture(entry: ShareEntry) {
  try {
    if (document.pictureInPictureElement) {
      await document.exitPictureInPicture();
      return;
    }
    let video: HTMLVideoElement | null = null;
    if (entry.mode === "agora" || entry.usingAgora) {
      const container = agoraContainers.get(entry.key);
      video = container?.querySelector("video") ?? null;
      if (!video) video = videoEls.get(entry.key) ?? null;
    } else {
      video = videoEls.get(entry.key) ?? null;
    }
    if (video && document.pictureInPictureEnabled) await video.requestPictureInPicture();
  } catch (err) {
    console.warn("[lume] 画中画打开失败", err);
  }
}
const agoraVideoTracks = new Map<string, IRemoteVideoTrack>();
const agoraPlaying = new Set<string>();
/** 声网分享迟迟没有画面的兜底看门狗（entry.key -> timer）。 */
const agoraFallbackTimers = new Map<string, number>();
const runtimes = new Map<string, P2PRuntime>();
let sessionCounter = 0;

let agoraClient: IAgoraRTCClient | null = null;
let localAudioTrack: ILocalAudioTrack | null = null;
let ws: WebSocket | null = null;
let wsClosedByUs = false;
let wsReconnectTimer: number | null = null;
let wsReconnectAttempts = 0;
let wsUrlIndex = 0;
let wsPreferredUrl = "";
let wsConnectTimer: number | null = null;
let pingTimer: number | null = null;
let checkTimer: number | null = null;
/** 最近一次收到服务器消息（含 pong）的时间，用于识别“假在线”的死连接。 */
let lastServerActivity = 0;
let agoraRejoinTimer: number | null = null;
let agoraRejoinAttempts = 0;

let stunServers: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

const selfName = computed(() => nickname.value);
const peerInitial = (p: Peer) => (p.name || "访").slice(0, 1).toUpperCase();

function credentialLabel(cred: string): string {
  return cred === "backup" ? "备用声网线路" : "主用声网线路";
}

function storeName() {
  localStorage.setItem("lume.viewer.name", nickname.value.trim());
}

function readRoomFromUrl() {
  const fromQuery = new URLSearchParams(location.search).get("room");
  if (fromQuery) {
    roomCode.value = fromQuery.trim();
    void checkRoom();
    return;
  }
  const match = /^\/room\/([^/]+)\/?$/.exec(location.pathname);
  if (match) {
    try {
      roomCode.value = decodeURIComponent(match[1]).trim();
      void checkRoom();
    } catch {
      // ignore
    }
  }
}

async function checkRoom() {
  const code = roomCode.value.trim();
  lobbyError.value = "";
  if (!code) {
    roomChecked.value = false;
    roomExists.value = false;
    roomMeta.value = null;
    return;
  }
  checkingRoom.value = true;
  try {
    const info = await getRoom(code);
    if (roomCode.value.trim() !== code) return;
    roomExists.value = true;
    roomChecked.value = true;
    roomMeta.value = { code: info.code, createdAt: info.createdAt };
  } catch (err) {
    if (roomCode.value.trim() !== code) return;
    roomExists.value = false;
    roomChecked.value = true;
    roomMeta.value = null;
    lobbyError.value = err instanceof ApiError ? err.message : "无法连接到服务器，请稍后重试";
  } finally {
    checkingRoom.value = false;
  }
}

function scheduleRoomCheck() {
  if (checkTimer) window.clearTimeout(checkTimer);
  lobbyError.value = "";
  if (!roomCode.value.trim()) {
    roomChecked.value = false;
    roomExists.value = false;
    return;
  }
  checkTimer = window.setTimeout(() => void checkRoom(), 350);
}

async function joinRoom() {
  if (joining.value) return;
  const code = roomCode.value.trim();
  const name = nickname.value.trim().slice(0, 32);
  if (!code) {
    lobbyError.value = "请输入房间码";
    return;
  }
  if (!name) {
    lobbyError.value = "请输入昵称";
    return;
  }
  joining.value = true;
  lobbyError.value = "";
  agoraError.value = "";
  try {
    const info = await getRoom(code);
    roomMeta.value = { code: info.code, createdAt: info.createdAt };
    nickname.value = name;
    storeName();
    selfId.value = randomId("v");
    phase.value = "joining";
    connectSocket();
    await joinAgora();
    phase.value = "joined";
  } catch (err) {
    cleanup();
    lobbyError.value = err instanceof ApiError ? err.message : err instanceof Error ? err.message : "加入房间失败";
  } finally {
    joining.value = false;
  }
}

function leaveRoom() {
  cleanup();
  roomExists.value = true;
  roomChecked.value = true;
}

/* ---------------- Agora: 语音 + 屏幕分享（优先） ---------------- */

async function tryJoinAgora(credential: Credential): Promise<{ client: IAgoraRTCClient; ticket: TokenTicket }> {
  const ticket = await getToken(roomMeta.value!.code, {
    userId: selfId.value,
    role: "viewer",
    credential,
  });
  // 桌面端/Android 原生端都在 LIVE_BROADCASTING 频道模式下发布音视频；
  // 网页端必须使用 live 模式才能互通（rtc/communication 模式收不到原生端画面）。
  const client = AgoraRTC.createClient({ mode: "live", codec: "vp8" });
  bindAgoraEvents(client);
  try {
    await client.join(ticket.appId, ticket.channelName, ticket.token, ticket.userAccount);
    // live 模式下观众不能发布音视频；网页端要能开麦说话，以 host 身份加入。
    // host 同样可以订阅远端语音和屏幕画面。
    await client.setClientRole("host");
  } catch (err) {
    client.removeAllListeners();
    try {
      await client.leave();
    } catch {
      // ignore
    }
    throw err;
  }
  return { client, ticket };
}

async function joinAgora() {
  agoraStatus.value = "joining";
  agoraError.value = "";
  stopAgoraClient();
  let result: { client: IAgoraRTCClient; ticket: TokenTicket } | null = null;
  let primaryError: unknown = null;
  try {
    result = await tryJoinAgora("primary");
  } catch (err) {
    primaryError = err;
    console.warn("[lume] 主用声网加入失败，切换备用线路", err);
  }
  if (!result) {
    try {
      result = await tryJoinAgora("backup");
    } catch (err) {
      agoraStatus.value = "error";
      const detail = primaryError instanceof Error ? primaryError.message : "";
      agoraError.value = `语音加入失败${detail ? `：${detail}` : ""}`;
      throw err instanceof Error ? err : new Error("声网加入失败");
    }
  }
  agoraClient = result.client;
  credentialUsed.value = result.ticket.credential;
  agoraStatus.value = "joined";
  agoraRejoinAttempts = 0;
  for (const user of agoraClient.remoteUsers) {
    if (user.hasAudio) setupAudio(user);
    if (user.hasVideo) setupVideo(user);
  }
  // 重连后重新发布本地麦克风（如果用户此前已开麦）。
  if (localAudioTrack && micState.value === "on") {
    try {
      await agoraClient.publish(localAudioTrack);
      localAudioTrack.setEnabled(!micMuted.value);
    } catch (err) {
      console.warn("[lume] 重连后重新发布麦克风失败", err);
    }
  }
}

function bindAgoraEvents(client: IAgoraRTCClient) {
  client.on("user-published", async (user, mediaType) => {
    try {
      await client.subscribe(user, mediaType);
    } catch (err) {
      console.warn("[lume] 订阅声网媒体失败", err);
      return;
    }
    if (mediaType === "audio") setupAudio(user);
    else setupVideo(user);
  });
  client.on("user-unpublished", (user, mediaType) => {
    if (mediaType === "video") clearAgoraVideo(String(user.uid));
    else refreshAudioState();
  });
  client.on("user-left", (user) => {
    clearAgoraVideo(String(user.uid));
    refreshAudioState();
  });
  client.on("token-privilege-will-expire", async () => {
    try {
      const ticket = await getToken(roomMeta.value!.code, {
        userId: selfId.value,
        role: "viewer",
        credential: (credentialUsed.value || "primary") as Credential,
      });
      await client.renewToken(ticket.token);
    } catch (err) {
      console.warn("[lume] 声网 Token 续期失败", err);
    }
  });
  client.on("connection-state-change", (state) => {
    if (state === "CONNECTED") {
      agoraRejoinAttempts = 0;
      return;
    }
    if (state === "DISCONNECTED") {
      // 声网 SDK 短暂断网时会自行重连；若最终落到 DISCONNECTED，
      // 用新 Token 重建客户端，避免画面和声音永久停在“已连接”。
      scheduleAgoraRejoin();
    }
  });
}

function scheduleAgoraRejoin() {
  if (agoraRejoinTimer !== null || phase.value !== "joined") return;
  const delay = Math.min(1500 * 2 ** Math.min(agoraRejoinAttempts, 3), 10000);
  agoraRejoinAttempts += 1;
  agoraRejoinTimer = window.setTimeout(async () => {
    agoraRejoinTimer = null;
    if (phase.value !== "joined" || !roomMeta.value) return;
    try {
      await joinAgora();
    } catch (err) {
      console.warn("[lume] 声网重连失败，稍后重试", err);
      scheduleAgoraRejoin();
    }
  }, delay);
}

function refreshAudioState() {
  hasRemoteAudio.value = (agoraClient?.remoteUsers ?? []).some((u) => !!u.audioTrack);
}

function setupAudio(user: IAgoraRTCRemoteUser) {
  hasRemoteAudio.value = true;
  try {
    user.audioTrack?.play();
  } catch {
    soundBlocked.value = true;
  }
  if (mutedByUser.value) user.audioTrack?.setVolume(0);
}

function toggleSound() {
  if (soundBlocked.value) {
    for (const user of agoraClient?.remoteUsers ?? []) {
      try {
        user.audioTrack?.play();
      } catch {
        // ignore
      }
    }
    soundBlocked.value = false;
    return;
  }
  mutedByUser.value = !mutedByUser.value;
  for (const user of agoraClient?.remoteUsers ?? []) {
    user.audioTrack?.setVolume(mutedByUser.value ? 0 : 100);
  }
}

/* ---------------- 网页端语音沟通（开麦说话） ---------------- */

function micErrorMessage(err: unknown): string {
  const name = (err as { name?: string } | null)?.name || "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError") {
    return "麦克风权限被拒绝，请在浏览器地址栏允许使用麦克风后重试";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "没有检测到可用的麦克风";
  }
  if (name === "NotReadableError" || name === "TrackStartError") {
    return "麦克风被其他程序占用或无法启动";
  }
  return err instanceof Error && err.message ? err.message : "麦克风开启失败";
}

async function enableMic() {
  if (micState.value !== "off") return;
  const client = agoraClient;
  if (!client || agoraStatus.value !== "joined") {
    micError.value = "语音尚未连接，请稍后再试";
    return;
  }
  micState.value = "starting";
  micError.value = "";
  let track: ILocalAudioTrack | null = null;
  try {
    track = await AgoraRTC.createMicrophoneAudioTrack({
      encoderConfig: "speech_standard",
      AEC: true,
      ANS: true,
      AGC: true,
    });
    // 等待授权期间可能已经离开房间或声网重连换了客户端，此时放弃这次开麦。
    if (phase.value !== "joined" || agoraClient !== client) {
      track.close();
      track = null;
      if (micState.value === "starting") micState.value = "off";
      return;
    }
    // 确保处于 host 角色（重连或异常后可能回到 audience）。
    await client.setClientRole("host");
    await client.publish(track);
    localAudioTrack = track;
    micMuted.value = false;
    track.setEnabled(true);
    micState.value = "on";
  } catch (err) {
    if (track) {
      try {
        await client.unpublish(track);
      } catch {
        // ignore
      }
      try {
        track.close();
      } catch {
        // ignore
      }
    }
    micState.value = "off";
    micError.value = micErrorMessage(err);
  }
}

function toggleMic() {
  if (micState.value === "starting") return;
  if (micState.value === "off") {
    void enableMic();
    return;
  }
  if (!localAudioTrack) return;
  micMuted.value = !micMuted.value;
  localAudioTrack.setEnabled(!micMuted.value);
  micError.value = "";
}

async function stopMic() {
  const track = localAudioTrack;
  localAudioTrack = null;
  micState.value = "off";
  micMuted.value = false;
  micError.value = "";
  if (!track) return;
  const client = agoraClient;
  if (client) {
    try {
      await client.unpublish(track);
    } catch {
      // ignore
    }
  }
  try {
    track.close();
  } catch {
    // ignore
  }
}

function closeLocalMic() {
  const track = localAudioTrack;
  localAudioTrack = null;
  if (!track) return;
  try {
    track.close();
  } catch {
    // ignore
  }
}

function agoraTrackKeyFor(entry: ShareEntry): string | null {
  if (entry.agoraUid != null && agoraVideoTracks.has(String(entry.agoraUid))) {
    return String(entry.agoraUid);
  }
  // 兼容旧分享记录，以及声网把字符串账号作为 uid 上报的情况：退回 sharerId 匹配。
  return agoraVideoTracks.has(entry.sharerId) ? entry.sharerId : null;
}

function entryMatchesAgoraUid(entry: ShareEntry, uid: string): boolean {
  return entry.sharerId === uid || (entry.agoraUid != null && String(entry.agoraUid) === uid);
}

function clearAgoraFallbackTimer(key: string) {
  const timer = agoraFallbackTimers.get(key);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    agoraFallbackTimers.delete(key);
  }
}

function armAgoraFallbackTimer(entry: ShareEntry) {
  if (entry.mode !== "agora" || entry.hasAgoraVideo) {
    clearAgoraFallbackTimer(entry.key);
    return;
  }
  if (agoraFallbackTimers.has(entry.key)) return;
  const timer = window.setTimeout(() => {
    agoraFallbackTimers.delete(entry.key);
    const current = shares.value.find((item) => item.key === entry.key);
    if (!current || current.mode !== "agora" || current.hasAgoraVideo) return;
    if (!current.sharerId) return;
    sendSignal(current.sharerId, {
      kind: "fallback-needed",
      shareId: current.shareId || undefined,
      message: "agora_no_video",
    });
  }, 10000);
  agoraFallbackTimers.set(entry.key, timer);
}

function tryPlayAgora(entry: ShareEntry) {
  if (!(entry.mode === "agora" || entry.usingAgora)) return;
  const trackKey = agoraTrackKeyFor(entry);
  const track = trackKey ? agoraVideoTracks.get(trackKey) : undefined;
  const container = agoraContainers.get(entry.key);
  if (!track || !container) return;
  if (agoraPlaying.has(entry.key)) return;
  try {
    track.play(container);
    agoraPlaying.add(entry.key);
  } catch (err) {
    console.warn("[lume] 声网视频播放失败", err);
  }
}

function setupVideo(user: IAgoraRTCRemoteUser) {
  const uid = String(user.uid);
  if (!user.videoTrack) return;
  agoraVideoTracks.set(uid, user.videoTrack);
  for (const entry of shares.value) {
    if (entryMatchesAgoraUid(entry, uid)) {
      clearAgoraFallbackTimer(entry.key);
      updateEntry(entry.key, { hasAgoraVideo: true });
    }
  }
  void nextTick(() => {
    for (const entry of shares.value) {
      if (entryMatchesAgoraUid(entry, uid)) tryPlayAgora(entry);
    }
  });
}

function clearAgoraVideo(uid: string) {
  const track = agoraVideoTracks.get(uid);
  if (track) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
  agoraVideoTracks.delete(uid);
  for (const entry of shares.value) {
    if (entryMatchesAgoraUid(entry, uid)) {
      agoraPlaying.delete(entry.key);
      clearAgoraFallbackTimer(entry.key);
      updateEntry(entry.key, { hasAgoraVideo: false });
    }
  }
}

function stopAgoraVideo() {
  for (const track of agoraVideoTracks.values()) {
    try {
      track.stop();
    } catch {
      // ignore
    }
  }
  agoraVideoTracks.clear();
  agoraPlaying.clear();
  for (const entry of shares.value) {
    if (entry.hasAgoraVideo) updateEntry(entry.key, { hasAgoraVideo: false });
  }
}

function stopAgoraClient() {
  stopAgoraVideo();
  hasRemoteAudio.value = false;
  if (agoraClient) {
    const client = agoraClient;
    agoraClient = null;
    client.removeAllListeners();
    for (const user of client.remoteUsers) {
      try {
        user.audioTrack?.stop();
      } catch {
        // ignore
      }
    }
    void client.leave().catch(() => {});
  }
  agoraStatus.value = "idle";
  credentialUsed.value = "";
}

/* ---------------- WebSocket 信令 ---------------- */

function connectSocket() {
  wsClosedByUs = false;
  const urls = roomWsUrls(roomCode.value.trim(), selfId.value, nickname.value, "viewer");
  if (wsPreferredUrl && urls.includes(wsPreferredUrl)) {
    urls.splice(urls.indexOf(wsPreferredUrl), 1);
    urls.unshift(wsPreferredUrl);
  }
  const url = urls[wsUrlIndex % urls.length];
  let opened = false;
  const socket = new WebSocket(url);
  ws = socket;
  if (wsConnectTimer !== null) window.clearTimeout(wsConnectTimer);
  wsConnectTimer = window.setTimeout(() => {
    wsConnectTimer = null;
    if (ws !== socket) return;
    if (socket.readyState === WebSocket.CONNECTING) {
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
  }, 6000);
  socket.onopen = () => {
    if (ws !== socket) return;
    opened = true;
    wsPreferredUrl = url;
    wsUrlIndex = 0;
    if (wsConnectTimer !== null) {
      window.clearTimeout(wsConnectTimer);
      wsConnectTimer = null;
    }
    wsConnected.value = true;
    wsRetrying.value = false;
    wsReconnectAttempts = 0;
    lastServerActivity = Date.now();
    startPing(socket);
  };
  socket.onmessage = (event) => {
    if (ws !== socket) return;
    lastServerActivity = Date.now();
    handleServerMessage(event.data);
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    if (wsConnectTimer !== null) {
      window.clearTimeout(wsConnectTimer);
      wsConnectTimer = null;
    }
    wsConnected.value = false;
    stopPing();
    wsUrlIndex = opened ? 0 : (wsUrlIndex + 1) % urls.length;
    if (!wsClosedByUs && phase.value !== "lobby") scheduleReconnect();
  };
  socket.onerror = () => {
    // onclose 会随后触发
  };
}

function scheduleReconnect() {
  if (wsRetrying.value) return;
  wsRetrying.value = true;
  const delay = Math.min(800 * 2 ** wsReconnectAttempts++, 6000);
  wsReconnectTimer = window.setTimeout(() => {
    wsReconnectTimer = null;
    if (phase.value === "lobby" || wsClosedByUs) return;
    wsRetrying.value = false;
    connectSocket();
  }, delay);
}

/** 网络恢复或页面重新可见时，立即拉起重连，不必等退避计时器。 */
function reconnectNow() {
  if (phase.value !== "joined" || wsClosedByUs) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    if (ws.readyState === WebSocket.OPEN && lastServerActivity > 0 && Date.now() - lastServerActivity > 55000) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    return;
  }
  if (wsReconnectTimer !== null) {
    window.clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  wsRetrying.value = false;
  connectSocket();
}

function handleOnlineForReconnect() {
  reconnectNow();
}

function handleVisibilityForReconnect() {
  if (document.visibilityState === "visible") reconnectNow();
}

function startPing(socket: WebSocket) {
  stopPing();
  pingTimer = window.setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) {
      if (lastServerActivity > 0 && Date.now() - lastServerActivity > 55000) {
        // 超过两个心跳周期没有任何回包：主动断开触发重连。
        try {
          socket.close();
        } catch {
          // ignore
        }
        return;
      }
      socket.send(JSON.stringify({ type: "ping" }));
    }
  }, 20000);
}

function stopPing() {
  if (pingTimer) window.clearInterval(pingTimer);
  pingTimer = null;
}

function sendSignal(to: string, data: unknown) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "signal", to, data }));
}

function handleServerMessage(raw: string) {
  let msg: Record<string, any>;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  switch (msg.type) {
    case "welcome": {
      if (msg.self?.userId) selfId.value = String(msg.self.userId);
      break;
    }
    case "room-state": {
      if (Array.isArray(msg.peers)) peers.value = msg.peers as Peer[];
      if (Array.isArray(msg.shares)) syncShares(msg.shares as ShareState[]);
      break;
    }
    case "peer-joined":
    case "peer-updated": {
      const peer = msg.peer as Peer | undefined;
      if (peer) upsertPeer(peer);
      break;
    }
    case "peer-left": {
      peers.value = peers.value.filter((p) => p.userId !== msg.userId);
      break;
    }
    case "share-state": {
      if (Array.isArray(msg.shares)) syncShares(msg.shares as ShareState[]);
      break;
    }
    case "signal": {
      handleP2PSignal(msg);
      break;
    }
    case "signal-error": {
      for (const entry of shares.value) {
        if (entry.sharerId === msg.to) fallbackToAgora(entry);
      }
      break;
    }
    default:
      break;
  }
}

function upsertPeer(peer: Peer) {
  const index = peers.value.findIndex((p) => p.userId === peer.userId);
  if (index >= 0) {
    const next = peers.value.slice();
    next[index] = peer;
    peers.value = next;
  } else {
    peers.value = [...peers.value, peer];
  }
}

/* ---------------- 多路屏幕分享：共享状态与 P2P 接收 ---------------- */

function entryKeyOf(share: ShareState): string {
  return `${share.sharerId}:${share.shareId || "legacy"}`;
}

function updateEntry(key: string, patch: Partial<ShareEntry>) {
  shares.value = shares.value.map((item) => (item.key === key ? { ...item, ...patch } : item));
  const next = shares.value.find((item) => item.key === key);
  if (next) tryPlayAgora(next);
}

function syncShares(next: ShareState[]) {
  const active = next.filter(
    (item) => item.active && item.sharerId && item.sharerId !== selfId.value,
  );
  const nextKeys = new Set(active.map(entryKeyOf));
  for (const entry of [...shares.value]) {
    if (!nextKeys.has(entry.key)) {
      teardownEntry(entry.key);
      shares.value = shares.value.filter((item) => item.key !== entry.key);
    }
  }
  for (const item of active) {
    const key = entryKeyOf(item);
    const sharerId = item.sharerId!;
    const shareId = item.shareId || "";
    const sharerName = item.sharerName || "";
    const sourceName = item.sourceName || "";
    const agoraUid = typeof item.agoraUid === "number" ? item.agoraUid : null;
    const paused = Boolean(item.paused);
    const existing = shares.value.find((entry) => entry.key === key);
    if (!existing) {
      const entry: ShareEntry = {
        key,
        shareId,
        sharerId,
        sharerName,
        sourceName,
        mode: item.mode,
        agoraUid,
        paused,
        p2pState: "idle",
        usingAgora: false,
        stream: null,
        hasAgoraVideo: false,
      };
      shares.value = [...shares.value, entry];
      if (item.mode === "p2p") void startP2P(entry);
      else {
        updateEntry(key, { usingAgora: true });
        armAgoraFallbackTimer(entry);
      }
    } else if (
      existing.sharerName !== sharerName ||
      existing.sourceName !== sourceName ||
      existing.paused !== paused ||
      existing.mode !== item.mode ||
      existing.agoraUid !== agoraUid ||
      (item.mode === "agora" && !existing.usingAgora)
    ) {
      const modeChanged = existing.mode !== item.mode;
      const patch: Partial<ShareEntry> = {
        sharerName,
        sourceName,
        paused,
        mode: item.mode,
        agoraUid,
      };
      if (item.mode === "agora") {
        patch.usingAgora = true;
      } else if (modeChanged) {
        // 声网 → P2P 兜底切换：停止等待声网画面，改为建立 P2P 直连。
        patch.usingAgora = false;
        patch.hasAgoraVideo = false;
        agoraPlaying.delete(key);
        clearAgoraFallbackTimer(key);
      }
      updateEntry(key, patch);
      const updated = shares.value.find((entry) => entry.key === key);
      if (updated) {
        if (item.mode === "agora") armAgoraFallbackTimer(updated);
        else if (modeChanged || existing.p2pState === "idle") void startP2P(updated);
      }
    }
  }
  void nextTick(() => {
    for (const entry of shares.value) tryPlayAgora(entry);
  });
}

function getRuntime(key: string): P2PRuntime {
  let runtime = runtimes.get(key);
  if (!runtime) {
    runtime = { pc: null, session: 0, timer: null, pendingIce: [], remoteDescSet: false };
    runtimes.set(key, runtime);
  }
  return runtime;
}

function clearFallbackTimer(runtime: P2PRuntime) {
  if (runtime.timer) window.clearTimeout(runtime.timer);
  runtime.timer = null;
}

function closeRuntimePc(runtime: P2PRuntime) {
  clearFallbackTimer(runtime);
  if (runtime.pc) {
    const old = runtime.pc;
    runtime.pc = null;
    old.onicecandidate = null;
    old.ontrack = null;
    old.onconnectionstatechange = null;
    try {
      old.close();
    } catch {
      // ignore
    }
  }
  runtime.pendingIce = [];
  runtime.remoteDescSet = false;
}

function teardownEntry(key: string) {
  clearAgoraFallbackTimer(key);
  const runtime = runtimes.get(key);
  if (runtime) {
    runtime.session = ++sessionCounter;
    closeRuntimePc(runtime);
    runtimes.delete(key);
  }
  const el = videoEls.get(key);
  if (el) el.srcObject = null;
  videoEls.delete(key);
  agoraContainers.delete(key);
  agoraPlaying.delete(key);
}

function setStageVideoEl(key: string, el: unknown) {
  if (el instanceof HTMLVideoElement) {
    videoEls.set(key, el);
    const entry = shares.value.find((item) => item.key === key);
    if (entry?.stream) {
      el.srcObject = entry.stream;
      void el.play().catch(() => {});
    }
  } else {
    videoEls.delete(key);
  }
}

function setAgoraContainer(key: string, el: unknown) {
  if (el instanceof HTMLElement) {
    agoraContainers.set(key, el);
    const entry = shares.value.find((item) => item.key === key);
    if (entry) tryPlayAgora(entry);
  } else {
    agoraContainers.delete(key);
  }
}

function applyEntryStream(key: string, stream: MediaStream | null) {
  const el = videoEls.get(key);
  if (el) {
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => {});
  }
}

async function startP2P(entry: ShareEntry) {
  const key = entry.key;
  const sharerId = entry.sharerId;
  const shareId = entry.shareId;
  const runtime = getRuntime(key);
  closeRuntimePc(runtime);
  runtime.session = ++sessionCounter;
  runtime.pendingIce = [];
  runtime.remoteDescSet = false;
  const session = runtime.session;
  updateEntry(key, { p2pState: "connecting", usingAgora: false });

  const localPc = new RTCPeerConnection({ iceServers: stunServers });
  runtime.pc = localPc;
  localPc.addTransceiver("video", { direction: "recvonly" });

  localPc.onicecandidate = (event) => {
    if (runtime.pc !== localPc || !event.candidate) return;
    sendSignal(sharerId, {
      kind: "ice",
      candidate: event.candidate.toJSON(),
      session,
      shareId: shareId || undefined,
    });
  };

  localPc.ontrack = (event) => {
    if (runtime.pc !== localPc) return;
    if (event.track.kind === "video") {
      // 最低抖动缓冲：屏幕分享优先低延迟（与 Piik 观看端设置 jitterBufferTarget 一致）。
      try {
        const receiver = event.receiver as RTCRtpReceiver & {
          jitterBufferTarget?: number | null;
          playoutDelayHint?: number | null;
        };
        if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 0;
        if ("playoutDelayHint" in receiver) receiver.playoutDelayHint = 0;
      } catch {
        // 浏览器不支持则忽略
      }
    }
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    updateEntry(key, { stream });
    applyEntryStream(key, stream);
    const markConnected = () => {
      if (runtime.pc !== localPc) return;
      updateEntry(key, { p2pState: "connected", usingAgora: false });
      clearFallbackTimer(runtime);
    };
    const video = videoEls.get(key);
    if (video && "requestVideoFrameCallback" in video) {
      (video as HTMLVideoElement & {
        requestVideoFrameCallback: (cb: () => void) => number;
      }).requestVideoFrameCallback(() => markConnected());
    } else {
      event.track.onunmute = markConnected;
    }
    event.track.onended = () => {
      if (runtime.pc === localPc) fallbackToAgora(entry);
    };
  };

  localPc.onconnectionstatechange = () => {
    if (runtime.pc !== localPc) return;
    const state = localPc.connectionState;
    if (state === "connected") {
      updateEntry(key, { p2pState: "connected" });
    } else if (state === "failed") {
      fallbackToAgora(entry);
    } else if (state === "disconnected") {
      window.setTimeout(() => {
        if (runtime.pc === localPc && localPc.connectionState === "disconnected") fallbackToAgora(entry);
      }, 2500);
    }
  };

  try {
    const offer = await localPc.createOffer();
    if (runtime.pc !== localPc) return;
    await localPc.setLocalDescription(offer);
    if (runtime.pc !== localPc) return;
    sendSignal(sharerId, { kind: "offer", sdp: offer.sdp, session, shareId: shareId || undefined });
    runtime.timer = window.setTimeout(() => {
      if (runtime.pc === localPc && entry.p2pState !== "connected") fallbackToAgora(entry);
    }, 9000);
  } catch (err) {
    console.warn("[lume] P2P 发起失败，改用声网播放", err);
    if (runtime.pc === localPc) fallbackToAgora(entry);
  }
}

function handleP2PSignal(msg: Record<string, any>) {
  const data = msg.data as Record<string, any> | undefined;
  if (!data || typeof data !== "object") return;
  const from = String(msg.from || "");
  const shareId = typeof data.shareId === "string" ? data.shareId : "";
  const entry = shares.value.find(
    (item) => item.sharerId === from && (shareId ? item.shareId === shareId : true),
  );
  if (!entry) return;
  const runtime = runtimes.get(entry.key);
  const pc = runtime?.pc;
  if (!runtime || !pc) return;
  if (typeof data.session === "number" && data.session !== runtime.session) return;

  if (data.kind === "answer") {
    if (pc.signalingState !== "have-local-offer") return;
    void pc
      .setRemoteDescription({ type: "answer", sdp: String(data.sdp ?? "") })
      .then(() => {
        if (runtime.pc !== pc) return;
        runtime.remoteDescSet = true;
        for (const candidate of runtime.pendingIce.splice(0)) {
          void pc.addIceCandidate(candidate).catch(() => {});
        }
      })
      .catch((err) => {
        console.warn("[lume] P2P 应答处理失败", err);
        if (runtime.pc === pc) fallbackToAgora(entry);
      });
  } else if (data.kind === "ice" && data.candidate) {
    if (runtime.remoteDescSet) void pc.addIceCandidate(data.candidate as RTCIceCandidateInit).catch(() => {});
    else runtime.pendingIce.push(data.candidate as RTCIceCandidateInit);
  } else if (data.kind === "error") {
    fallbackToAgora(entry);
  }
}

function fallbackToAgora(entry: ShareEntry) {
  const runtime = runtimes.get(entry.key);
  if (entry.mode === "p2p" && entry.p2pState !== "connected") {
    updateEntry(entry.key, { p2pState: "failed" });
  }
  if (entry.mode === "p2p" && entry.sharerId) {
    sendSignal(entry.sharerId, {
      kind: "fallback-needed",
      session: runtime?.session ?? 0,
      shareId: entry.shareId || undefined,
    });
  }
  updateEntry(entry.key, { usingAgora: true });
  if (runtime) closeRuntimePc(runtime);
}

/* ---------------- 生命周期 ---------------- */

async function copyRoomCode() {
  try {
    await navigator.clipboard.writeText(roomCode.value.trim());
    copied.value = true;
    window.setTimeout(() => (copied.value = false), 1600);
  } catch {
    // ignore
  }
}

function cleanup() {
  wsClosedByUs = true;
  if (wsReconnectTimer) window.clearTimeout(wsReconnectTimer);
  wsReconnectTimer = null;
  wsRetrying.value = false;
  if (wsConnectTimer !== null) window.clearTimeout(wsConnectTimer);
  wsConnectTimer = null;
  wsUrlIndex = 0;
  if (agoraRejoinTimer !== null) window.clearTimeout(agoraRejoinTimer);
  agoraRejoinTimer = null;
  agoraRejoinAttempts = 0;
  stopPing();
  if (ws) {
    const old = ws;
    ws = null;
    old.onclose = null;
    old.onmessage = null;
    try {
      old.close();
    } catch {
      // ignore
    }
  }
  wsConnected.value = false;
  for (const entry of shares.value) teardownEntry(entry.key);
  for (const timer of agoraFallbackTimers.values()) window.clearTimeout(timer);
  agoraFallbackTimers.clear();
  shares.value = [];
  stopAgoraClient();
  closeLocalMic();
  micState.value = "off";
  micMuted.value = false;
  micError.value = "";
  phase.value = "lobby";
  peers.value = [];
  soundBlocked.value = false;
  mutedByUser.value = false;
  agoraError.value = "";
}

let unloaded = false;

onMounted(async () => {
  AgoraRTC.onAutoplayFailed = () => {
    soundBlocked.value = true;
  };
  readRoomFromUrl();
  if (pipMode && roomCode.value.trim()) {
    void joinRoom();
  }
  try {
    const config = await getConfig();
    if (Array.isArray(config.stunServers) && config.stunServers.length > 0) {
      stunServers = config.stunServers.map((urls) => ({ urls }));
    }
  } catch {
    // 使用默认 STUN
  }
  window.addEventListener("beforeunload", () => {
    unloaded = true;
  });
  window.addEventListener("online", handleOnlineForReconnect);
  document.addEventListener("visibilitychange", handleVisibilityForReconnect);
  document.addEventListener("fullscreenchange", syncFullscreen);
});

onBeforeUnmount(() => {
  window.removeEventListener("online", handleOnlineForReconnect);
  document.removeEventListener("visibilitychange", handleVisibilityForReconnect);
  document.removeEventListener("fullscreenchange", syncFullscreen);
  if (unloaded) return;
  cleanup();
});

watch(roomCode, () => {
  if (phase.value === "lobby") scheduleRoomCheck();
});
</script>

<template>
  <div class="app" :class="{ 'is-pip': pipMode }">
    <div v-if="pipMode && phase !== 'joined'" class="pip-loading">
      <span class="spinner" />
      <p>{{ lobbyError || "正在连接画面…" }}</p>
    </div>
    <!-- 大厅 -->
    <main v-else-if="phase !== 'joined'" class="lobby">
      <header class="viewer-top">
        <div class="brand">
        <img :src="logoSrc" class="brand-mark" alt="" />
          <div class="brand-text">
            <strong>天天开心！</strong>
            <span>语音 · 屏幕分享 · Web 网页端</span>
          </div>
        </div>
        <button
          class="icon-btn"
          type="button"
          :title="theme === 'dark' ? '切换到浅色' : '切换到深色'"
          @click="toggleTheme"
        >
          <svg v-if="theme === 'dark'" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="12" cy="12" r="4" />
            <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
          </svg>
          <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
          </svg>
        </button>
      </header>

      <section class="lobby-inner">
        <div class="hero">
          <p class="eyebrow">看屏幕 · 听语音 · 开麦聊</p>
          <h1>输入房间码，一起看屏幕、开黑语音。</h1>
          <p class="hero-sub">不用注册登录。打开同一个房间码，就能实时观看屏幕分享、收听房间语音，还可以开麦和房间里的朋友说话。</p>
        </div>

        <form class="card lobby-card" @submit.prevent="joinRoom">
          <div class="card-head">
            <span class="card-icon">✦</span>
            <div>
              <h2>加入房间</h2>
              <p>用房间码进入房间</p>
            </div>
          </div>

          <div v-if="lobbyError" class="alert">{{ lobbyError }}</div>

          <div class="field">
            <label for="room-code">房间码</label>
            <input
              id="room-code"
              v-model="roomCode"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              placeholder="例如：开黑123 或 A8kP2x"
              :disabled="joining"
            />
            <div class="hint-row">
              <span v-if="checkingRoom" class="hint">正在检查房间…</span>
              <span v-else-if="roomChecked && roomExists && roomMeta" class="hint ok">房间存在，可以进入</span>
              <span v-else-if="roomChecked && !roomExists && roomCode.trim()" class="hint bad">未找到该房间</span>
              <span v-else class="hint">房间码由房主创建，支持中文、英文、数字</span>
            </div>
          </div>

          <div class="field">
            <label for="nickname">昵称</label>
            <input
              id="nickname"
              v-model="nickname"
              type="text"
              maxlength="32"
              autocomplete="nickname"
              placeholder="你在房间里的名字"
              :disabled="joining"
            />
          </div>

          <button class="btn btn-primary btn-lg btn-block join-btn" type="submit" :disabled="joining || checkingRoom">
            <span v-if="joining" class="spinner" />
            <span v-else class="btn-glyph">→</span>
            {{ joining ? "正在进入…" : "进入房间" }}
          </button>
          <p class="footnote">网页端支持观看屏幕、收听语音和开麦说话，暂不支持分享屏幕。语音与屏幕画面默认由声网提供，声网不可用时桌面端会改用 P2P 直连兜底。</p>
        </form>
      </section>

      <footer class="home-foot">
        <span>Lume · 本地运行，无账号无群组</span>
        <span>Web 网页端</span>
      </footer>
    </main>

    <!-- 房间 -->
    <div v-else class="room">
      <header class="room-header">
        <div class="room-brand">
        <img :src="logoSrc" class="room-logo" alt="" />
          <button class="room-code" type="button" title="点击复制房间码" @click="copyRoomCode">
            <span class="room-code-label">房间</span>
            <span class="room-code-value">{{ roomMeta?.code || roomCode }}</span>
            <span class="copy-hint">{{ copied ? "已复制" : "复制" }}</span>
          </button>
        </div>
        <div class="status-group">
          <span class="pill" :class="wsConnected ? 'ok' : 'warn'">
            <span class="dot" />{{ wsConnected ? "信令已连接" : "信令重连中…" }}
          </span>
          <span v-if="agoraStatus === 'joined'" class="pill ok"><span class="dot" />语音已连接</span>
          <span v-else-if="agoraStatus === 'joining'" class="pill warn"><span class="dot" />语音连接中…</span>
          <span v-else-if="agoraStatus === 'error'" class="pill bad"><span class="dot" />语音连接失败</span>
          <button class="icon-btn" type="button" :title="theme === 'dark' ? '切换到浅色' : '切换到深色'" @click="toggleTheme">
            <svg v-if="theme === 'dark'" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="12" r="4" />
              <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
            </svg>
            <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
            </svg>
          </button>
          <button class="btn btn-danger leave-btn" type="button" @click="leaveRoom">离开</button>
        </div>
      </header>

      <div v-if="agoraError" class="alert room-alert">{{ agoraError }}</div>

      <main class="room-main">
        <section ref="stageRef" class="stage" :class="{ live: liveShares.length > 0 }">
          <div class="stage-header">
            <div class="stage-title">
              <span v-if="liveShares.length" class="live-dot" />
              <span v-if="liveShares.length">
                {{ liveShares[0].sharerName || "房主" }} 正在分享
                <em v-if="liveShares[0].sourceName"> · {{ liveShares[0].sourceName }}</em>
                <span v-if="liveShares.length > 1"> 等 {{ liveShares.length }} 路</span>
              </span>
              <span v-else>屏幕分享</span>
            </div>
            <div class="stage-actions">
              <span v-if="liveShares.length === 1" class="pill" :class="shareModeClass(liveShares[0])">
                {{ shareModeLabel(liveShares[0]) }}
              </span>
              <span v-else-if="liveShares.length > 1" class="pill info">{{ liveShares.length }} 路分享</span>
            </div>
          </div>

          <div v-if="liveShares.length" class="stage-grid">
            <div v-for="entry in liveShares" :key="entry.key" class="stage-cell">
              <video
                :ref="(el) => setStageVideoEl(entry.key, el)"
                class="stage-video"
                :class="{ visible: entry.p2pState === 'connected' && !!entry.stream }"
                autoplay
                playsinline
                muted
              />
              <div
                :ref="(el) => setAgoraContainer(entry.key, el)"
                class="stage-agora"
                :class="{ visible: entry.hasAgoraVideo && (entry.mode === 'agora' || entry.usingAgora) }"
              />
              <div v-if="entry.paused" class="stage-paused">分享已暂停</div>
              <div v-else-if="stageHintFor(entry)" class="placeholder">
                <div class="spinner large" />
                <p>{{ stageHintFor(entry) }}</p>
              </div>
              <div class="stage-controls">
                <button
                  class="stage-ctl"
                  :class="{ 'is-on': micState === 'on' && !micMuted, 'is-muted': micState === 'on' && micMuted }"
                  type="button"
                  :title="micState === 'starting' ? '正在开启麦克风…' : micState !== 'on' ? '开启麦克风' : micMuted ? '取消麦克风静音' : '麦克风静音'"
                  :aria-label="micState === 'starting' ? '正在开启麦克风' : micState !== 'on' ? '开启麦克风' : micMuted ? '取消麦克风静音' : '麦克风静音'"
                  :disabled="agoraStatus !== 'joined' || micState === 'starting'"
                  @click="toggleMic"
                >
                  <svg v-if="micState === 'on' && !micMuted" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="9" y="2" width="6" height="12" rx="3" />
                    <path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9 9v2a3 3 0 0 0 5 2.2M15 10V5a3 3 0 0 0-5.7-1.3" />
                    <path d="M5 10a7 7 0 0 0 11 5.8M19 10a7 7 0 0 1-1.1 3.8M12 17v5M8 22h8M3 3l18 18" />
                  </svg>
                </button>
                <button
                  class="stage-ctl"
                  type="button"
                  :title="mutedByUser ? '打开房间声音' : '静音房间声音'"
                  :aria-label="mutedByUser ? '打开房间声音' : '静音房间声音'"
                  :disabled="!hasRemoteAudio"
                  @click="toggleSound"
                >
                  <svg v-if="mutedByUser" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M11 5 6 9H2v6h4l5 4V5z" />
                    <path d="m22 9-6 6M16 9l6 6" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M11 5 6 9H2v6h4l5 4V5z" />
                    <path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13" />
                  </svg>
                </button>
                <button
                  v-if="pipEnabled"
                  class="stage-ctl"
                  type="button"
                  title="画中画"
                  aria-label="画中画"
                  @click="togglePictureInPicture(entry)"
                >
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <rect x="2" y="4" width="20" height="16" rx="2" />
                    <rect x="12" y="12" width="7" height="5" rx="1" />
                  </svg>
                </button>
                <button
                  class="stage-ctl"
                  type="button"
                  :title="isFullscreen ? '退出全屏' : '全屏'"
                  :aria-label="isFullscreen ? '退出全屏' : '全屏'"
                  @click="toggleFullscreen"
                >
                  <svg v-if="!isFullscreen" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M8 3v3a2 2 0 0 1-2 2H3M16 3v3a2 2 0 0 0 2 2h3M8 21v-3a2 2 0 0 0-2-2H3M16 21v-3a2 2 0 0 1 2-2h3" />
                  </svg>
                </button>
              </div>
              <div class="stage-caption">
                <span class="stage-caption-name">{{ entry.sharerName || "房主" }} · {{ entry.sourceName || "屏幕" }}</span>
                <span class="pill" :class="shareModeClass(entry)">{{ shareModeLabel(entry) }}</span>
              </div>
            </div>
          </div>
          <div v-else class="stage-empty"><p>等待房主分享屏幕…</p></div>
          <button v-if="soundBlocked" class="sound-gate" type="button" @click="toggleSound">点击开启声音</button>
        </section>

        <aside class="side">
          <section class="panel">
            <h2><span>房间成员</span><span class="count">{{ otherPeers.length + 1 }}</span></h2>
            <ul class="peer-list">
              <li class="peer self">
                <span class="avatar">{{ peerInitial({ userId: selfId, name: selfName, role: "viewer", joinedAt: 0 }) }}</span>
                <span class="peer-name">{{ selfName }}</span>
                <span class="tag">我</span>
              </li>
              <li v-for="p in otherPeers" :key="p.userId" class="peer">
                <span class="avatar" :class="{ 'is-app': p.role === 'app' }">{{ peerInitial(p) }}</span>
                <span class="peer-name">{{ p.name }}</span>
                <span v-if="p.role === 'app'" class="tag is-app">客户端</span>
              </li>
            </ul>
            <p v-if="otherPeers.length === 0" class="empty-hint">等待房主和其他成员加入。语音通过声网传输，请确认已开启声音。</p>
          </section>

          <section class="panel voice-panel">
            <h2>
              <span>语音</span>
              <span v-if="micState === 'on'" class="pill" :class="micMuted ? 'warn' : 'ok'">
                {{ micMuted ? "已静音" : "开麦中" }}
              </span>
            </h2>
            <button
              class="btn btn-primary btn-block mic-btn"
              type="button"
              :disabled="agoraStatus !== 'joined' || micState === 'starting'"
              @click="toggleMic"
            >
              {{ micState === "starting" ? "正在开启麦克风…" : micState !== "on" ? "开启麦克风" : micMuted ? "取消麦克风静音" : "麦克风静音" }}
            </button>
            <button v-if="micState === 'on'" class="btn btn-ghost btn-block" type="button" @click="stopMic">
              关闭麦克风
            </button>
            <button class="btn btn-secondary btn-block sound-btn" type="button" :disabled="!hasRemoteAudio" @click="toggleSound">
              {{ mutedByUser ? "恢复房间声音" : "静音房间声音" }}
            </button>
            <p v-if="micError" class="panel-note bad">{{ micError }}</p>
            <p v-else-if="micState === 'off'" class="panel-note">开启麦克风后，房间里的成员就能听到你。</p>
            <p class="panel-note">{{ credentialUsed ? `当前线路：${credentialLabel(credentialUsed)}` : "声网线路" }}</p>
          </section>
        </aside>
      </main>
    </div>
  </div>
</template>

<style scoped>
.app {
  position: relative;
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  overflow-x: hidden;
}

.lobby {
  position: relative;
  z-index: 1;
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 100vh;
  padding: 18px 26px 12px;
}

.viewer-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.brand-mark {
  width: auto;
  height: 38px;
  object-fit: contain;
}

.brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.15;
}

.brand-text strong {
  font-family: var(--font-display);
  font-size: 22px;
  color: var(--text);
}

.brand-text span {
  font-size: 11.5px;
  color: var(--text-3);
}

.lobby-inner {
  flex: 1;
  width: 100%;
  max-width: 920px;
  margin: 0 auto;
  padding: 30px 0 24px;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 26px;
}

.hero {
  display: flex;
  flex-direction: column;
  gap: 10px;
  text-align: center;
  align-items: center;
}

.eyebrow {
  font-size: 12px;
  letter-spacing: 0.08em;
  color: var(--text-3);
  font-weight: 600;
}

.hero h1 {
  font-size: clamp(30px, 5vw, 50px);
  line-height: 1.2;
  color: var(--text);
}

.hero-sub {
  max-width: 620px;
  color: var(--text-2);
  font-size: 13.5px;
  line-height: 1.7;
}

.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  box-shadow: var(--shadow-sm);
}

.lobby-card {
  width: 100%;
  max-width: 500px;
  margin: 0 auto;
  padding: 24px 28px 22px;
  display: flex;
  flex-direction: column;
  gap: 15px;
}

.card-head {
  display: flex;
  gap: 12px;
  align-items: flex-start;
}

.card-icon {
  flex: none;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--border);
  font-size: 20px;
}

.card-head h2 {
  font-size: 24px;
  color: var(--text);
}

.card-head p {
  font-size: 12.5px;
  color: var(--text-3);
}

.hint-row {
  min-height: 17px;
}

.hint {
  font-size: 12px;
  color: var(--text-3);
}

.hint.ok { color: var(--ok); }
.hint.bad { color: var(--danger); }

.join-btn {
  margin-top: 2px;
}

.btn-glyph {
  font-family: var(--font-display);
  font-size: 17px;
  line-height: 1;
}

.footnote {
  margin: 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-3);
}

.home-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font-size: 11.5px;
  color: var(--text-3);
  padding: 6px 0 2px;
}

.room {
  position: relative;
  z-index: 1;
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 100vh;
}

.room-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 11px 22px;
  border-bottom: 1px solid var(--border);
  background: color-mix(in srgb, var(--surface) 86%, transparent);
  backdrop-filter: blur(12px);
  position: sticky;
  top: 0;
  z-index: 10;
}

.room-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.room-logo {
  width: auto;
  height: 30px;
  object-fit: contain;
}

.room-code {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  margin-left: 4px;
  padding: 5px 12px;
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: var(--surface-2);
  color: var(--text);
  max-width: 48vw;
}

.room-code:hover {
  border-color: var(--border-strong);
}

.room-code-label {
  font-size: 11px;
  color: var(--text-3);
}

.room-code-value {
  font-weight: 700;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.copy-hint {
  font-size: 11px;
  color: var(--accent);
  font-weight: 700;
}

.status-group {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.leave-btn {
  padding: 0 14px;
}

.room-alert {
  margin: 12px 22px 0;
}

.room-main {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) 300px;
  gap: 18px;
  padding: 18px 22px 26px;
  align-items: start;
  width: 100%;
  max-width: 1400px;
  margin: 0 auto;
}

.stage {
  position: relative;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  min-height: 320px;
  box-shadow: var(--shadow-sm);
}

.stage-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 11px 16px;
  background: var(--surface-2);
  border-bottom: 1px solid var(--border);
}

.stage-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.stage:fullscreen {
  width: 100vw;
  height: 100vh;
  max-height: 100vh;
  border-radius: 0;
  border: 0;
  background: #05070b;
}

.stage:fullscreen .stage-header {
  display: none;
}

.stage:fullscreen .stage-grid {
  flex: 1;
  min-height: 0;
  padding: 0;
  gap: 0;
  background: #05070b;
  grid-template-rows: minmax(0, 1fr);
  grid-auto-rows: minmax(0, 1fr);
}

.stage:fullscreen .stage-video {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.stage:fullscreen .stage-cell {
  width: 100%;
  height: 100%;
  aspect-ratio: auto;
  border: 0;
  border-radius: 0;
  background: #05070b;
}

.stage-controls {
  position: absolute;
  z-index: 4;
  top: 8px;
  right: 8px;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px;
  border-radius: 999px;
  background: rgba(10, 14, 20, 0.6);
  backdrop-filter: blur(8px);
  opacity: 0.9;
  transition: opacity 0.15s ease;
}

.stage-cell:hover .stage-controls,
.stage:fullscreen .stage-controls {
  opacity: 1;
}

.stage-ctl {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border: 0;
  border-radius: 50%;
  background: transparent;
  color: #fff;
  cursor: pointer;
}

.stage-ctl:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.16);
}

.stage-ctl:disabled {
  opacity: 0.4;
  cursor: default;
}

.stage-ctl.is-on {
  color: #7ee2b8;
}

.stage-ctl.is-muted {
  color: #ffb4a2;
}

.stage-controls .stage-ctl {
  pointer-events: auto;
}

.stage-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-2);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}

.stage-title em {
  font-style: normal;
  opacity: 0.75;
}

.live-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ok);
  box-shadow: 0 0 0 0 rgba(63, 138, 118, 0.4);
  animation: pulse 1.6s infinite;
}

@keyframes pulse {
  0% { box-shadow: 0 0 0 0 rgba(63, 138, 118, 0.4); }
  70% { box-shadow: 0 0 0 6px rgba(63, 138, 118, 0); }
  100% { box-shadow: 0 0 0 0 rgba(63, 138, 118, 0); }
}

.stage-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
  padding: 12px;
  flex: 1;
  min-height: 0;
}

.stage-cell {
  position: relative;
  aspect-ratio: 16 / 9;
  border-radius: 10px;
  overflow: hidden;
  background: #141b24;
  border: 1px solid rgba(255, 255, 255, 0.08);
  display: grid;
  place-items: center;
}

.stage-video,
.stage-agora {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s ease;
}

.stage-video.visible,
.stage-agora.visible {
  opacity: 1;
}

.stage-agora :deep(video) {
  width: 100%;
  height: 100%;
  object-fit: contain;
}

.stage-paused {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: grid;
  place-items: center;
  background: rgba(20, 27, 36, 0.6);
  color: var(--stage-text);
  font-size: 13px;
  font-weight: 700;
}

.placeholder {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  color: var(--stage-muted);
  font-size: 14px;
  padding: 20px;
  text-align: center;
}

.placeholder p {
  margin: 0;
}

.stage-caption {
  position: absolute;
  z-index: 2;
  left: 10px;
  right: 10px;
  bottom: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  pointer-events: none;
}

.stage-caption-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
  color: #fff;
  text-shadow: 0 1px 4px rgba(0, 0, 0, 0.8);
}

.stage-empty {
  flex: 1;
  display: grid;
  place-items: center;
  min-height: 260px;
  color: var(--text-3);
  font-size: 14px;
  background: #141b24;
}

.sound-gate {
  position: absolute;
  z-index: 3;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  background: var(--accent);
  color: var(--accent-contrast);
  padding: 9px 18px;
  border-radius: var(--r-full);
  font-family: var(--font-display);
  font-weight: 700;
  font-size: 13px;
  box-shadow: 0 10px 26px rgba(20, 40, 55, 0.4);
}

.side {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 14px;
  padding: 16px;
  box-shadow: var(--shadow-sm);
}

.panel h2 {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin: 0 0 12px;
  font-size: 18px;
  color: var(--text);
}

.count {
  background: var(--surface-2);
  color: var(--text-2);
  border: 1px solid var(--border);
  border-radius: var(--r-full);
  padding: 1px 10px;
  font-size: 12px;
  font-weight: 700;
}

.peer-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 280px;
  overflow-y: auto;
}

.peer {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 13px;
  padding: 5px 7px;
  border-radius: 12px;
  transition: background-color 0.16s var(--ease-out);
}

.peer:hover {
  background: var(--surface-hover);
}

.avatar {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  display: grid;
  place-items: center;
  background: var(--surface-3);
  color: var(--text-2);
  font-family: var(--font-display);
  font-size: 13px;
  font-weight: 700;
  flex-shrink: 0;
}

html[data-theme="dark"] .avatar {
  background: var(--surface-4);
  color: var(--text);
}

.avatar.is-app {
  background: var(--accent-soft);
  color: var(--accent);
}

.peer-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  font-weight: 600;
}

.tag {
  font-size: 11px;
  color: var(--text-3);
  background: var(--surface-3);
  padding: 2px 8px;
  border-radius: var(--r-full);
  font-weight: 700;
}

.tag.is-app {
  color: var(--accent);
  background: var(--accent-soft);
}

.empty-hint {
  margin: 12px 0 0;
  font-size: 12px;
  line-height: 1.65;
  color: var(--text-3);
}

.voice-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.voice-panel h2 {
  margin-bottom: 0;
}

.sound-btn {
  width: 100%;
}

.mic-btn {
  width: 100%;
}

.panel-note {
  margin: 0;
  font-size: 12px;
  color: var(--text-3);
}

.panel-note.bad {
  color: var(--danger);
}

@media (max-width: 920px) {
  .room-main {
    grid-template-columns: 1fr;
    padding: 12px 12px 20px;
  }

  .room-header {
    padding: 10px 12px;
  }

  .room-code {
    max-width: 100%;
    min-width: 0;
    flex: 1 1 100%;
  }

  .room-code-value {
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
    word-break: break-all;
    line-height: 1.35;
  }
}

@media (max-width: 640px) {
  .lobby {
    padding: 14px 16px 10px;
  }

  .lobby-card {
    padding: 20px 18px 18px;
  }

  .home-foot {
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }

  .stage-header {
    padding: 9px 12px;
  }
}

/* 桌面端画中画小窗（?pip=1）：只保留画面 */
.is-pip {
  min-height: 100vh;
  background: #000;
  overflow: hidden;
}

.is-pip .room-header,
.is-pip .room-alert,
.is-pip .side {
  display: none;
}

.is-pip .room {
  min-height: 100vh;
  background: #000;
}

.is-pip .room-main {
  display: block;
  padding: 0;
  max-width: none;
  margin: 0;
}

.is-pip .stage {
  position: fixed;
  inset: 0;
  min-height: 0;
  border: 0;
  border-radius: 0;
  background: #000;
  box-shadow: none;
}

.is-pip .stage-header,
.is-pip .stage-caption {
  display: none;
}

.is-pip .stage-grid {
  flex: 1;
  min-height: 0;
  padding: 0;
  gap: 0;
  background: #000;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  grid-auto-rows: minmax(0, 1fr);
}

.is-pip .stage-cell {
  width: 100%;
  height: 100%;
  min-height: 0;
  aspect-ratio: auto;
  border: 0;
  border-radius: 0;
  background: #000;
}

.pip-loading {
  position: fixed;
  inset: 0;
  z-index: 100;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  background: #05070b;
  color: rgba(255, 255, 255, 0.78);
  font-size: 13px;
  text-align: center;
  padding: 16px;
}

.pip-loading p {
  margin: 0;
}
</style>
