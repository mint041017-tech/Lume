<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  api,
  copyText,
  formatDate,
  formatDateTime,
  initialOf,
  normalizeError,
  presenceDot,
  presenceLabel,
  roleLabel,
  visibilityLabel,
  type GroupDetail,
  type Invite,
  type Member,
  type User,
} from "../lib/api";
import type { VoiceConnection, VoiceParticipantView } from "../lib/voice";
import ChatPanel from "./ChatPanel.vue";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

const props = defineProps<{
  detail: GroupDetail | null;
  user: User;
  loading: boolean;
  selectedChannelId: string | null;
  voiceChannelId: string | null;
  voiceChannelName: string | null;
  voiceJoiningChannelId: string | null;
  voiceStatus: VoiceConnection;
  voiceMuted: boolean;
  voiceParticipants: VoiceParticipantView[];
  voiceNotice: string | null;
  voiceError: string | null;
}>();

const emit = defineEmits<{
  refresh: [];
  left: [];
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
  openCreate: [];
  openJoin: [];
  back: [];
  joinVoice: [groupId: string, channelId: string, channelName: string];
  leaveVoice: [];
  toggleMute: [];
  openDm: [userId: string];
}>();

const busy = ref(false);
const actionError = ref<string | null>(null);

const invite = ref<Invite | null>(null);
const inviteBusy = ref(false);
const inviteCopied = ref(false);

const showChannelForm = ref(false);
const newChannelName = ref("");
const channelBusy = ref(false);

const confirmRemoveId = ref<string | null>(null);
const confirmTransferId = ref<string | null>(null);
const confirmLeave = ref(false);
const showRetention = ref(false);
const retentionDays = ref<number | null>(null);
const retentionBusy = ref(false);

const memberMenuId = ref<string | null>(null);
const mobileMembersOpen = ref(false);
const now = ref(Date.now());
const MUTE_OPTIONS = [
  { duration: 3600, label: "1 小时" },
  { duration: 86400, label: "24 小时" },
  { duration: 604800, label: "7 天" },
] as const;

let confirmTimer: ReturnType<typeof setTimeout> | null = null;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;

function resetLocal() {
  actionError.value = null;
  invite.value = null;
  inviteBusy.value = false;
  inviteCopied.value = false;
  showChannelForm.value = false;
  newChannelName.value = "";
  confirmRemoveId.value = null;
  confirmTransferId.value = null;
  confirmLeave.value = false;
  showRetention.value = false;
  retentionBusy.value = false;
  memberMenuId.value = null;
  mobileMembersOpen.value = false;
}

watch(
  () => props.detail?.group.id,
  () => resetLocal(),
);

watch(
  () => props.selectedChannelId,
  () => {
    memberMenuId.value = null;
    mobileMembersOpen.value = false;
  },
);

onBeforeUnmount(() => {
  if (confirmTimer) clearTimeout(confirmTimer);
  if (copiedTimer) clearTimeout(copiedTimer);
  if (clockTimer) clearInterval(clockTimer);
});

onMounted(() => {
  clockTimer = setInterval(() => {
    now.value = Date.now();
  }, 15000);
});

const group = computed(() => props.detail?.group ?? null);
const role = computed(() => group.value?.role ?? "member");
const isOwner = computed(() => role.value === "owner");
const isManager = computed(() => role.value === "owner" || role.value === "admin");
const retentionLabel = computed(() =>
  group.value?.retentionDays ? `${group.value.retentionDays} 天` : "永久",
);

const channels = computed(() => props.detail?.channels ?? []);
const selectedChannel = computed(
  () => channels.value.find((channel) => channel.id === props.selectedChannelId) ?? channels.value[0] ?? null,
);
const isVoiceActive = computed(
  () => !!selectedChannel.value && props.voiceChannelId === selectedChannel.value.id,
);
const isVoiceJoining = computed(
  () => !!selectedChannel.value && props.voiceJoiningChannelId === selectedChannel.value.id,
);

const voiceStageTitle = computed(() => {
  switch (props.voiceStatus) {
    case "connected":
      return "语音已连接";
    case "reconnecting":
      return "正在重新连接…";
    case "failed":
      return "语音连接失败";
    default:
      return "正在连接语音…";
  }
});

const ownerMembers = computed(() => props.detail?.members.filter((m) => m.role === "owner") ?? []);
const adminMembers = computed(() => props.detail?.members.filter((m) => m.role === "admin") ?? []);
const plainMembers = computed(() => props.detail?.members.filter((m) => m.role === "member") ?? []);
const memberSections = computed(() => [
  { key: "owner", title: "群主", list: ownerMembers.value },
  { key: "admin", title: "管理员", list: adminMembers.value },
  { key: "member", title: "成员", list: plainMembers.value },
]);
const selfMuted = computed(() => {
  const self = props.detail?.members.find((member) => member.id === props.user.id);
  return typeof self?.mutedUntil === "number" && self.mutedUntil > now.value;
});

interface EventView {
  id: string;
  text: string;
  time: number;
}

const eventViews = computed<EventView[]>(() => {
  const events = props.detail?.events ?? [];
  return events.map((event) => {
    let text = event.content;
    try {
      const payload = JSON.parse(event.content) as { type?: string; actorName?: string };
      if (payload.type === "invite_joined") {
        text = `${payload.actorName ?? "新成员"} 通过一次性邀请链接加入了群组`;
      } else if (payload.type === "public_joined") {
        text = `${payload.actorName ?? "新成员"} 通过公开搜索加入了群组`;
      }
    } catch {
      // 保留原始内容
    }
    return { id: event.id, text, time: event.createdAt };
  });
});

function clearConfirm() {
  if (confirmTimer) {
    clearTimeout(confirmTimer);
    confirmTimer = null;
  }
  confirmRemoveId.value = null;
  confirmTransferId.value = null;
  confirmLeave.value = false;
}

function armConfirm(kind: "remove" | "transfer", id: string) {
  if (confirmTimer) clearTimeout(confirmTimer);
  confirmRemoveId.value = kind === "remove" ? id : null;
  confirmTransferId.value = kind === "transfer" ? id : null;
  confirmTimer = setTimeout(() => {
    confirmRemoveId.value = null;
    confirmTransferId.value = null;
  }, 3500);
}

function fail(error: unknown, fallback: string) {
  const normalized = normalizeError(error);
  if (normalized.code === "unauthorized") {
    emit("unauthorized");
    return;
  }
  actionError.value = normalized.message || fallback;
  emit("toast", normalized.message || fallback, "bad");
}

function canManageMember(member: Member): boolean {
  if (!isManager.value) return false;
  if (member.id === props.user.id) return false;
  if (member.role === "owner") return false;
  if (isOwner.value) return true;
  return member.role === "member";
}

function canChangeRole(member: Member): boolean {
  return isOwner.value && member.id !== props.user.id && member.role !== "owner";
}

function canTransfer(member: Member): boolean {
  return isOwner.value && member.id !== props.user.id && member.role !== "owner";
}

function canOpenMenu(member: Member): boolean {
  return (
    member.id !== props.user.id ||
    canManageMember(member) ||
    canChangeRole(member) ||
    canTransfer(member)
  );
}

function isMuted(member: Member): boolean {
  return typeof member.mutedUntil === "number" && member.mutedUntil > now.value;
}

function muteRemaining(until: number | null | undefined): string {
  if (typeof until !== "number") return "";
  const ms = until - now.value;
  if (ms <= 0) return "";
  const totalMinutes = Math.max(1, Math.round(ms / 60000));
  if (totalMinutes < 60) return `${totalMinutes} 分钟`;
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 24) {
    return minutes > 0 ? `${totalHours} 小时 ${minutes} 分钟` : `${totalHours} 小时`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours > 0 ? `${days} 天 ${hours} 小时` : `${days} 天`;
}

function toggleMemberMenu(member: Member) {
  if (!canOpenMenu(member)) return;
  if (memberMenuId.value === member.id) {
    memberMenuId.value = null;
    return;
  }
  clearConfirm();
  memberMenuId.value = member.id;
}

function clearActionError() {
  actionError.value = null;
}

function openInvite() {
  if (!group.value) return;
  clearActionError();
  if (invite.value) return;
  void generateInvite();
}

async function generateInvite() {
  if (!group.value || inviteBusy.value) return;
  inviteBusy.value = true;
  clearActionError();
  inviteCopied.value = false;
  try {
    invite.value = await api.createInvite(group.value.id);
  } catch (error) {
    fail(error, "生成邀请链接失败");
  } finally {
    inviteBusy.value = false;
  }
}

function closeInvite() {
  if (inviteBusy.value) return;
  invite.value = null;
  clearActionError();
}

async function copyInvite() {
  if (!invite.value) return;
  const ok = await copyText(invite.value.url);
  if (!ok) {
    emit("toast", "复制失败，请手动选择链接复制", "bad");
    return;
  }
  inviteCopied.value = true;
  emit("toast", "入群链接已复制", "ok");
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = setTimeout(() => {
    inviteCopied.value = false;
  }, 2000);
}

function openCreateChannel() {
  if (!group.value || !isManager.value) return;
  clearActionError();
  newChannelName.value = "";
  showChannelForm.value = true;
}

function closeChannelForm() {
  if (channelBusy.value) return;
  showChannelForm.value = false;
  clearActionError();
}

async function createChannel() {
  if (!group.value || channelBusy.value) return;
  const name = newChannelName.value.trim();
  if (!name) {
    actionError.value = "请输入频道名称";
    return;
  }
  channelBusy.value = true;
  clearActionError();
  try {
    await api.createChannel(group.value.id, name);
    newChannelName.value = "";
    showChannelForm.value = false;
    emit("toast", `频道「${name}」已创建`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "创建频道失败");
  } finally {
    channelBusy.value = false;
  }
}

async function removeMember(member: Member) {
  if (!group.value || busy.value) return;
  if (confirmRemoveId.value !== member.id) {
    armConfirm("remove", member.id);
    return;
  }
  clearConfirm();
  busy.value = true;
  clearActionError();
  try {
    await api.removeMember(group.value.id, member.id);
    memberMenuId.value = null;
    emit("toast", `已将 ${member.displayName} 移出群组并加入黑名单`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "移除成员失败");
  } finally {
    busy.value = false;
  }
}

async function toggleRole(member: Member) {
  if (!group.value || busy.value) return;
  const nextRole = member.role === "admin" ? "member" : "admin";
  busy.value = true;
  clearActionError();
  try {
    await api.setMemberRole(group.value.id, member.id, nextRole);
    emit(
      "toast",
      nextRole === "admin"
        ? `${member.displayName} 已设为管理员`
        : `${member.displayName} 已设为普通成员`,
      "ok",
    );
    emit("refresh");
  } catch (error) {
    fail(error, "调整角色失败");
  } finally {
    busy.value = false;
  }
}

async function transferOwnership(member: Member) {
  if (!group.value || busy.value) return;
  if (confirmTransferId.value !== member.id) {
    armConfirm("transfer", member.id);
    return;
  }
  clearConfirm();
  busy.value = true;
  clearActionError();
  try {
    await api.transferOwnership(group.value.id, member.id);
    memberMenuId.value = null;
    emit("toast", `已将群主转让给 ${member.displayName}，你成为管理员`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "转让群主失败");
  } finally {
    busy.value = false;
  }
}

async function muteMember(member: Member, durationSeconds: number) {
  if (!group.value || busy.value) return;
  const option = MUTE_OPTIONS.find((item) => item.duration === durationSeconds);
  busy.value = true;
  clearActionError();
  try {
    await api.muteMember(group.value.id, member.id, durationSeconds);
    memberMenuId.value = null;
    emit("toast", `已将 ${member.displayName} 禁言 ${option?.label ?? ""}`.trim(), "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "禁言成员失败");
  } finally {
    busy.value = false;
  }
}

async function unmuteMember(member: Member) {
  if (!group.value || busy.value) return;
  busy.value = true;
  clearActionError();
  try {
    await api.unmuteMember(group.value.id, member.id);
    memberMenuId.value = null;
    emit("toast", `已解除 ${member.displayName} 的禁言`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "解除禁言失败");
  } finally {
    busy.value = false;
  }
}

function requestLeave() {
  if (!group.value || isOwner.value) return;
  clearActionError();
  clearConfirm();
  confirmLeave.value = true;
}

function forwardToast(message: string, tone?: "ok" | "bad") {
  emit("toast", message, tone);
}

function openRetention() {
  if (!group.value || !isManager.value) return;
  clearActionError();
  retentionDays.value = group.value.retentionDays ?? null;
  showRetention.value = true;
}

function closeRetention() {
  if (retentionBusy.value) return;
  showRetention.value = false;
  clearActionError();
}

async function saveRetention() {
  if (!group.value || retentionBusy.value) return;
  retentionBusy.value = true;
  clearActionError();
  try {
    await api.setRetention(group.value.id, retentionDays.value);
    showRetention.value = false;
    emit("toast", `消息保留期限已设为 ${retentionDays.value ? `${retentionDays.value} 天` : "永久"}`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "保存保留期限失败");
  } finally {
    retentionBusy.value = false;
  }
}

async function leaveGroup() {
  if (!group.value || busy.value || isOwner.value) return;
  busy.value = true;
  clearActionError();
  try {
    await api.leaveGroup(group.value.id);
    confirmLeave.value = false;
    emit("toast", `已退出「${group.value.name}」`, "ok");
    emit("left");
  } catch (error) {
    fail(error, "退出群组失败");
  } finally {
    busy.value = false;
  }
}

defineExpose({ openInvite, openCreateChannel, requestLeave });
</script>

<template>
  <section class="dc-main">
    <div v-if="loading && !detail" class="dc-stage">
      <span class="spinner" aria-hidden="true"></span>
      <p>正在加载群组…</p>
    </div>

    <div v-else-if="!detail || !group" class="dc-stage">
      <div class="dc-stage-mark" aria-hidden="true">
        <Icon name="hash" :size="34" />
      </div>
      <h2>还没有选中群组</h2>
      <p>从左侧选择一个群组，或新建 / 加入一个群组开始。</p>
      <div class="dc-stage-actions">
        <button class="btn primary" type="button" @click="emit('openCreate')">新建群组</button>
        <button class="btn ghost" type="button" @click="emit('openJoin')">加入群组</button>
      </div>
    </div>

    <template v-else>
      <header class="dc-chat-head">
        <button
          class="dc-icon-btn dc-mobile-back"
          type="button"
          aria-label="返回频道列表"
          title="返回频道列表"
          @click="emit('back')"
        >
          <Icon name="arrow-left" :size="20" />
        </button>
        <Icon name="hash" :size="22" class="dc-head-hash" />
        <div class="dc-head-text">
          <h1>{{ selectedChannel?.name ?? group.name }}</h1>
          <span>
            {{ visibilityLabel(group.visibility) }}群组 · {{ group.memberCount }} 位成员
            · 消息保留 {{ retentionLabel }}
            <em class="dc-head-role" :class="group.role">{{ roleLabel(group.role) }}</em>
          </span>
        </div>
        <div class="dc-head-actions">
          <button
            v-if="isManager"
            class="dc-head-btn"
            type="button"
            title="消息保留期限"
            @click="openRetention"
          >
            <Icon name="settings" :size="16" />
            <span>保留</span>
          </button>
          <button class="dc-head-btn" type="button" title="邀请好友" @click="openInvite">
            <Icon name="user-plus" :size="16" />
            <span>邀请</span>
          </button>
          <button
            class="dc-head-btn dc-members-toggle"
            type="button"
            aria-label="群组成员"
            title="群组成员"
            :aria-expanded="mobileMembersOpen"
            @click="mobileMembersOpen = !mobileMembersOpen"
          >
            <Icon name="users" :size="16" />
            <span>成员 {{ detail.members.length }}</span>
          </button>
        </div>
      </header>

      <p
        v-if="actionError && !showChannelForm && !invite && !inviteBusy && !confirmLeave && !showRetention"
        class="form-error dc-banner"
        role="alert"
      >
        {{ actionError }}
      </p>

      <div class="dc-body">
        <div class="dc-chat-col">
          <ChatPanel
            v-if="selectedChannel"
            :channel-id="selectedChannel.id"
            :channel-name="selectedChannel.name"
            :group="group"
            :user="user"
            :members="detail.members"
            @toast="forwardToast"
            @unauthorized="emit('unauthorized')"
          >
            <template #top>
            <section class="dc-welcome">
              <div class="dc-welcome-mark" aria-hidden="true">
                <Icon name="hash" :size="32" />
              </div>
              <div>
                <h2>欢迎来到 #{{ selectedChannel?.name ?? "频道" }}</h2>
                <p>{{ group.description || "这是频道的开始。叫上群友，随时开黑或语音聊天。" }}</p>
                <p class="dc-welcome-meta">
                  {{ group.memberCount }} 位成员 · {{ detail.channels.length }} 个频道 · 创建于
                  {{ formatDate(group.createdAt) }} · {{ visibilityLabel(group.visibility) }}群组
                </p>
              </div>
            </section>

            <section v-if="isVoiceActive && selectedChannel" class="dc-voice-stage">
              <div class="dc-stage-head">
                <div class="dc-stage-title">
                  <span class="dc-live-dot" :class="voiceStatus" aria-hidden="true"></span>
                  <div>
                    <strong>{{ voiceStageTitle }}</strong>
                    <span># {{ voiceChannelName ?? selectedChannel.name }}</span>
                  </div>
                </div>
                <div class="dc-stage-actions">
                  <button
                    class="dc-stage-btn"
                    :class="{ off: voiceMuted }"
                    type="button"
                    @click="emit('toggleMute')"
                  >
                    <Icon :name="voiceMuted ? 'mic-off' : 'mic'" :size="16" />
                    <span>{{ voiceMuted ? "取消静音" : "静音" }}</span>
                  </button>
                  <button
                    class="dc-stage-btn danger"
                    type="button"
                    @click="emit('leaveVoice')"
                  >
                    <Icon name="phone-off" :size="16" />
                    <span>离开语音</span>
                  </button>
                </div>
              </div>

              <p v-if="voiceError" class="dc-voice-msg err" role="alert">{{ voiceError }}</p>
              <p v-else-if="voiceNotice" class="dc-voice-msg">{{ voiceNotice }}</p>

              <ul v-if="voiceParticipants.length" class="dc-stage-grid">
                <li
                  v-for="participant in voiceParticipants"
                  :key="participant.uid"
                  class="dc-stage-tile"
                  :class="{ speaking: participant.speaking }"
                >
                  <span class="dc-stage-avatar" :class="{ speaking: participant.speaking }">
                    {{ initialOf(participant.label) }}
                    <span
                      v-if="participant.isSelf && voiceMuted"
                      class="dc-stage-mute"
                      aria-label="已静音"
                    >
                      <Icon name="mic-off" :size="12" />
                    </span>
                  </span>
                  <div class="dc-stage-meta">
                    <strong>{{ participant.label }}</strong>
                    <span v-if="participant.isSelf">我</span>
                    <span v-else-if="participant.speaking" class="talking">正在说话</span>
                  </div>
                  <span v-if="participant.speaking" class="dc-vol" aria-hidden="true">
                    <i :style="{ width: `${Math.min(100, Math.max(0, participant.volume))}%` }"></i>
                  </span>
                </li>
              </ul>
              <p
                v-else-if="voiceStatus === 'connecting'"
                class="dc-stage-hint"
              >
                正在连接语音频道…
              </p>
              <p v-else class="dc-stage-hint">频道里暂时只有你，等待群友加入。</p>
            </section>

            <section v-else-if="selectedChannel" class="dc-voice-cta">
              <div class="dc-cta-icon" aria-hidden="true">
                <Icon name="phone" :size="22" />
              </div>
              <div class="dc-cta-text">
                <strong>在 #{{ selectedChannel.name }} 中语音</strong>
                <p>加入后即可与群组成员开黑、聊天。麦克风只在你加入语音后启用。</p>
              </div>
              <button
                class="dc-btn-primary"
                type="button"
                :disabled="voiceJoiningChannelId !== null || selfMuted"
                :title="selfMuted ? '你已被禁言，暂时无法加入语音' : undefined"
                @click="emit('joinVoice', group.id, selectedChannel.id, selectedChannel.name)"
              >
                <span v-if="isVoiceJoining" class="spinner sm" aria-hidden="true"></span>
                {{ isVoiceJoining ? "正在连接…" : selfMuted ? "禁言中" : "加入语音" }}
              </button>
            </section>

            <details v-if="eventViews.length" class="dc-events-fold">
              <summary>群组动态 <span>{{ eventViews.length }}</span></summary>
              <section class="dc-events">
                <ol>
                  <li v-for="event in eventViews" :key="event.id">
                    <span class="dc-event-dot" aria-hidden="true"></span>
                    <p>{{ event.text }}</p>
                    <time>{{ formatDateTime(event.time) }}</time>
                  </li>
                </ol>
              </section>
            </details>
            </template>
          </ChatPanel>
          <div v-else class="dc-stage">
            <p>该群组还没有频道，请先创建一个频道。</p>
          </div>
        </div>

        <div
          v-if="mobileMembersOpen"
          class="dc-members-scrim"
          aria-hidden="true"
          @click="mobileMembersOpen = false"
        ></div>
        <aside class="dc-members" :class="{ open: mobileMembersOpen }" aria-label="群组成员">
          <div class="dc-members-head">
            <strong>成员</strong>
            <span>{{ detail.members.length }}</span>
            <button
              class="dc-icon-btn dc-members-close"
              type="button"
              aria-label="关闭成员列表"
              @click="mobileMembersOpen = false"
            >
              <Icon name="x" :size="16" />
            </button>
          </div>
          <div class="dc-members-scroll" @click="memberMenuId = null">
            <section v-for="section in memberSections" :key="section.key" class="dc-role-group">
              <h4>
                {{ section.title }}
                <span>{{ section.list.length }}</span>
              </h4>
              <p v-if="section.list.length === 0" class="dc-empty-line">暂无{{ section.title }}</p>
              <ul v-else>
                <li
                  v-for="member in section.list"
                  :key="member.id"
                  class="dc-member"
                  :class="{ self: member.id === user.id }"
                >
                  <button
                    class="dc-member-row"
                    type="button"
                    :disabled="!canOpenMenu(member)"
                    :title="canOpenMenu(member) ? '成员操作' : undefined"
                    @click.stop="toggleMemberMenu(member)"
                  >
                    <span class="dc-avatar md" :class="member.role" aria-hidden="true">
                      {{ initialOf(member.displayName) }}
                    </span>
                    <span class="dc-member-main">
                      <strong>
                        {{ member.displayName }}
                        <em v-if="member.id === user.id">我</em>
                      </strong>
                      <span class="dc-member-status">
                        <i class="dc-presence-dot" :class="presenceDot(member.status)"></i>
                        {{ presenceLabel(member.status) }} · @{{ member.username }}
                        <em v-if="member.inVoice" class="dc-fs-voice-tag">语音中</em>
                      </span>
                      <em
                        v-if="isMuted(member)"
                        class="dc-mute-tag"
                        :title="`禁言中 · 剩余 ${muteRemaining(member.mutedUntil)}`"
                      >禁言中 · {{ muteRemaining(member.mutedUntil) }}</em>
                    </span>
                    <span v-if="canOpenMenu(member)" class="dc-member-more" aria-hidden="true">
                      <Icon name="more" :size="16" />
                    </span>
                  </button>

                  <div
                    v-if="memberMenuId === member.id"
                    class="dc-member-menu"
                    role="menu"
                    @click.stop
                  >
                    <button
                      v-if="member.id !== user.id"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      @click="emit('openDm', member.id); memberMenuId = null"
                    >
                      <span>发消息</span>
                    </button>
                    <button
                      v-if="canChangeRole(member)"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      :disabled="busy"
                      @click="toggleRole(member); memberMenuId = null"
                    >
                      <span>{{ member.role === "admin" ? "设为成员" : "设为管理员" }}</span>
                    </button>
                    <button
                      v-if="canTransfer(member)"
                      class="dc-menu-item"
                      type="button"
                      role="menuitem"
                      :disabled="busy"
                      @click="transferOwnership(member)"
                    >
                      <span>{{
                        confirmTransferId === member.id ? "再次点击确认转让" : "转让群主"
                      }}</span>
                    </button>
                    <template v-if="canManageMember(member)">
                      <div class="dc-menu-sep"></div>
                      <p v-if="isMuted(member)" class="dc-menu-label">
                        禁言中 · 剩余 {{ muteRemaining(member.mutedUntil) }}
                      </p>
                      <p v-else class="dc-menu-label">禁言</p>
                      <button
                        v-if="isMuted(member)"
                        class="dc-menu-item"
                        type="button"
                        role="menuitem"
                        :disabled="busy"
                        @click="unmuteMember(member)"
                      >
                        <span>解除禁言</span>
                      </button>
                      <template v-else>
                        <button
                          v-for="option in MUTE_OPTIONS"
                          :key="option.duration"
                          class="dc-menu-item"
                          type="button"
                          role="menuitem"
                          :disabled="busy"
                          @click="muteMember(member, option.duration)"
                        >
                          <span>禁言 {{ option.label }}</span>
                        </button>
                      </template>
                    </template>
                    <button
                      v-if="canManageMember(member)"
                      class="dc-menu-item danger"
                      type="button"
                      role="menuitem"
                      :disabled="busy"
                      @click="removeMember(member)"
                    >
                      <span>{{ confirmRemoveId === member.id ? "再次点击确认移出" : "移出群组" }}</span>
                    </button>
                  </div>
                </li>
              </ul>
            </section>
            <p class="dc-members-hint">
              被移出的成员会进入黑名单：期间看不到该群组，也不能通过链接或公开搜索重新加入。
            </p>
          </div>
        </aside>
      </div>
    </template>

    <Modal
      v-if="(invite || inviteBusy) && group"
      title="邀请好友"
      subtitle="生成一次性入群链接，首次使用即自动入群并失效。"
      @close="closeInvite"
    >
      <div v-if="inviteBusy && !invite" class="dc-modal-loading">
        <span class="spinner" aria-hidden="true"></span>
        <p>正在生成邀请链接…</p>
      </div>
      <div v-else-if="invite" class="dc-invite">
        <div class="dc-invite-link">
          <code>{{ invite.url }}</code>
        </div>
        <button class="btn primary dc-invite-copy" type="button" @click="copyInvite">
          <Icon :name="inviteCopied ? 'check' : 'copy'" :size="16" />
          <span>{{ inviteCopied ? "已复制" : "复制链接" }}</span>
        </button>
        <p class="hint">所有群组成员都可以生成邀请链接。朋友在「加入群组」中粘贴即可。</p>
      </div>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="inviteBusy" @click="closeInvite">
          关闭
        </button>
      </template>
    </Modal>

    <Modal
      v-if="showChannelForm && isManager"
      title="新建频道"
      subtitle="每个频道同时具备文字与语音能力。"
      @close="closeChannelForm"
    >
      <form id="dc-channel-form" class="dialog-form" @submit.prevent="createChannel">
        <label class="field">
          <span>频道名称</span>
          <input
            v-model="newChannelName"
            type="text"
            maxlength="32"
            placeholder="例如：开黑 / 观赛 / 日常"
            :disabled="channelBusy"
            autofocus
          />
        </label>
        <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      </form>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="channelBusy" @click="closeChannelForm">
          取消
        </button>
        <button class="btn primary" type="submit" form="dc-channel-form" :disabled="channelBusy">
          {{ channelBusy ? "创建中…" : "创建频道" }}
        </button>
      </template>
    </Modal>

    <Modal
      v-if="confirmLeave && group"
      title="退出群组"
      :subtitle="`确定要退出「${group.name}」吗？`"
      @close="confirmLeave = false"
    >
      <p class="dc-modal-text">
        退出后将不再看到该群组；如果你正在该群组语音中，也会同时断开连接。重新加入需要新的邀请链接或通过公开搜索。
      </p>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="busy" @click="confirmLeave = false">
          取消
        </button>
        <button class="btn danger" type="button" :disabled="busy || isOwner" @click="leaveGroup">
          {{ busy ? "退出中…" : "确认退出" }}
        </button>
      </template>
    </Modal>

    <Modal
      v-if="showRetention && group && isManager"
      title="消息保留期限"
      subtitle="到期后自动清理该群组的历史消息正文、搜索索引与附件，引用中会显示「消息已过期」。"
      @close="closeRetention"
    >
      <div class="retention-options">
        <button
          type="button"
          class="retention-option"
          :class="{ active: retentionDays === 30 }"
          :disabled="retentionBusy"
          @click="retentionDays = 30"
        >
          <strong>30 天</strong>
          <span>保留最近 30 天的消息与附件</span>
        </button>
        <button
          type="button"
          class="retention-option"
          :class="{ active: retentionDays === 90 }"
          :disabled="retentionBusy"
          @click="retentionDays = 90"
        >
          <strong>90 天</strong>
          <span>保留最近 90 天的消息与附件</span>
        </button>
        <button
          type="button"
          class="retention-option"
          :class="{ active: retentionDays === null }"
          :disabled="retentionBusy"
          @click="retentionDays = null"
        >
          <strong>永久</strong>
          <span>不自动清理历史消息</span>
        </button>
      </div>
      <p class="hint">
        保存后会立即清理已经超过新期限的历史消息，且无法恢复；其他成员下次打开频道时生效。
      </p>
      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="retentionBusy" @click="closeRetention">
          取消
        </button>
        <button class="btn primary" type="button" :disabled="retentionBusy" @click="saveRetention">
          {{ retentionBusy ? "保存中…" : "保存" }}
        </button>
      </template>
    </Modal>
  </section>
</template>
