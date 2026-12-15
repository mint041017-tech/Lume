<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  api,
  normalizeError,
  presenceLabel,
  type AuthSettings,
  type Channel,
  type ChannelActivityMessage,
  type ChannelActivityResponse,
  type DmNotice,
  type DmThread,
  type FriendsResponse,
  type FriendsTab,
  type Group,
  type GroupDetail,
  type MeResponse,
  type PresenceSettings,
  type PresenceStatus,
  type User,
  type VoiceInvite,
} from "./lib/api";
import {
  voice as voiceApi,
  type VoiceConnection,
  type VoiceEventPayload,
  type VoiceJoinInfo,
  type VoiceParticipantView,
} from "./lib/voice";
import { clearMediaCache } from "./lib/avatarCache";
import { dismissTopBack } from "./lib/backGuard";
import AuthScreen from "./components/AuthScreen.vue";
import GroupRail from "./components/GroupRail.vue";
import ChannelSidebar from "./components/ChannelSidebar.vue";
import GroupPanel from "./components/GroupPanel.vue";
import FriendsSidebar from "./components/FriendsSidebar.vue";
import FriendsHome from "./components/FriendsHome.vue";
import DmChat from "./components/DmChat.vue";
import ProfileDialog from "./components/ProfileDialog.vue";
import AdminModerationDialog from "./components/AdminModerationDialog.vue";
import CreateGroupDialog from "./components/CreateGroupDialog.vue";
import JoinGroupDialog from "./components/JoinGroupDialog.vue";
import VoiceInviteDialog from "./components/VoiceInviteDialog.vue";
import Icon from "./components/Icon.vue";
import logoLight from "./assets/lume-logo-light.png";

interface Toast {
  id: number;
  message: string;
  tone: "ok" | "bad" | "notice";
  title?: string;
  body?: string;
  onClick?: () => void;
}

interface ActivityChannelLatest {
  channelId: string;
  latestAt: number;
  latestAuthorId: string;
}

const booting = ref(true);
const bootError = ref<string | null>(null);
const user = ref<User | null>(null);
const apiBase = ref("");
const groups = ref<Group[]>([]);
const selectedId = ref<string | null>(null);
const detail = ref<GroupDetail | null>(null);
const selectedChannelId = ref<string | null>(null);
const mobileView = ref<"channels" | "chat">("channels");
const groupsLoading = ref(false);
const detailLoading = ref(false);
const dialog = ref<"create" | "join" | null>(null);
const activeSection = ref<"groups" | "friends">("groups");
const friends = ref<FriendsResponse | null>(null);
const dmThreads = ref<DmThread[]>([]);
const friendsLoading = ref(false);
const friendsTab = ref<FriendsTab>("friends");
const selectedThreadId = ref<string | null>(null);
const profileDialog = ref<{ targetId: string | null; isSelf: boolean } | null>(null);
const adminDialogOpen = ref(false);
const dmNotices = ref<DmNotice[]>([]);
const settings = ref<AuthSettings | null>(null);
const presence = ref<PresenceSettings | null>(null);
const toasts = ref<Toast[]>([]);
const channelLatest = ref<Record<string, { at: number; authorId: string }>>({});
const channelSeen = ref<Record<string, number>>({});
const groupPanelRef = ref<InstanceType<typeof GroupPanel> | null>(null);
const isMobileClient = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
let toastSeq = 0;
let friendsTimer: ReturnType<typeof setInterval> | null = null;
let friendsRefreshing = false;
let presenceTimer: ReturnType<typeof setInterval> | null = null;
let selfMuteTimer: ReturnType<typeof setTimeout> | null = null;
let knownMuteUntil: number | null = null;
let notificationTimer: ReturnType<typeof setInterval> | null = null;
let notificationPolling = false;
let notificationCursor: number | null = null;
let notificationUserId = "";
let channelSeenStorageKey = "";
let initialSeenPending = false;
let dmBaselineReady = false;
let knownDmLast = new Map<string, string>();
let friendsBaselineReady = false;
let knownIncomingIds = new Set<string>();
const notifiedActivityIds = new Set<string>();
const IGNORE_DND_KEY = "lume:ignore-dnd-sync";
const ignoreDndSync = ref(
  (() => {
    try {
      return localStorage.getItem(IGNORE_DND_KEY) === "1";
    } catch {
      return false;
    }
  })(),
);

const dmUnread = computed(() =>
  dmThreads.value.reduce((total, thread) => total + thread.unreadCount, 0),
);
const pendingCount = computed(() => friends.value?.incoming.length ?? 0);
const selectedThread = computed(
  () => dmThreads.value.find((thread) => thread.peer.id === selectedThreadId.value) ?? null,
);
const unreadChannelIds = computed(() => {
  const me = user.value?.id;
  if (!me) return [];
  const seen = channelSeen.value;
  return Object.entries(channelLatest.value)
    .filter(([id, latest]) => latest.authorId !== me && latest.at > (seen[id] ?? 0))
    .map(([id]) => id);
});

const voice = ref<VoiceJoinInfo | null>(null);
const voiceStatus = ref<VoiceConnection>("connecting");
const voiceUid = ref<number | null>(null);
const voiceMuted = ref(false);
const voiceNotice = ref<string | null>(null);
const voiceError = ref<string | null>(null);
const voiceAccounts = ref<Record<number, string>>({});
const voiceVolumes = ref<Record<number, number>>({});
const voiceJoinedUids = ref<number[]>([]);
const voiceJoining = ref(false);
const voiceJoiningChannelId = ref<string | null>(null);
let pendingVoiceEvents: VoiceEventPayload[] = [];
let unlistenVoice: (() => void) | null = null;
let voiceNoticeTimer: ReturnType<typeof setTimeout> | null = null;
const voiceInvites = ref<VoiceInvite[]>([]);
const voiceInviteDialogOpen = ref(false);
const invitedVoiceFriendIds = ref<string[]>([]);
const invitingFriendId = ref<string | null>(null);
const acceptingInviteId = ref<string | null>(null);
const voiceGroupName = computed(
  () => groups.value.find((group) => group.id === voice.value?.groupId)?.name ?? "",
);

const voiceParticipants = computed<VoiceParticipantView[]>(() => {
  const session = voice.value;
  if (!session) return [];
  const members = detail.value?.members ?? [];
  const accounts = voiceAccounts.value;
  const volumes = voiceVolumes.value;
  const selfUid = voiceUid.value;
  const list: VoiceParticipantView[] = [];
  const selfVolume = voiceMuted.value ? 0 : (volumes[selfUid ?? 0] ?? 0);
  list.push({
    uid: selfUid ?? -1,
    label: user.value?.displayName || "我",
    volume: selfVolume,
    speaking: selfVolume > 4,
    isSelf: true,
  });
  const remoteUids = new Set<number>(voiceJoinedUids.value);
  for (const [key, account] of Object.entries(accounts)) {
    const uid = Number(key);
    if (uid === selfUid || account === session.account) continue;
    remoteUids.add(uid);
  }
  for (const uid of remoteUids) {
    if (uid === selfUid) continue;
    const account = accounts[uid];
    const member = account ? members.find((item) => item.username === account) : undefined;
    const volume = volumes[uid] ?? 0;
    list.push({
      uid,
      label: member?.displayName || account || `用户 ${uid}`,
      volume,
      speaking: volume > 4,
      isSelf: false,
    });
  }
  return list.sort(
    (a, b) => Number(b.isSelf) - Number(a.isSelf) || a.label.localeCompare(b.label),
  );
});

function dismissToast(id: number) {
  toasts.value = toasts.value.filter((item) => item.id !== id);
}

function pushToast(message: string, tone: "ok" | "bad" = "ok") {
  const id = ++toastSeq;
  toasts.value.push({ id, message, tone });
  setTimeout(() => dismissToast(id), 3200);
  if (toasts.value.length > 5) toasts.value = toasts.value.slice(-5);
}

let systemNotifyReady = false;
let systemNotifySetup: Promise<void> | null = null;
const isAndroidWebView = /Android/i.test(navigator.userAgent);
// Android 退到后台后由原生 LumeNotificationService 接管轮询与系统通知。WebView 的定时器在后台
// 会暂停，回到前台时不能再用旧游标补发 Toast，否则会和系统通知重复；改为先以当前时刻建立基线。
let androidNeedsBaseline = isAndroidWebView;
let notificationEpoch = 0;

function resetBackgroundBaselines() {
  dmBaselineReady = false;
  knownDmLast = new Map();
  friendsBaselineReady = false;
  knownIncomingIds = new Set();
}

function prepareAndroidResume() {
  if (!isAndroidWebView) return;
  if (!androidNeedsBaseline) notificationEpoch += 1;
  androidNeedsBaseline = true;
  resetBackgroundBaselines();
}

function setupSystemNotifications(): Promise<void> {
  if (systemNotifySetup) return systemNotifySetup;
  systemNotifySetup = (async () => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    // Android 的通知由原生 LumeNotificationService 在前台服务里轮询并直接发系统通知，
    // WebView 侧不请求通知权限、也不走 Tauri 通知插件。
    if (isAndroidWebView) return;
    try {
      const notification = await import("@tauri-apps/plugin-notification");
      let granted = await notification.isPermissionGranted();
      if (!granted) {
        granted = (await notification.requestPermission()) === "granted";
      }
      if (!granted) return;
      systemNotifyReady = true;
      void notification
        .onAction(() => {
          const win = getCurrentWindow();
          void win
            .unminimize()
            .then(() => win.show())
            .then(() => win.setFocus())
            .catch(() => {});
        })
        .catch(() => {});
    } catch {
      // 系统通知不可用时仅保留应用内 Toast
      systemNotifyReady = false;
    }
  })();
  return systemNotifySetup;
}

async function sendSystemNotification(title: string, body: string) {
  if (!systemNotifyReady) return;
  if (!document.hidden && document.hasFocus()) return;
  try {
    const notification = await import("@tauri-apps/plugin-notification");
    notification.sendNotification({
      title,
      body,
    });
  } catch {
    // 发送系统通知失败不影响应用内提醒
  }
}

function pushNotice(title: string, body: string, onClick: () => void) {
  if (!user.value || (presence.value?.status === "dnd" && !ignoreDndSync.value)) return;
  const id = ++toastSeq;
  toasts.value.push({
    id,
    message: `${title} ${body}`,
    tone: "notice",
    title,
    body,
    onClick: () => {
      dismissToast(id);
      onClick();
    },
  });
  setTimeout(() => dismissToast(id), 6500);
  const notices = toasts.value.filter((item) => item.tone === "notice");
  if (notices.length > 4) {
    const drop = new Set(notices.slice(0, notices.length - 4).map((item) => item.id));
    toasts.value = toasts.value.filter((item) => !drop.has(item.id));
  }
  void sendSystemNotification(title, body);
}

function previewText(content: string, fallback = ""): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  if (!normalized) return fallback;
  const chars = Array.from(normalized);
  return chars.length > 80 ? `${chars.slice(0, 80).join("")}…` : normalized;
}

function activityPreview(message: ChannelActivityMessage): string {
  return previewText(message.content, message.hasAttachment ? "[文件]" : "[新消息]");
}

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageRead<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function storageWrite(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 本地存储不可用时仅丢失本地未读/游标，不影响聊天本身
  }
}

function isWindowActive(): boolean {
  // Android WebView 在刚恢复前台、用户尚未触摸屏幕时 document.hasFocus() 可能为 false，
  // 以页面可见性为准，避免“正看着频道却弹出提醒/不标记已读”。
  if (isAndroidWebView) return document.visibilityState === "visible";
  return document.visibilityState === "visible" && document.hasFocus();
}

function isViewingChannel(groupId: string, channelId: string): boolean {
  return (
    activeSection.value === "groups" &&
    detail.value?.group.id === groupId &&
    selectedChannelId.value === channelId &&
    (!isMobileClient || mobileView.value === "chat") &&
    isWindowActive()
  );
}

function persistChannelSeen() {
  if (channelSeenStorageKey) storageWrite(channelSeenStorageKey, channelSeen.value);
}

function markChannelSeen(channelId: string, at?: number) {
  const latest = channelLatest.value[channelId]?.at ?? 0;
  const current = channelSeen.value[channelId] ?? 0;
  const target = Math.max(current, at ?? Date.now(), latest);
  if (target <= current) return;
  channelSeen.value = { ...channelSeen.value, [channelId]: target };
  persistChannelSeen();
}

function markViewedChannelSeen() {
  const channelId = selectedChannelId.value;
  if (!channelId || activeSection.value !== "groups" || !isWindowActive()) return;
  markChannelSeen(channelId);
}

function rememberActivityId(id: string) {
  notifiedActivityIds.add(id);
  if (notifiedActivityIds.size > 400) {
    const oldest = notifiedActivityIds.values().next().value;
    if (oldest) notifiedActivityIds.delete(oldest);
  }
}

function handleWindowFocus() {
  markViewedChannelSeen();
  if (user.value) void pollChannelActivity();
}

function handleVisibilityChange() {
  if (isAndroidWebView && document.visibilityState === "hidden") {
    // 退到后台：通知交给原生前台服务，回前台后按基线重新开始，避免重复提醒。
    prepareAndroidResume();
    return;
  }
  if (document.visibilityState === "visible") handleWindowFocus();
}

function showVoiceNotice(message: string, holdMs = 3000) {
  voiceNotice.value = message;
  if (voiceNoticeTimer) clearTimeout(voiceNoticeTimer);
  voiceNoticeTimer = setTimeout(() => {
    voiceNotice.value = null;
    voiceNoticeTimer = null;
  }, holdMs);
}

function clearVoiceUi() {
  voice.value = null;
  voiceUid.value = null;
  voiceMuted.value = false;
  voiceNotice.value = null;
  voiceError.value = null;
  voiceAccounts.value = {};
  voiceVolumes.value = {};
  voiceJoinedUids.value = [];
  pendingVoiceEvents = [];
  if (voiceNoticeTimer) {
    clearTimeout(voiceNoticeTimer);
    voiceNoticeTimer = null;
  }
}

function failAndLeaveVoice(message: string) {
  if (!voice.value) return;
  pushToast(message, "bad");
  clearVoiceUi();
  void voiceApi.leave().catch(() => {});
  syncVoicePresence();
}

function syncVoicePresence() {
  if (!user.value) return;
  void api.presenceHeartbeat().catch(() => {});
  if (activeSection.value === "groups" && selectedId.value && !detailLoading.value) {
    void loadDetail(selectedId.value, true);
  }
}

function handleVoiceEvent(payload: VoiceEventPayload) {
  if (!voice.value) {
    if (voiceJoining.value) {
      pendingVoiceEvents.push(payload);
      if (pendingVoiceEvents.length > 100) pendingVoiceEvents.shift();
    }
    return;
  }
  if (payload.channelId && payload.channelId !== voice.value.channelId) return;
  switch (payload.kind) {
    case "joinSuccess":
      voiceUid.value = payload.uid;
      voiceStatus.value = "connected";
      voiceError.value = null;
      break;
    case "rejoinSuccess":
      voiceStatus.value = "connected";
      voiceError.value = null;
      showVoiceNotice("已重新连接语音");
      break;
    case "connectionState":
      if (payload.code === 2) {
        if (voiceStatus.value !== "reconnecting") voiceStatus.value = "connecting";
      } else if (payload.code === 3) {
        const wasReconnecting = voiceStatus.value === "reconnecting";
        voiceStatus.value = "connected";
        voiceError.value = null;
        if (wasReconnecting) showVoiceNotice("已重新连接语音");
      } else if (payload.code === 4) {
        voiceStatus.value = "reconnecting";
        voiceError.value = "网络波动，正在重连语音…";
      } else if (payload.code === 5) {
        failAndLeaveVoice("语音连接失败，请稍后重新加入");
      } else if (payload.code === 1) {
        if (voiceStatus.value === "connected") voiceStatus.value = "connecting";
      }
      break;
    case "error":
      if (payload.code === 109 || payload.code === 110) {
        failAndLeaveVoice("语音令牌失效，请重新加入语音");
      } else if (payload.code !== 0) {
        voiceError.value = `语音错误（${payload.code}）`;
      }
      break;
    case "tokenExpiring":
      showVoiceNotice("语音令牌即将到期，正在更新…", 5000);
      break;
    case "tokenRenewed":
      if (voice.value && payload.expiresAt) {
        voice.value = { ...voice.value, expiresAt: payload.expiresAt };
      }
      showVoiceNotice("语音令牌已更新");
      break;
    case "tokenRenewFailed":
      voiceStatus.value = "reconnecting";
      voiceError.value = `语音令牌续签失败${payload.message ? `：${payload.message}` : ""}`;
      pushToast("语音令牌续签失败", "bad");
      break;
    case "userInfo":
      if (payload.uid && payload.userAccount) {
        voiceAccounts.value = { ...voiceAccounts.value, [payload.uid]: payload.userAccount };
        if (voice.value && payload.userAccount === voice.value.account) {
          voiceUid.value = payload.uid;
        }
      }
      break;
    case "userJoined":
      if (payload.uid && !voiceJoinedUids.value.includes(payload.uid)) {
        voiceJoinedUids.value = [...voiceJoinedUids.value, payload.uid];
      }
      break;
    case "userOffline": {
      voiceJoinedUids.value = voiceJoinedUids.value.filter((uid) => uid !== payload.uid);
      const accounts = { ...voiceAccounts.value };
      delete accounts[payload.uid];
      voiceAccounts.value = accounts;
      const volumes = { ...voiceVolumes.value };
      delete volumes[payload.uid];
      voiceVolumes.value = volumes;
      break;
    }
    case "audioVolume": {
      const target = payload.uid === 0 ? (voiceUid.value ?? 0) : payload.uid;
      voiceVolumes.value = { ...voiceVolumes.value, [target]: payload.code };
      break;
    }
    case "left":
      if (voice.value) {
        const name = voice.value.channelName;
        clearVoiceUi();
        pushToast(`已离开语音 #${name}`, "ok");
      }
      break;
    case "voiceLeaseEnded":
      failAndLeaveVoice(payload.message ?? "语音会话已结束");
      break;
    case "unauthorized":
      if (voice.value) {
        clearVoiceUi();
        void voiceApi.leave().catch(() => {});
      }
      handleUnauthorized();
      break;
  }
}

async function joinVoice(groupId: string, channelId: string, channelName: string) {
  if (voiceJoining.value) return;
  if (voice.value?.channelId === channelId && voice.value.groupId === groupId) {
    pushToast("已经在该频道的语音中", "ok");
    return;
  }
  voiceJoining.value = true;
  voiceJoiningChannelId.value = channelId;
  pendingVoiceEvents = [];
  try {
    const groupName =
      groups.value.find((group) => group.id === groupId)?.name ??
      (detail.value?.group.id === groupId ? detail.value.group.name : "");
    const info = await voiceApi.join(channelId, groupId, channelName, groupName);
    const queued = [...pendingVoiceEvents];
    clearVoiceUi();
    voice.value = info;
    voiceUid.value = info.uid;
    voiceMuted.value = info.muted;
    voiceStatus.value = "connecting";
    pendingVoiceEvents = [];
    syncVoicePresence();
    for (const event of queued) {
      if (!event.channelId || event.channelId === info.channelId) handleVoiceEvent(event);
    }
  } catch (error) {
    pendingVoiceEvents = [];
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
    else {
      pushToast(normalized.message, "bad");
      // 后端可能已停止旧语音但新加入失败，按真实状态同步界面。
      try {
        const current = await voiceApi.current();
        if (!current || current.channelId !== voice.value?.channelId) clearVoiceUi();
      } catch {
        clearVoiceUi();
      }
    }
  } finally {
    voiceJoining.value = false;
    voiceJoiningChannelId.value = null;
  }
}

async function toggleVoiceMute() {
  if (!voice.value) return;
  const next = !voiceMuted.value;
  try {
    await voiceApi.setMuted(next);
    voiceMuted.value = next;
  } catch (error) {
    pushToast(normalizeError(error).message, "bad");
  }
}

async function leaveVoice() {
  if (!voice.value) return;
  const name = voice.value.channelName;
  clearVoiceUi();
  try {
    await voiceApi.leave();
  } catch (error) {
    pushToast(normalizeError(error).message, "bad");
    return;
  }
  syncVoicePresence();
  pushToast(`已离开语音 #${name}`, "ok");
}

async function openVoiceInviteDialog() {
  if (!voice.value) {
    pushToast("先加入一个语音频道，再邀请好友", "bad");
    return;
  }
  invitedVoiceFriendIds.value = [];
  voiceInviteDialogOpen.value = true;
  await refreshFriends(true);
}

async function inviteFriendToVoice(friendId: string) {
  if (!voice.value || invitingFriendId.value) return;
  invitingFriendId.value = friendId;
  try {
    await api.inviteFriendToVoice(friendId, voice.value.channelId);
    if (!invitedVoiceFriendIds.value.includes(friendId)) {
      invitedVoiceFriendIds.value = [...invitedVoiceFriendIds.value, friendId];
    }
    const friend = friends.value?.friends.find((item) => item.user.id === friendId);
    const name = friend ? friend.remark || friend.user.displayName || friend.user.username : "好友";
    pushToast(`已邀请 ${name} 加入语音`, "ok");
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
    else pushToast(normalized.message, "bad");
  } finally {
    invitingFriendId.value = null;
  }
}

async function acceptVoiceInvite(invite: VoiceInvite) {
  if (acceptingInviteId.value) return;
  acceptingInviteId.value = invite.id;
  try {
    const accepted = await api.acceptVoiceInvite(invite.id);
    voiceInvites.value = voiceInvites.value.filter((item) => item.id !== invite.id);
    await joinVoice(accepted.groupId, accepted.channelId, accepted.channelName);
    if (
      voice.value?.groupId === accepted.groupId &&
      voice.value?.channelId === accepted.channelId
    ) {
      await openChannelFromNotification(accepted.groupId, accepted.channelId);
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
    else {
      voiceInvites.value = voiceInvites.value.filter((item) => item.id !== invite.id);
      pushToast(normalized.message, "bad");
    }
  } finally {
    acceptingInviteId.value = null;
  }
}

async function declineVoiceInvite(invite: VoiceInvite) {
  voiceInvites.value = voiceInvites.value.filter((item) => item.id !== invite.id);
  try {
    await api.declineVoiceInvite(invite.id);
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
    else pushToast(normalized.message, "bad");
  }
}

function ensureSelectedChannel() {
  const channels = detail.value?.channels ?? [];
  if (channels.length === 0) {
    selectedChannelId.value = null;
    return;
  }
  if (!selectedChannelId.value || !channels.some((item) => item.id === selectedChannelId.value)) {
    selectedChannelId.value = channels[0].id;
  }
}

function clearSessionState() {
  const hadVoice = voice.value !== null;
  clearVoiceUi();
  if (hadVoice) void voiceApi.leave().catch(() => {});
  stopFriendsPolling();
  user.value = null;
  groups.value = [];
  selectedId.value = null;
  selectedChannelId.value = null;
  mobileView.value = "channels";
  detail.value = null;
  dialog.value = null;
  activeSection.value = "groups";
  friends.value = null;
  dmThreads.value = [];
  friendsTab.value = "friends";
  selectedThreadId.value = null;
  profileDialog.value = null;
  adminDialogOpen.value = false;
  settings.value = null;
  presence.value = null;
  voiceInvites.value = [];
  voiceInviteDialogOpen.value = false;
  invitedVoiceFriendIds.value = [];
  invitingFriendId.value = null;
  acceptingInviteId.value = null;
  stopPresenceHeartbeat();
  resetSelfMuteTracking();
  stopNotificationSession();
}

function resetSelfMuteTracking() {
  if (selfMuteTimer) {
    clearTimeout(selfMuteTimer);
    selfMuteTimer = null;
  }
  knownMuteUntil = null;
}

function syncSelfMute() {
  const selfMember = detail.value?.members.find((member) => member.id === user.value?.id);
  const raw = selfMember?.mutedUntil ?? null;
  const active = typeof raw === "number" && raw > Date.now() ? raw : null;
  if (active === knownMuteUntil) return;
  if (selfMuteTimer) {
    clearTimeout(selfMuteTimer);
    selfMuteTimer = null;
  }
  const previous = knownMuteUntil;
  knownMuteUntil = active;
  if (active !== null) {
    pushToast("你已被禁言，暂时无法发送消息和加入语音", "bad");
    selfMuteTimer = setTimeout(() => {
      selfMuteTimer = null;
      if (knownMuteUntil !== active) return;
      knownMuteUntil = null;
      pushToast("你的禁言已解除，可以正常发送消息和加入语音了", "ok");
      if (activeSection.value === "groups" && selectedId.value) {
        void loadDetail(selectedId.value, true);
      }
    }, Math.max(0, active - Date.now()) + 250);
  } else if (previous !== null) {
    pushToast("你的禁言已解除，可以正常发送消息和加入语音了", "ok");
  }
}

function handleUnauthorized() {
  clearSessionState();
  pushToast("登录状态已失效，请重新登录", "bad");
}

async function loadDetail(groupId: string, quiet = false) {
  if (!quiet) {
    if (detail.value?.group.id !== groupId) {
      selectedChannelId.value = null;
      resetSelfMuteTracking();
    }
    detailLoading.value = true;
    detail.value = null;
  }
  try {
    detail.value = await api.groupDetail(groupId);
    ensureSelectedChannel();
    syncSelfMute();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      handleUnauthorized();
      return;
    }
    if (normalized.code === "group_not_found") {
      pushToast("群组不存在或你已不在其中", "bad");
      await loadGroups();
      return;
    }
    pushToast(normalized.message, "bad");
  } finally {
    detailLoading.value = false;
  }
}

async function refreshGroupsOnly() {
  try {
    groups.value = await api.listGroups();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      handleUnauthorized();
    }
  }
}

function stopFriendsPolling() {
  if (friendsTimer) {
    clearInterval(friendsTimer);
    friendsTimer = null;
  }
}

function stopPresenceHeartbeat() {
  if (presenceTimer) {
    clearInterval(presenceTimer);
    presenceTimer = null;
  }
}

function startPresenceHeartbeat() {
  stopPresenceHeartbeat();
  presenceTimer = setInterval(() => {
    if (!user.value) return;
    void api.presenceHeartbeat().catch((error) => {
      if (normalizeError(error).code === "unauthorized") handleUnauthorized();
    });
  }, 60000);
  void api.presenceHeartbeat().catch(() => {});
}

function stopNotificationSession() {
  if (notificationTimer) {
    clearInterval(notificationTimer);
    notificationTimer = null;
  }
  notificationPolling = false;
  notificationCursor = null;
  notificationUserId = "";
  channelSeenStorageKey = "";
  initialSeenPending = false;
  channelLatest.value = {};
  channelSeen.value = {};
  dmNotices.value = [];
  notifiedActivityIds.clear();
  dmBaselineReady = false;
  knownDmLast = new Map();
  friendsBaselineReady = false;
  knownIncomingIds = new Set();
}

function startNotificationSession() {
  if (!user.value) return;
  if (isAndroidWebView) prepareAndroidResume();
  void setupSystemNotifications();
  if (notificationTimer) {
    clearInterval(notificationTimer);
    notificationTimer = null;
  }
  notificationPolling = false;
  const uid = user.value.id;
  if (notificationUserId !== uid) {
    notificationUserId = uid;
    channelSeenStorageKey = `lume:channel-seen:${uid}`;
    const rawCursor = storageGet(`lume:notify-cursor:${uid}`);
    const parsedCursor = rawCursor === null ? null : Number(rawCursor);
    notificationCursor =
      parsedCursor !== null && Number.isFinite(parsedCursor) && parsedCursor > 0
        ? parsedCursor
        : null;
    const rawSeen = storageGet(channelSeenStorageKey);
    channelSeen.value =
      rawSeen === null ? {} : storageRead<Record<string, number>>(channelSeenStorageKey, {});
    initialSeenPending = rawSeen === null;
    channelLatest.value = {};
    notifiedActivityIds.clear();
  }
  dmBaselineReady = false;
  knownDmLast = new Map();
  friendsBaselineReady = false;
  knownIncomingIds = new Set();
  void pollChannelActivity();
  notificationTimer = setInterval(() => void pollChannelActivity(), 4000);
  syncBackgroundNotify();
}

function applyActivity(
  data: ChannelActivityResponse & { channels?: ActivityChannelLatest[] },
  uid: string,
) {
  if (user.value?.id !== uid) return;
  if (Array.isArray(data.voiceInvites)) voiceInvites.value = data.voiceInvites;
  if (Array.isArray(data.dmNotices)) dmNotices.value = data.dmNotices;
  if (data.channels) {
    const latest: Record<string, { at: number; authorId: string }> = {};
    for (const channel of data.channels) {
      latest[channel.channelId] = {
        at: channel.latestAt,
        authorId: channel.latestAuthorId ?? "",
      };
    }
    channelLatest.value = latest;
    if (initialSeenPending) {
      const baseline: Record<string, number> = {};
      for (const channel of data.channels) baseline[channel.channelId] = channel.latestAt;
      channelSeen.value = { ...channelSeen.value, ...baseline };
      initialSeenPending = false;
      persistChannelSeen();
    }
  }
  for (const message of data.messages) {
    if (notifiedActivityIds.has(message.id)) continue;
    rememberActivityId(message.id);
    const known = channelLatest.value[message.channelId];
    if (!known || known.at < message.createdAt) {
      channelLatest.value = {
        ...channelLatest.value,
        [message.channelId]: { at: message.createdAt, authorId: message.authorId },
      };
    }
    if (isViewingChannel(message.groupId, message.channelId)) {
      markChannelSeen(message.channelId, Math.max(Date.now(), message.createdAt));
      continue;
    }
    pushNotice(
      `${message.groupName} · #${message.channelName}`,
      `${message.authorName}：${activityPreview(message)}`,
      () => void openChannelFromNotification(message.groupId, message.channelId),
    );
  }
  markViewedChannelSeen();
  if (typeof data.cursor === "number" && Number.isFinite(data.cursor)) {
    const nextCursor = Math.max(notificationCursor ?? 0, data.cursor);
    if (nextCursor !== notificationCursor) {
      notificationCursor = nextCursor;
      storageWrite(`lume:notify-cursor:${uid}`, nextCursor);
      syncBackgroundNotify();
    }
  }
}

async function pollChannelActivity() {
  if (!user.value || notificationPolling) return;
  if (isAndroidWebView && document.visibilityState === "hidden") return;
  const uid = user.value.id;
  notificationPolling = true;
  const epoch = notificationEpoch;
  let stale = false;
  try {
    const baseline = isAndroidWebView && androidNeedsBaseline;
    const data = await api.channelActivity(
      baseline ? undefined : (notificationCursor ?? undefined),
    );
    if (user.value?.id === uid) {
      if (epoch !== notificationEpoch) {
        // 请求期间应用被切到后台（或重新进入前台）：丢弃旧游标响应，等基线轮询。
        stale = true;
      } else {
        if (baseline) {
          androidNeedsBaseline = false;
          resetBackgroundBaselines();
        }
        applyActivity(data, uid);
      }
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
  } finally {
    notificationPolling = false;
  }
  if (stale && user.value) void pollChannelActivity();
}

async function dismissDmNotice(noticeId: string) {
  dmNotices.value = dmNotices.value.filter((notice) => notice.id !== noticeId);
  try {
    await api.readDmNotice(noticeId);
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
    else void pollChannelActivity();
  }
}

async function openChannelFromNotification(groupId: string, channelId: string) {
  if (!user.value) return;
  if (!groups.value.some((group) => group.id === groupId)) {
    await refreshGroupsOnly();
  }
  if (!groups.value.some((group) => group.id === groupId)) {
    pushToast("群组不存在或你已不在其中", "bad");
    return;
  }
  if (selectedId.value !== groupId || detail.value?.group.id !== groupId) {
    await selectGroup(groupId);
  }
  if (
    detail.value?.group.id !== groupId ||
    !detail.value.channels.some((channel) => channel.id === channelId)
  ) {
    return;
  }
  activeSection.value = "groups";
  selectedChannelId.value = channelId;
  mobileView.value = "chat";
  markViewedChannelSeen();
}

function isViewingDmThread(peerId: string): boolean {
  return (
    activeSection.value === "friends" &&
    selectedThreadId.value === peerId &&
    mobileView.value === "chat" &&
    isWindowActive()
  );
}

function notifyNewDirectMessages(threads: DmThread[]) {
  if (!user.value) return;
  const me = user.value.id;
  if (!dmBaselineReady) {
    knownDmLast = new Map(threads.map((thread) => [thread.id, thread.lastMessage.id]));
    dmBaselineReady = true;
    return;
  }
  const present = new Set<string>();
  for (const thread of threads) {
    present.add(thread.id);
    const last = thread.lastMessage;
    if (knownDmLast.get(thread.id) === last.id) continue;
    knownDmLast.set(thread.id, last.id);
    if (last.senderId === me || thread.unreadCount <= 0) continue;
    if (isViewingDmThread(thread.peer.id)) continue;
    const name = thread.remark || thread.peer.displayName || thread.peer.username;
    const title = thread.stranger ? "陌生人私聊" : "私聊消息";
    pushNotice(`${title} · ${name}`, previewText(last.content, "[新消息]"), () =>
      void openDm(thread.peer.id),
    );
  }
  for (const id of Array.from(knownDmLast.keys())) {
    if (!present.has(id)) knownDmLast.delete(id);
  }
}

function notifyNewFriendRequests(response: FriendsResponse) {
  const incoming = response.incoming ?? [];
  if (!friendsBaselineReady) {
    knownIncomingIds = new Set(incoming.map((request) => request.id));
    friendsBaselineReady = true;
    return;
  }
  const current = new Set<string>();
  for (const request of incoming) {
    current.add(request.id);
    if (knownIncomingIds.has(request.id)) continue;
    knownIncomingIds.add(request.id);
    const name = request.profile.displayName || request.profile.username;
    pushNotice("好友申请", `${name} 请求添加你为好友`, () => selectFriendsTab("pending"));
  }
  for (const id of Array.from(knownIncomingIds)) {
    if (!current.has(id)) knownIncomingIds.delete(id);
  }
}

async function changePresenceStatus(status: PresenceStatus) {
  try {
    presence.value = await api.updatePresence({ status });
    pushToast(`状态已切换为「${presenceLabel(presence.value.status)}」`, "ok");
    void refreshFriends(true);
    if (activeSection.value === "groups" && selectedId.value) void loadDetail(selectedId.value, true);
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
    else pushToast(normalized.message, "bad");
  }
}

async function changeVoiceVisibility(visible: boolean) {
  try {
    presence.value = await api.updatePresence({ voiceVisible: visible });
    pushToast(visible ? "已向他人显示「语音中」" : "已向他人隐藏「语音中」", "ok");
    void refreshFriends(true);
    if (activeSection.value === "groups" && selectedId.value) void loadDetail(selectedId.value, true);
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
    else pushToast(normalized.message, "bad");
  }
}

function changeIgnoreDnd(enabled: boolean) {
  ignoreDndSync.value = enabled;
  try {
    if (enabled) localStorage.setItem(IGNORE_DND_KEY, "1");
    else localStorage.removeItem(IGNORE_DND_KEY);
  } catch {
    // Local storage unavailable: the choice still applies to this window session.
  }
  const presetName = presenceLabel(presence.value?.status);
  syncBackgroundNotify();
  pushToast(
    enabled
      ? "已在此设备关闭勿扰同步，勿扰状态下仍会提醒"
      : `已恢复勿扰同步（当前状态：${presetName}）`,
    "ok",
  );
}

function startFriendsPolling() {
  stopFriendsPolling();
  friendsTimer = setInterval(() => {
    if (!user.value) return;
    void refreshFriends(true);
    if (activeSection.value === "groups" && selectedId.value && !detailLoading.value) {
      void loadDetail(selectedId.value, true);
    }
  }, 8000);
}

async function refreshFriends(quiet = false) {
  if (!user.value || friendsRefreshing) return;
  friendsRefreshing = true;
  if (!quiet && !friends.value) friendsLoading.value = true;
  try {
    const [nextFriends, nextThreads] = await Promise.all([
      api.listFriends(),
      api.listDmThreads(),
    ]);
    friends.value = nextFriends;
    dmThreads.value = nextThreads;
    notifyNewDirectMessages(nextThreads);
    notifyNewFriendRequests(nextFriends);
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      handleUnauthorized();
    } else if (!quiet) {
      pushToast(normalized.message, "bad");
    }
  } finally {
    friendsRefreshing = false;
    friendsLoading.value = false;
  }
}

async function refreshSelfProfile() {
  if (!user.value) return;
  try {
    const me = await api.authProfile();
    user.value = me.user;
    settings.value = me.settings;
    if (me.presence) presence.value = me.presence;
    else presence.value = await api.getPresence();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") handleUnauthorized();
  }
}

function selectHome() {
  activeSection.value = "friends";
  selectedThreadId.value = null;
  mobileView.value = "channels";
  void refreshFriends();
}

function selectFriendsTab(tab: FriendsTab) {
  activeSection.value = "friends";
  friendsTab.value = tab;
  selectedThreadId.value = null;
  mobileView.value = "chat";
  if (!friends.value) void refreshFriends();
}

function selectThread(peerId: string) {
  activeSection.value = "friends";
  selectedThreadId.value = peerId;
  mobileView.value = "chat";
}

async function openDm(peerId: string) {
  profileDialog.value = null;
  if (isMobileClient) {
    selectThread(peerId);
    void refreshFriends(true);
    return;
  }
  try {
    await api.openDmWindow(peerId);
    void refreshFriends(true);
  } catch (error) {
    pushToast(normalizeError(error).message, "bad");
  }
}

function openProfile(targetId: string | null, isSelf = false) {
  profileDialog.value = { targetId, isSelf };
}

function handleFriendsChanged() {
  void refreshFriends();
  if (activeSection.value === "groups" && selectedId.value) void loadDetail(selectedId.value, true);
}

function handleUserUpdated(me: MeResponse) {
  user.value = me.user;
  settings.value = me.settings;
  if (me.presence) presence.value = me.presence;
  void refreshFriends(true);
  if (activeSection.value === "groups" && selectedId.value) void loadDetail(selectedId.value, true);
}

async function loadGroups(preferredId?: string | null) {
  groupsLoading.value = true;
  try {
    const list = await api.listGroups();
    groups.value = list;
    const want = preferredId ?? selectedId.value;
    if (want && list.some((group) => group.id === want)) {
      if (selectedId.value !== want || !detail.value || detail.value.group.id !== want) {
        selectedId.value = want;
        selectedChannelId.value = null;
        await loadDetail(want);
      } else {
        await loadDetail(want, true);
      }
      return;
    }
    const first = list[0];
    if (first) {
      selectedId.value = first.id;
      selectedChannelId.value = null;
      await loadDetail(first.id);
    } else {
      selectedId.value = null;
      selectedChannelId.value = null;
      detail.value = null;
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      handleUnauthorized();
    } else {
      pushToast(normalized.message, "bad");
    }
  } finally {
    groupsLoading.value = false;
  }
}

async function selectGroup(groupId: string) {
  activeSection.value = "groups";
  if (selectedId.value === groupId && detail.value?.group.id === groupId) return;
  selectedId.value = groupId;
  selectedChannelId.value = null;
  mobileView.value = "channels";
  await loadDetail(groupId);
}

function selectChannel(channelId: string) {
  if (!detail.value?.channels.some((item) => item.id === channelId)) return;
  selectedChannelId.value = channelId;
  mobileView.value = "chat";
}

function selectVoiceFromSidebar(channel: Channel) {
  if (!detail.value) return;
  const groupId = detail.value.group.id;
  selectedChannelId.value = channel.id;
  mobileView.value = "chat";
  if (voice.value?.channelId === channel.id && voice.value.groupId === groupId) return;
  void joinVoice(groupId, channel.id, channel.name);
}

async function refreshCurrent() {
  if (!selectedId.value) return;
  await Promise.all([loadDetail(selectedId.value, true), refreshGroupsOnly()]);
}

async function handleCreated(group: Group) {
  dialog.value = null;
  mobileView.value = "channels";
  pushToast(`群组「${group.name}」已创建`, "ok");
  await loadGroups(group.id);
}

async function handleJoined(result: { group: Group; alreadyMember: boolean }) {
  dialog.value = null;
  mobileView.value = "channels";
  pushToast(
    result.alreadyMember
      ? `你已经在「${result.group.name}」中`
      : `已加入群组「${result.group.name}」`,
    "ok",
  );
  await loadGroups(result.group.id);
}

async function handleLeft() {
  selectedId.value = null;
  selectedChannelId.value = null;
  mobileView.value = "channels";
  detail.value = null;
  resetSelfMuteTracking();
  await loadGroups();
}

async function handleAuthenticated(nextUser: User) {
  user.value = nextUser;
  selectedId.value = null;
  selectedChannelId.value = null;
  mobileView.value = "channels";
  detail.value = null;
  resetSelfMuteTracking();
  activeSection.value = "groups";
  friends.value = null;
  dmThreads.value = [];
  friendsTab.value = "friends";
  selectedThreadId.value = null;
  startNotificationSession();
  await loadGroups();
  await Promise.all([refreshFriends(), refreshSelfProfile()]);
  startFriendsPolling();
  startPresenceHeartbeat();
}

async function logout() {
  try {
    await api.logout();
  } catch {
    // 本地会话无论如何都会清理
  }
  clearSessionState();
  pushToast("已退出登录", "ok");
}

function handleAccountDeleted() {
  profileDialog.value = null;
  adminDialogOpen.value = false;
  clearSessionState();
  pushToast("账号已注销，你的数据已从服务器删除", "ok");
}

function handleClearLocalSettings(logoutAfter: boolean) {
  profileDialog.value = null;
  adminDialogOpen.value = false;
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key && key.startsWith("lume:")) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // 本机存储不可用时忽略，仍然清理内存缓存
  }
  clearMediaCache();
  ignoreDndSync.value = false;
  if (logoutAfter) {
    void logout();
    return;
  }
  pushToast("本机设置与缓存已清除，文字消息保留在云端", "ok");
  window.setTimeout(() => window.location.reload(), 650);
}

function openAdminFromProfile() {
  profileDialog.value = null;
  adminDialogOpen.value = true;
}

watch(
  [() => activeSection.value, () => selectedChannelId.value, () => detail.value?.group.id ?? ""],
  () => {
    markViewedChannelSeen();
  },
);

function handleHardwareBack(): boolean {
  if (dismissTopBack()) return true;
  if (user.value && mobileView.value === "chat") {
    mobileView.value = "channels";
    return true;
  }
  return false;
}

// Android 原生通知点击、语音通知按钮通过 WebView 调用这些函数。
// 返回 true 表示原生侧可以停止重试；false 表示页面还没准备好接收。
interface NativeOpenTarget {
  type?: string;
  groupId?: string;
  channelId?: string;
  peerId?: string;
}

function syncBackgroundNotify() {
  if (!isAndroidWebView || !user.value) return;
  // 后台期间由原生服务读取配置并推进游标，WebView 不覆盖文件。
  if (document.visibilityState === "hidden") return;
  void api.backgroundNotifySync(ignoreDndSync.value, notificationCursor).catch(() => {});
}

function handleNativeOpen(raw: unknown): boolean {
  if (!user.value) return false;
  // 点击通知回到应用：先建立提醒基线，避免打开私聊/频道时把后台已通知的消息再弹一遍。
  if (isAndroidWebView) prepareAndroidResume();
  let target: NativeOpenTarget | null = null;
  if (typeof raw === "string") {
    try {
      target = JSON.parse(raw) as NativeOpenTarget;
    } catch {
      return false;
    }
  } else if (raw && typeof raw === "object") {
    target = raw as NativeOpenTarget;
  }
  if (!target) return false;
  switch (target.type) {
    case "channel":
      if (!target.groupId || !target.channelId) return false;
      void openChannelFromNotification(target.groupId, target.channelId);
      return true;
    case "dm":
      if (!target.peerId) return false;
      void openDm(target.peerId);
      return true;
    case "friends_pending":
      selectFriendsTab("pending");
      return true;
    case "voice_invite":
    case "dm_notice":
      // 语音邀请与安全提醒在页面内以卡片/横幅呈现，点通知只需回到应用。
      return true;
    default:
      return false;
  }
}

function handleNativeVoiceAction(action: string): boolean {
  if (action === "toggle_mute") {
    if (voice.value) void toggleVoiceMute();
    return true;
  }
  if (action === "leave") {
    if (voice.value) void leaveVoice();
    return true;
  }
  return false;
}

onBeforeUnmount(() => {
  delete (window as typeof window & { __lumeHandleBack?: () => boolean }).__lumeHandleBack;
  delete (window as typeof window & { __lumeNativeOpen?: unknown }).__lumeNativeOpen;
  delete (window as typeof window & { __lumeNativeVoiceAction?: unknown })
    .__lumeNativeVoiceAction;
  if (unlistenVoice) {
    unlistenVoice();
    unlistenVoice = null;
  }
  if (voiceNoticeTimer) {
    clearTimeout(voiceNoticeTimer);
    voiceNoticeTimer = null;
  }
  stopFriendsPolling();
  stopPresenceHeartbeat();
  stopNotificationSession();
  window.removeEventListener("focus", handleWindowFocus);
  document.removeEventListener("visibilitychange", handleVisibilityChange);
});

onMounted(async () => {
  (window as typeof window & { __lumeHandleBack?: () => boolean }).__lumeHandleBack =
    handleHardwareBack;
  Object.assign(window, {
    __lumeNativeOpen: handleNativeOpen,
    __lumeNativeVoiceAction: handleNativeVoiceAction,
  });
  window.addEventListener("focus", handleWindowFocus);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  try {
    unlistenVoice = await listen<VoiceEventPayload>("voice-event", (event) => {
      handleVoiceEvent(event.payload);
    });
  } catch {
    // 非 Tauri 环境下没有事件桥，忽略即可
  }
  try {
    apiBase.value = await api.baseUrl();
    user.value = await api.authRestore();
    if (user.value) {
      startNotificationSession();
      await loadGroups();
      await Promise.all([refreshFriends(), refreshSelfProfile()]);
      startFriendsPolling();
      startPresenceHeartbeat();
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code !== "unauthorized") {
      bootError.value = normalized.message;
    }
  } finally {
    booting.value = false;
  }
});
</script>

<template>
  <div v-if="booting" class="boot-screen">
    <img class="brand-logo" :src="logoLight" alt="Lume" width="552" height="283" />
    <span class="spinner" aria-hidden="true"></span>
    <p>{{ bootError ?? "正在恢复登录状态…" }}</p>
  </div>

  <AuthScreen v-else-if="!user" :api-base="apiBase" @authenticated="handleAuthenticated" />

  <div v-else class="dc-app" :class="{ 'dc-mobile-chat': mobileView === 'chat' }">
    <div v-if="dmNotices.length > 0" class="dc-safety-banner-stack" aria-live="assertive">
      <div
        v-for="notice in dmNotices"
        :key="notice.id"
        class="dc-safety-banner"
        role="alert"
      >
        <Icon name="shield" :size="16" />
        <span>{{ notice.content }}</span>
        <button
          class="btn small ghost"
          type="button"
          @click="dismissDmNotice(notice.id)"
        >
          知道了
        </button>
      </div>
    </div>
    <GroupRail
      :groups="groups"
      :selected-id="selectedId"
      :voice-group-id="voice?.groupId ?? null"
      :voice-status="voice ? voiceStatus : null"
      :loading="groupsLoading"
      :home-active="activeSection === 'friends'"
      :dm-unread="dmUnread"
      :pending-count="pendingCount"
      @select="selectGroup"
      @home="selectHome"
      @create="dialog = 'create'"
      @join="dialog = 'join'"
    />

    <ChannelSidebar
      v-if="activeSection === 'groups'"
      :group="detail?.group ?? null"
      :channels="detail?.channels ?? []"
      :selected-channel-id="selectedChannelId"
      :voice-channel-id="voice?.channelId ?? null"
      :voice-channel-name="voice?.channelName ?? null"
      :voice-status="voiceStatus"
      :voice-muted="voiceMuted"
      :voice-notice="voiceNotice"
      :voice-error="voiceError"
      :voice-joining-channel-id="voiceJoiningChannelId"
      :voice-participants="voiceParticipants"
      :user="user"
      :role="detail?.group.role ?? 'member'"
      :presence="presence"
      :unread-channel-ids="unreadChannelIds"
      :ignore-dnd="ignoreDndSync"
      @select-channel="selectChannel"
      @join-voice="selectVoiceFromSidebar"
      @leave-voice="leaveVoice"
      @toggle-mute="toggleVoiceMute"
      @invite-friends="openVoiceInviteDialog"
      @open-invite="groupPanelRef?.openInvite()"
      @open-create-channel="groupPanelRef?.openCreateChannel()"
      @leave-group="groupPanelRef?.requestLeave()"
      @open-profile="profileDialog = { targetId: null, isSelf: true }"
      @logout="logout"
      @status-change="changePresenceStatus"
      @voice-visible="changeVoiceVisibility"
      @ignore-dnd="changeIgnoreDnd"
    />

    <GroupPanel
      v-if="activeSection === 'groups'"
      ref="groupPanelRef"
      :detail="detail"
      :user="user"
      :loading="detailLoading"
      :selected-channel-id="selectedChannelId"
      :voice-channel-id="voice?.channelId ?? null"
      :voice-channel-name="voice?.channelName ?? null"
      :voice-joining-channel-id="voiceJoiningChannelId"
      :voice-status="voiceStatus"
      :voice-muted="voiceMuted"
      :voice-participants="voiceParticipants"
      :voice-notice="voiceNotice"
      :voice-error="voiceError"
      @refresh="refreshCurrent"
      @left="handleLeft"
      @toast="pushToast"
      @unauthorized="handleUnauthorized"
      @open-create="dialog = 'create'"
      @open-join="dialog = 'join'"
      @join-voice="joinVoice"
      @leave-voice="leaveVoice"
      @toggle-mute="toggleVoiceMute"
      @open-dm="openDm"
      @back="mobileView = 'channels'"
    />

    <template v-else>
      <FriendsSidebar
        :friends="friends"
        :threads="dmThreads"
        :tab="friendsTab"
        :selected-thread-id="selectedThreadId"
        :pending-count="pendingCount"
        :unread-total="dmUnread"
        :loading="friendsLoading"
        :user="user"
        :presence="presence"
        :ignore-dnd="ignoreDndSync"
        @select-tab="selectFriendsTab"
        @select-thread="openDm($event.peer.id)"
        @logout="logout"
        @open-profile="profileDialog = { targetId: null, isSelf: true }"
        @status-change="changePresenceStatus"
        @voice-visible="changeVoiceVisibility"
        @ignore-dnd="changeIgnoreDnd"
      />

      <DmChat
        v-if="selectedThreadId"
        :key="selectedThreadId"
        :peer-id="selectedThreadId"
        :thread="selectedThread"
        :current-user="user"
        @back="mobileView = 'channels'"
        @open-profile="openProfile($event)"
        @threads-changed="refreshFriends(true)"
        @toast="pushToast"
        @unauthorized="handleUnauthorized"
      />
      <FriendsHome
        v-else
        :friends="friends"
        :loading="friendsLoading"
        :tab="friendsTab"
        :current-user="user"
        @tab-change="selectFriendsTab"
        @open-profile="openProfile($event)"
        @open-dm="openDm"
        @friends-changed="handleFriendsChanged"
        @toast="pushToast"
        @unauthorized="handleUnauthorized"
        @back="mobileView = 'channels'"
      />
    </template>

    <CreateGroupDialog v-if="dialog === 'create'" @close="dialog = null" @created="handleCreated" />
    <JoinGroupDialog v-if="dialog === 'join'" @close="dialog = null" @joined="handleJoined" />
    <ProfileDialog
      v-if="profileDialog"
      :target-id="profileDialog.targetId"
      :is-self="profileDialog.isSelf"
      :current-user="user"
      :friends="friends"
      :settings="settings"
      @close="profileDialog = null"
      @changed="handleFriendsChanged"
      @user-updated="handleUserUpdated"
      @open-dm="openDm"
      @toast="pushToast"
      @unauthorized="handleUnauthorized"
      @account-deleted="handleAccountDeleted"
      @clear-local="handleClearLocalSettings"
      @open-admin="openAdminFromProfile"
    />
    <AdminModerationDialog
      v-if="adminDialogOpen"
      @close="adminDialogOpen = false"
      @toast="pushToast"
      @unauthorized="handleUnauthorized"
    />
    <VoiceInviteDialog
      v-if="voiceInviteDialogOpen && voice"
      :friends="friends?.friends ?? []"
      :group-name="voiceGroupName"
      :channel-name="voice.channelName"
      :invited-ids="invitedVoiceFriendIds"
      :busy-id="invitingFriendId"
      @invite="inviteFriendToVoice"
      @close="voiceInviteDialogOpen = false"
    />
  </div>

  <div v-if="voiceInvites.length > 0" class="voice-invite-stack" aria-live="polite">
    <div v-for="invite in voiceInvites" :key="invite.id" class="voice-invite-card">
      <span class="voice-invite-card-icon" aria-hidden="true">
        <Icon name="phone" :size="18" />
      </span>
      <div class="voice-invite-card-text">
        <strong>{{ invite.fromUserName }} 邀请你加入语音</strong>
        <span>{{ invite.groupName }} · #{{ invite.channelName }}</span>
      </div>
      <button
        class="btn small primary"
        type="button"
        :disabled="acceptingInviteId === invite.id"
        @click="acceptVoiceInvite(invite)"
      >
        {{ acceptingInviteId === invite.id ? "加入中…" : "加入" }}
      </button>
      <button class="btn small ghost" type="button" @click="declineVoiceInvite(invite)">
        忽略
      </button>
    </div>
  </div>

  <div class="toast-stack" aria-live="polite" aria-atomic="false">
    <component
      :is="toast.onClick ? 'button' : 'div'"
      v-for="toast in toasts"
      :key="toast.id"
      class="toast"
      :class="[toast.tone, { 'toast-clickable': !!toast.onClick }]"
      :type="toast.onClick ? 'button' : undefined"
      @click="toast.onClick?.()"
    >
      <template v-if="toast.title">
        <span class="toast-title">{{ toast.title }}</span>
        <span class="toast-body">{{ toast.body }}</span>
      </template>
      <template v-else>{{ toast.message }}</template>
    </component>
  </div>
</template>
