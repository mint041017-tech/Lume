<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { listen } from "@tauri-apps/api/event";
import {
  api,
  normalizeError,
  type Group,
  type GroupDetail,
  type User,
} from "./lib/api";
import {
  voice as voiceApi,
  type VoiceConnection,
  type VoiceEventPayload,
  type VoiceJoinInfo,
} from "./lib/voice";
import AuthScreen from "./components/AuthScreen.vue";
import GroupSidebar from "./components/GroupSidebar.vue";
import GroupPanel from "./components/GroupPanel.vue";
import CreateGroupDialog from "./components/CreateGroupDialog.vue";
import JoinGroupDialog from "./components/JoinGroupDialog.vue";
import VoiceDock from "./components/VoiceDock.vue";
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
const groupsLoading = ref(false);
const detailLoading = ref(false);
const dialog = ref<"create" | "join" | null>(null);
const toasts = ref<Toast[]>([]);
let toastSeq = 0;

interface VoiceParticipant {
  uid: number;
  label: string;
  volume: number;
  speaking: boolean;
  isSelf: boolean;
}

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
let pendingVoiceEvents: VoiceEventPayload[] = [];
let unlistenVoice: (() => void) | null = null;
let voiceNoticeTimer: ReturnType<typeof setTimeout> | null = null;

const voiceParticipants = computed<VoiceParticipant[]>(() => {
  const session = voice.value;
  if (!session) return [];
  const members = detail.value?.members ?? [];
  const accounts = voiceAccounts.value;
  const volumes = voiceVolumes.value;
  const selfUid = voiceUid.value;
  const list: VoiceParticipant[] = [];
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
  }
}

async function joinVoice(groupId: string, channelId: string, channelName: string) {
  if (voiceJoining.value) return;
  if (voice.value?.channelId === channelId) {
    pushToast("已经在该频道的语音中", "ok");
    return;
  }
  voiceJoining.value = true;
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
  pushToast(`已离开语音 #${name}`, "ok");
}

function clearSessionState() {
  const hadVoice = voice.value !== null;
  clearVoiceUi();
  if (hadVoice) void voiceApi.leave().catch(() => {});
  user.value = null;
  groups.value = [];
  selectedId.value = null;
  detail.value = null;
  dialog.value = null;
}

function handleUnauthorized() {
  clearSessionState();
  pushToast("登录状态已失效，请重新登录", "bad");
}

async function loadDetail(groupId: string, quiet = false) {
  if (!quiet) {
    detailLoading.value = true;
    detail.value = null;
  }
  try {
    detail.value = await api.groupDetail(groupId);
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

async function loadGroups(preferredId?: string | null) {
  groupsLoading.value = true;
  try {
    const list = await api.listGroups();
    groups.value = list;
    const want = preferredId ?? selectedId.value;
    if (want && list.some((group) => group.id === want)) {
      if (selectedId.value !== want || !detail.value || detail.value.group.id !== want) {
        selectedId.value = want;
        await loadDetail(want);
      } else {
        await loadDetail(want, true);
      }
      return;
    }
    const first = list[0];
    if (first) {
      selectedId.value = first.id;
      await loadDetail(first.id);
    } else {
      selectedId.value = null;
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
  if (selectedId.value === groupId && detail.value?.group.id === groupId) return;
  selectedId.value = groupId;
  await loadDetail(groupId);
}

async function refreshCurrent() {
  if (!selectedId.value) return;
  await Promise.all([loadDetail(selectedId.value, true), refreshGroupsOnly()]);
}

async function handleCreated(group: Group) {
  dialog.value = null;
  pushToast(`群组「${group.name}」已创建`, "ok");
  await loadGroups(group.id);
}

async function handleJoined(result: { group: Group; alreadyMember: boolean }) {
  dialog.value = null;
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
  detail.value = null;
  await loadGroups();
}

async function handleAuthenticated(nextUser: User) {
  user.value = nextUser;
  selectedId.value = null;
  detail.value = null;
  await loadGroups();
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

onBeforeUnmount(() => {
  if (unlistenVoice) {
    unlistenVoice();
    unlistenVoice = null;
  }
  if (voiceNoticeTimer) {
    clearTimeout(voiceNoticeTimer);
    voiceNoticeTimer = null;
  }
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

  <div v-else class="shell app-shell">
    <header class="topbar app-topbar">
      <div class="brand">
        <img class="brand-logo" :src="logoLight" alt="Lume" width="552" height="283" />
        <span class="brand-divider" aria-hidden="true"></span>
        <span class="brand-tagline">开黑语音 · 群组 · 屏幕分享</span>
      </div>
      <div class="topbar-right">
        <span class="base-chip">服务 <code>{{ apiBase }}</code></span>
        <span class="status-pill ok"><i aria-hidden="true"></i><span>第 3 步 · 语音闭环</span></span>
      </div>
    </header>

    <div class="workspace">
      <GroupSidebar
        :groups="groups"
        :selected-id="selectedId"
        :loading="groupsLoading"
        :user="user"
        @select="selectGroup"
        @create="dialog = 'create'"
        @join="dialog = 'join'"
        @logout="logout"
      />
      <GroupPanel
        :detail="detail"
        :user="user"
        :loading="detailLoading"
        :voice-channel-id="voice?.channelId ?? null"
        @refresh="refreshCurrent"
        @left="handleLeft"
        @toast="pushToast"
        @unauthorized="handleUnauthorized"
        @open-create="dialog = 'create'"
        @open-join="dialog = 'join'"
        @join-voice="joinVoice"
      />
    </div>

    <VoiceDock
      v-if="voice"
      :channel-name="voice.channelName"
      :status="voiceStatus"
      :muted="voiceMuted"
      :participants="voiceParticipants"
      :notice="voiceNotice"
      :error="voiceError"
      :busy="voiceJoining"
      @leave="leaveVoice"
      @toggle-mute="toggleVoiceMute"
    />

    <footer class="foot">
      <span>Lume 0.1.0 · 账号与群组 + 语音接入</span>
      <span>设计决策唯一来源：docs/project-memory.md</span>
    </footer>

    <CreateGroupDialog v-if="dialog === 'create'" @close="dialog = null" @created="handleCreated" />
    <JoinGroupDialog v-if="dialog === 'join'" @close="dialog = null" @joined="handleJoined" />
  </div>

  <div class="toast-stack" aria-live="polite" aria-atomic="false">
    <div v-for="toast in toasts" :key="toast.id" class="toast" :class="toast.tone">
      {{ toast.message }}
    </div>
  </div>
</template>

<style>
/* 语音停靠面板 */
.voice-dock {
  position: fixed;
  left: 20px;
  bottom: 20px;
  z-index: 70;
  width: min(320px, calc(100vw - 40px));
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border: 1px solid var(--border-strong);
  border-radius: 16px;
  background: rgba(15, 20, 28, 0.97);
  box-shadow: 0 20px 50px -24px rgba(0, 0, 0, 0.95);
}

.voice-dock-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.voice-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.voice-title strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.voice-dot {
  width: 9px;
  height: 9px;
  flex: 0 0 9px;
  border-radius: 50%;
  background: #f0b45c;
  box-shadow: 0 0 0 3px rgba(240, 180, 92, 0.16);
}

.voice-dot.connected {
  background: #59d49b;
  box-shadow: 0 0 0 3px rgba(89, 212, 155, 0.16);
}

.voice-dot.reconnecting,
.voice-dot.failed {
  background: #ff7373;
  box-shadow: 0 0 0 3px rgba(255, 115, 115, 0.16);
}

.voice-status {
  color: var(--muted);
  font-size: 11.5px;
  white-space: nowrap;
}

.voice-status.reconnecting,
.voice-status.failed {
  color: #ffb3b3;
}

.voice-notice,
.voice-error,
.voice-empty {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
}

.voice-notice {
  color: #f0c489;
}

.voice-error {
  color: #ffb3b3;
}

.voice-empty {
  color: var(--faint);
}

.voice-participants {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.voice-participants li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 8px;
  border: 1px solid rgba(255, 255, 255, 0.05);
  border-radius: 9px;
  background: rgba(7, 10, 15, 0.35);
  transition: border-color 0.15s ease;
}

.voice-participants li.speaking {
  border-color: rgba(89, 212, 155, 0.4);
}

.voice-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: #dfe6f0;
}

.voice-name em {
  margin-left: 4px;
  padding: 1px 5px;
  border-radius: 999px;
  background: rgba(240, 180, 92, 0.16);
  color: #f0c489;
  font-size: 10px;
  font-style: normal;
}

.voice-meter {
  width: 70px;
  height: 4px;
  flex: 0 0 70px;
  overflow: hidden;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
}

.voice-meter i {
  display: block;
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #59d49b, #f0b45c);
  transition: width 0.12s linear;
}

.voice-dock-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.voice-dock-actions .btn.active {
  border-color: rgba(240, 180, 92, 0.5);
  color: #f0c489;
}

.voice-join-btn {
  flex: 0 0 auto;
  white-space: nowrap;
}

.voice-join-btn.active {
  border-color: rgba(89, 212, 155, 0.45);
  color: #8ee6bd;
}
</style>
