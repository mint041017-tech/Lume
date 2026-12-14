<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { listen } from "@tauri-apps/api/event";
import {
  api,
  normalizeError,
  presenceLabel,
  type AuthSettings,
  type Channel,
  type DmThread,
  type FriendsResponse,
  type FriendsTab,
  type Group,
  type GroupDetail,
  type MeResponse,
  type PresenceSettings,
  type PresenceStatus,
  type User,
} from "./lib/api";
import {
  voice as voiceApi,
  type VoiceConnection,
  type VoiceEventPayload,
  type VoiceJoinInfo,
  type VoiceParticipantView,
} from "./lib/voice";
import AuthScreen from "./components/AuthScreen.vue";
import GroupRail from "./components/GroupRail.vue";
import ChannelSidebar from "./components/ChannelSidebar.vue";
import GroupPanel from "./components/GroupPanel.vue";
import FriendsSidebar from "./components/FriendsSidebar.vue";
import FriendsHome from "./components/FriendsHome.vue";
import DmChat from "./components/DmChat.vue";
import ProfileDialog from "./components/ProfileDialog.vue";
import CreateGroupDialog from "./components/CreateGroupDialog.vue";
import JoinGroupDialog from "./components/JoinGroupDialog.vue";
import logoLight from "./assets/lume-logo-light.png";

interface Toast {
  id: number;
  message: string;
  tone: "ok" | "bad";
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
const settings = ref<AuthSettings | null>(null);
const presence = ref<PresenceSettings | null>(null);
const toasts = ref<Toast[]>([]);
const groupPanelRef = ref<InstanceType<typeof GroupPanel> | null>(null);
const isMobileClient = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
let toastSeq = 0;
let friendsTimer: ReturnType<typeof setInterval> | null = null;
let friendsRefreshing = false;
let presenceTimer: ReturnType<typeof setInterval> | null = null;
let selfMuteTimer: ReturnType<typeof setTimeout> | null = null;
let knownMuteUntil: number | null = null;

const dmUnread = computed(() =>
  dmThreads.value.reduce((total, thread) => total + thread.unreadCount, 0),
);
const pendingCount = computed(() => friends.value?.incoming.length ?? 0);
const selectedThread = computed(
  () => dmThreads.value.find((thread) => thread.peer.id === selectedThreadId.value) ?? null,
);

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

function pushToast(message: string, tone: "ok" | "bad" = "ok") {
  const id = ++toastSeq;
  toasts.value.push({ id, message, tone });
  setTimeout(() => {
    toasts.value = toasts.value.filter((item) => item.id !== id);
  }, 3200);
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
    const info = await voiceApi.join(channelId, groupId, channelName);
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
  settings.value = null;
  presence.value = null;
  stopPresenceHeartbeat();
  resetSelfMuteTracking();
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
  clearSessionState();
  pushToast("账号已注销，你的数据已从服务器删除", "ok");
}

onBeforeUnmount(() => {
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
});

onMounted(async () => {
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
      @select-channel="selectChannel"
      @join-voice="selectVoiceFromSidebar"
      @leave-voice="leaveVoice"
      @toggle-mute="toggleVoiceMute"
      @open-invite="groupPanelRef?.openInvite()"
      @open-create-channel="groupPanelRef?.openCreateChannel()"
      @leave-group="groupPanelRef?.requestLeave()"
      @logout="logout"
      @status-change="changePresenceStatus"
      @voice-visible="changeVoiceVisibility"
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
        @select-tab="selectFriendsTab"
        @select-thread="openDm($event.peer.id)"
        @logout="logout"
        @open-profile="profileDialog = { targetId: null, isSelf: true }"
        @status-change="changePresenceStatus"
        @voice-visible="changeVoiceVisibility"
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
    />
  </div>

  <div class="toast-stack" aria-live="polite" aria-atomic="false">
    <div v-for="toast in toasts" :key="toast.id" class="toast" :class="toast.tone">
      {{ toast.message }}
    </div>
  </div>
</template>
