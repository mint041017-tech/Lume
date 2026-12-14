<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import {
  api,
  copyText,
  formatDate,
  formatDateTime,
  initialOf,
  normalizeError,
  roleLabel,
  visibilityLabel,
  type GroupDetail,
  type Invite,
  type Member,
  type User,
} from "../lib/api";

const props = defineProps<{
  detail: GroupDetail | null;
  user: User;
  loading: boolean;
  voiceChannelId: string | null;
}>();

const emit = defineEmits<{
  refresh: [];
  left: [];
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
  openCreate: [];
  openJoin: [];
  joinVoice: [groupId: string, channelId: string, channelName: string];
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

let confirmTimer: ReturnType<typeof setTimeout> | null = null;
let copiedTimer: ReturnType<typeof setTimeout> | null = null;

function resetLocal() {
  actionError.value = null;
  invite.value = null;
  inviteCopied.value = false;
  showChannelForm.value = false;
  newChannelName.value = "";
  confirmRemoveId.value = null;
  confirmTransferId.value = null;
  confirmLeave.value = false;
}

watch(
  () => props.detail?.group.id,
  () => resetLocal(),
);

onBeforeUnmount(() => {
  if (confirmTimer) clearTimeout(confirmTimer);
  if (copiedTimer) clearTimeout(copiedTimer);
});

const group = computed(() => props.detail?.group ?? null);
const role = computed(() => group.value?.role ?? "member");
const isOwner = computed(() => role.value === "owner");
const isManager = computed(() => role.value === "owner" || role.value === "admin");

const ownerMembers = computed(() => props.detail?.members.filter((m) => m.role === "owner") ?? []);
const adminMembers = computed(() => props.detail?.members.filter((m) => m.role === "admin") ?? []);
const plainMembers = computed(() => props.detail?.members.filter((m) => m.role === "member") ?? []);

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

function armConfirm(kind: "remove" | "transfer" | "leave", id = "") {
  if (confirmTimer) clearTimeout(confirmTimer);
  confirmRemoveId.value = kind === "remove" ? id : null;
  confirmTransferId.value = kind === "transfer" ? id : null;
  confirmLeave.value = kind === "leave";
  confirmTimer = setTimeout(() => {
    confirmRemoveId.value = null;
    confirmTransferId.value = null;
    confirmLeave.value = false;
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

async function generateInvite() {
  if (!group.value || inviteBusy.value) return;
  inviteBusy.value = true;
  actionError.value = null;
  try {
    invite.value = await api.createInvite(group.value.id);
    inviteCopied.value = false;
  } catch (error) {
    fail(error, "生成邀请链接失败");
  } finally {
    inviteBusy.value = false;
  }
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

async function createChannel() {
  if (!group.value || channelBusy.value) return;
  const name = newChannelName.value.trim();
  if (!name) {
    actionError.value = "请输入频道名称";
    return;
  }
  channelBusy.value = true;
  actionError.value = null;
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
  actionError.value = null;
  try {
    await api.removeMember(group.value.id, member.id);
    if (confirmLeave) confirmLeave.value = false;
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
  actionError.value = null;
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
  actionError.value = null;
  try {
    await api.transferOwnership(group.value.id, member.id);
    emit("toast", `已将群主转让给 ${member.displayName}，你成为管理员`, "ok");
    emit("refresh");
  } catch (error) {
    fail(error, "转让群主失败");
  } finally {
    busy.value = false;
  }
}

async function leaveGroup() {
  if (!group.value || busy.value) return;
  if (!confirmLeave.value) {
    armConfirm("leave");
    return;
  }
  clearConfirm();
  busy.value = true;
  actionError.value = null;
  try {
    await api.leaveGroup(group.value.id);
    emit("toast", `已退出「${group.value.name}」`, "ok");
    emit("left");
  } catch (error) {
    fail(error, "退出群组失败");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="group-stage">
    <div v-if="loading && !detail" class="stage-placeholder">
      <span class="spinner" aria-hidden="true"></span>
      <p>正在加载群组…</p>
    </div>

    <div v-else-if="!detail || !group" class="stage-placeholder">
      <span class="empty-glyph big" aria-hidden="true">◎</span>
      <h2>还没有选中群组</h2>
      <p>从左侧选择一个群组，或新建 / 加入一个群组开始。</p>
      <div class="placeholder-actions">
        <button class="btn primary" type="button" @click="emit('openCreate')">新建群组</button>
        <button class="btn ghost" type="button" @click="emit('openJoin')">加入群组</button>
      </div>
    </div>

    <div v-else class="group-view">
      <header class="group-header">
        <span class="avatar group-avatar large" aria-hidden="true">{{ initialOf(group.name) }}</span>
        <div class="group-heading">
          <div class="group-title-row">
            <h1>{{ group.name }}</h1>
            <span class="pill" :class="group.visibility">{{ visibilityLabel(group.visibility) }}</span>
            <span class="role-chip" :class="group.role">{{ roleLabel(group.role) }}</span>
          </div>
          <p class="group-desc">{{ group.description || "这个群组还没有填写简介" }}</p>
          <p class="group-meta">
            {{ group.memberCount }} 位成员 · {{ detail.channels.length }} 个频道 · 创建于
            {{ formatDate(group.createdAt) }}
          </p>
        </div>
        <div class="group-actions">
          <button
            class="btn small primary"
            type="button"
            :disabled="inviteBusy"
            @click="generateInvite"
          >
            {{ inviteBusy ? "生成中…" : "邀请链接" }}
          </button>
          <button
            v-if="isManager"
            class="btn small ghost"
            type="button"
            @click="showChannelForm = !showChannelForm"
          >
            新建频道
          </button>
          <button
            class="btn small ghost"
            :class="{ danger: confirmLeave }"
            type="button"
            :disabled="isOwner || busy"
            :title="isOwner ? '群主需先转让群主才能退出' : undefined"
            @click="leaveGroup"
          >
            {{ isOwner ? "群主不能直接退出" : confirmLeave ? "确认退出？" : "退出群组" }}
          </button>
        </div>
      </header>

      <div v-if="invite" class="invite-box">
        <div class="invite-main">
          <span class="tag ok">一次性入群链接</span>
          <div class="invite-link-row">
            <code>{{ invite.url }}</code>
            <button class="btn small primary" type="button" @click="copyInvite">
              {{ inviteCopied ? "已复制" : "复制链接" }}
            </button>
          </div>
          <p class="hint">
            首次使用即自动入群并失效；所有群组成员都可以生成。在「加入群组」中粘贴即可。
          </p>
        </div>
        <button class="icon-btn" type="button" aria-label="关闭邀请链接" @click="invite = null">
          ✕
        </button>
      </div>

      <p v-if="actionError" class="form-error" role="alert">{{ actionError }}</p>

      <form v-if="showChannelForm && isManager" class="channel-form" @submit.prevent="createChannel">
        <label class="field grow">
          <span>新频道名称</span>
          <input
            v-model="newChannelName"
            type="text"
            maxlength="32"
            placeholder="例如：开黑 / 观赛 / 日常"
            :disabled="channelBusy"
            autofocus
          />
        </label>
        <button class="btn primary" type="submit" :disabled="channelBusy">
          {{ channelBusy ? "创建中…" : "创建频道" }}
        </button>
      </form>

      <div class="group-columns">
        <div class="group-column">
          <section class="panel-block">
            <div class="block-head">
              <h2>频道</h2>
              <span class="tag">{{ detail.channels.length }}</span>
            </div>
            <ul class="channel-list">
              <li v-for="channel in detail.channels" :key="channel.id" class="channel-item">
                <span class="channel-hash" aria-hidden="true">#</span>
                <div class="channel-main">
                  <strong>{{ channel.name }}</strong>
                  <span>文字常驻 · 语音按需开启</span>
                </div>
                <span class="channel-date">{{ formatDate(channel.createdAt) }}</span>
                <button
                  class="btn small ghost voice-join-btn"
                  :class="{ active: props.voiceChannelId === channel.id }"
                  type="button"
                  :disabled="props.voiceChannelId === channel.id"
                  @click="emit('joinVoice', group.id, channel.id, channel.name)"
                >
                  {{ props.voiceChannelId === channel.id ? "语音中" : "加入语音" }}
                </button>
              </li>
            </ul>
            <p v-if="!isManager" class="hint">
              只有群主与管理员可以创建频道。所有频道同时具备文字与语音能力。
            </p>
          </section>

          <section class="panel-block">
            <div class="block-head">
              <h2>群组动态</h2>
              <span class="tag">{{ eventViews.length }}</span>
            </div>
            <ol v-if="eventViews.length" class="event-list">
              <li v-for="event in eventViews" :key="event.id">
                <span class="event-dot" aria-hidden="true"></span>
                <p>{{ event.text }}</p>
                <time>{{ formatDateTime(event.time) }}</time>
              </li>
            </ol>
            <p v-else class="empty-inline">
              还没有动态。成员通过邀请链接或公开搜索加入时会在这里显示系统消息。
            </p>
          </section>
        </div>

        <section class="panel-block members-block">
          <div class="block-head">
            <h2>成员</h2>
            <span class="tag">{{ detail.members.length }}</span>
          </div>

          <div v-for="section in [
            { key: 'owner', title: '群主', list: ownerMembers },
            { key: 'admin', title: '管理员', list: adminMembers },
            { key: 'member', title: '普通成员', list: plainMembers },
          ]" :key="section.key" class="member-section">
            <h3>
              {{ section.title }}
              <span>{{ section.list.length }}</span>
            </h3>
            <p v-if="section.list.length === 0" class="member-empty">暂无{{ section.title }}</p>
            <ul v-else class="member-list">
              <li v-for="member in section.list" :key="member.id" class="member-item">
                <span class="avatar member-avatar" :class="member.role" aria-hidden="true">
                  {{ initialOf(member.displayName) }}
                </span>
                <div class="member-main">
                  <strong>
                    {{ member.displayName }}
                    <em v-if="member.id === user.id">我</em>
                  </strong>
                  <span>@{{ member.username }}</span>
                </div>
                <div v-if="canManageMember(member) || canChangeRole(member)" class="member-actions">
                  <button
                    v-if="canChangeRole(member)"
                    class="mini-btn"
                    type="button"
                    :disabled="busy"
                    @click="toggleRole(member)"
                  >
                    {{ member.role === "admin" ? "设为成员" : "设为管理员" }}
                  </button>
                  <button
                    v-if="canManageMember(member)"
                    class="mini-btn danger"
                    type="button"
                    :disabled="busy"
                    @click="removeMember(member)"
                  >
                    {{ confirmRemoveId === member.id ? "确认移除？" : "移除" }}
                  </button>
                  <button
                    v-if="canTransfer(member)"
                    class="mini-btn"
                    type="button"
                    :disabled="busy"
                    @click="transferOwnership(member)"
                  >
                    {{ confirmTransferId === member.id ? "确认转让？" : "转让群主" }}
                  </button>
                </div>
              </li>
            </ul>
          </div>

          <p class="hint members-hint">
            被移除的成员会进入黑名单：期间看不到该群组，也不能通过链接或公开搜索重新加入。
          </p>
        </section>
      </div>
    </div>
  </section>
</template>
