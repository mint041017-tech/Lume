<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  api,
  formatDateTime,
  normalizeError,
  presenceDot,
  presenceLabel,
  type DmMessage,
  type DmThread,
  type PublicUser,
  type User,
} from "../lib/api";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";
import UserAvatar from "./UserAvatar.vue";

const REPORT_CATEGORIES = [
  { value: "spam", label: "垃圾广告" },
  { value: "abuse", label: "辱骂攻击" },
  { value: "harassment", label: "骚扰威胁" },
  { value: "other", label: "其他" },
];

const props = defineProps<{
  peerId: string;
  thread: DmThread | null;
  currentUser: User;
  windowMode?: boolean;
  pinned?: boolean;
}>();

const emit = defineEmits<{
  back: [];
  openProfile: [userId: string];
  threadsChanged: [];
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
  togglePin: [];
  closeWindow: [];
}>();

const messages = ref<DmMessage[]>([]);
const peer = ref<PublicUser | null>(null);
const isFriend = ref(false);
const stranger = ref(false);
const hasMore = ref(false);
const nextCursor = ref<string | null>(null);
const peerReadAt = ref<number | null>(null);
const loading = ref(false);
const loadingOlder = ref(false);
const sending = ref(false);
const errorText = ref<string | null>(null);
const draft = ref("");
const feedRef = ref<HTMLElement | null>(null);
const blockedByMe = ref(false);
const blockedMe = ref(false);
const myRestrictedUntil = ref(0);
const nowTick = ref(Date.now());
const menuOpen = ref(false);
const blockBusy = ref(false);
const reportOpen = ref(false);
const reportMessageId = ref<string | null>(null);
const reportCategory = ref("spam");
const reportNote = ref("");
const reportBusy = ref(false);
const reportError = ref<string | null>(null);
let pollTimer: ReturnType<typeof setInterval> | null = null;
let clockTimer: ReturnType<typeof setInterval> | null = null;
let active = true;

const displayName = () => {
  if (props.thread?.peer.id === props.peerId && props.thread.remark) return props.thread.remark;
  return peer.value?.displayName ?? props.thread?.peer.displayName ?? "私信";
};

const peerUser = computed(() => {
  const source = peer.value ?? props.thread?.peer ?? null;
  return {
    id: source?.id ?? props.peerId,
    displayName: source?.displayName ?? "私信",
    username: source?.username ?? "",
    avatarUpdatedAt: source?.avatarUpdatedAt,
  };
});

const blocked = computed(() => blockedByMe.value || blockedMe.value);
const restricted = computed(() => myRestrictedUntil.value > nowTick.value);
const composeBlocked = computed(() => blocked.value || restricted.value);
const composerPlaceholder = computed(() => {
  if (blockedByMe.value) return "已拉黑对方，解除拉黑后才能发送消息";
  if (blockedMe.value) return "对方已将你拉黑，无法发送消息";
  if (restricted.value) return "你的私聊功能已被管理员暂停";
  return `发消息给 @${peer.value?.username ?? props.thread?.peer.username ?? ""}`;
});

const lastOwnMessage = () => {
  for (let index = messages.value.length - 1; index >= 0; index -= 1) {
    const message = messages.value[index];
    if (message && message.senderId === props.currentUser.id) return message;
  }
  return null;
};

function isMine(message: DmMessage): boolean {
  return message.senderId === props.currentUser.id;
}

function mergeMessages(incoming: DmMessage[]) {
  if (incoming.length === 0) return;
  const seen = new Set(messages.value.map((message) => message.id));
  const fresh = incoming.filter((message) => !seen.has(message.id));
  if (fresh.length === 0) return;
  messages.value = [...messages.value, ...fresh].sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );
}

async function scrollToBottom(force = false) {
  await nextTick();
  const feed = feedRef.value;
  if (!feed) return;
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140;
  if (force || nearBottom) {
    feed.scrollTop = feed.scrollHeight;
  }
}

async function handleError(error: unknown) {
  const normalized = normalizeError(error);
  if (normalized.code === "unauthorized") {
    emit("unauthorized");
    return;
  }
  errorText.value = normalized.message;
  emit("toast", normalized.message, "bad");
}

async function markRead() {
  try {
    await api.markDmRead(props.peerId);
    emit("threadsChanged");
  } catch {
    // 已读游标失败不打断聊天
  }
}

async function loadInitial(peerId: string) {
  loading.value = true;
  errorText.value = null;
  messages.value = [];
  peer.value = props.thread?.peer ?? null;
  isFriend.value = Boolean(props.thread?.isFriend);
  stranger.value = Boolean(props.thread?.stranger);
  hasMore.value = false;
  nextCursor.value = null;
  peerReadAt.value = props.thread?.peerReadAt ?? null;
  blockedByMe.value = Boolean(props.thread?.blockedByMe);
  blockedMe.value = Boolean(props.thread?.blockedMe);
  myRestrictedUntil.value = 0;
  menuOpen.value = false;
  reportOpen.value = false;
  try {
    const page = await api.listDmMessages(peerId, { limit: 50 });
    if (peerId !== props.peerId) return;
    messages.value = page.messages;
    peer.value = page.peer;
    isFriend.value = page.isFriend;
    stranger.value = page.stranger;
    hasMore.value = page.hasMore;
    nextCursor.value = page.nextCursor ?? null;
    peerReadAt.value = page.peerReadAt ?? null;
    blockedByMe.value = Boolean(page.blockedByMe);
    blockedMe.value = Boolean(page.blockedMe);
    myRestrictedUntil.value = page.myRestrictedUntil ?? 0;
    await scrollToBottom(true);
    if (page.messages.length > 0) void markRead();
  } catch (error) {
    await handleError(error);
  } finally {
    loading.value = false;
  }
}

async function loadOlder() {
  if (!hasMore.value || !nextCursor.value || loadingOlder.value) return;
  const feed = feedRef.value;
  const previousHeight = feed?.scrollHeight ?? 0;
  const previousTop = feed?.scrollTop ?? 0;
  loadingOlder.value = true;
  try {
    const page = await api.listDmMessages(props.peerId, {
      before: nextCursor.value,
      limit: 50,
    });
    const seen = new Set(messages.value.map((message) => message.id));
    const older = page.messages.filter((message) => !seen.has(message.id));
    messages.value = [...older, ...messages.value];
    hasMore.value = page.hasMore;
    nextCursor.value = page.nextCursor ?? null;
    await nextTick();
    if (feed) {
      feed.scrollTop = previousTop + (feed.scrollHeight - previousHeight);
    }
  } catch (error) {
    await handleError(error);
  } finally {
    loadingOlder.value = false;
  }
}

async function pollNewMessages() {
  if (!active || loading.value || sending.value) return;
  const last = messages.value[messages.value.length - 1];
  if (!last) return;
  const peerId = props.peerId;
  try {
    const page = await api.listDmMessages(peerId, { after: last.id, limit: 100 });
    if (peerId !== props.peerId) return;
    if (page.peer) peer.value = page.peer;
    peerReadAt.value = page.peerReadAt ?? peerReadAt.value;
    blockedByMe.value = Boolean(page.blockedByMe);
    blockedMe.value = Boolean(page.blockedMe);
    myRestrictedUntil.value = page.myRestrictedUntil ?? 0;
    const before = messages.value.length;
    mergeMessages(page.messages);
    if (messages.value.length > before) {
      await scrollToBottom();
      if (page.messages.some((message) => !isMine(message))) void markRead();
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") emit("unauthorized");
  }
}

async function sendMessage() {
  const content = draft.value.trim();
  if (!content || sending.value || composeBlocked.value) return;
  sending.value = true;
  errorText.value = null;
  try {
    const message = await api.sendDm(props.peerId, content);
    mergeMessages([message]);
    draft.value = "";
    await scrollToBottom(true);
    emit("threadsChanged");
    void markRead();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "dm_blocked" || normalized.code === "dm_restricted") {
      const details = normalized as unknown as { blockedByMe?: boolean; blockedMe?: boolean; restrictedUntil?: number };
      if (details.blockedByMe) blockedByMe.value = true;
      if (details.blockedMe) blockedMe.value = true;
      if (details.restrictedUntil) myRestrictedUntil.value = details.restrictedUntil;
      emit("threadsChanged");
    }
    await handleError(error);
  } finally {
    sending.value = false;
  }
}

async function toggleBlock() {
  if (blockBusy.value) return;
  blockBusy.value = true;
  menuOpen.value = false;
  try {
    if (blockedByMe.value) {
      await api.unblockDmUser(props.peerId);
      blockedByMe.value = false;
      emit("toast", "已解除拉黑，可以恢复私聊", "ok");
    } else {
      await api.blockDmUser(props.peerId);
      blockedByMe.value = true;
      emit("toast", "已拉黑对方，对方不会收到通知", "ok");
    }
    emit("threadsChanged");
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    emit("toast", normalized.message, "bad");
  } finally {
    blockBusy.value = false;
  }
}

function openReport(messageId: string | null) {
  reportMessageId.value = messageId;
  reportCategory.value = "spam";
  reportNote.value = "";
  reportError.value = null;
  reportOpen.value = true;
  menuOpen.value = false;
}

function closeReport() {
  if (reportBusy.value) return;
  reportOpen.value = false;
  reportError.value = null;
}

async function submitReport() {
  if (reportBusy.value) return;
  const note = reportNote.value.trim();
  if (!note) {
    reportError.value = "请填写举报说明，方便管理员判断";
    return;
  }
  reportBusy.value = true;
  reportError.value = null;
  try {
    await api.reportDmUser(props.peerId, reportCategory.value, note, reportMessageId.value);
    reportOpen.value = false;
    emit("toast", "举报已提交，管理员会尽快处理", "ok");
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    reportError.value = normalized.message;
  } finally {
    reportBusy.value = false;
  }
}

function onComposerKeydown(event: KeyboardEvent) {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    void sendMessage();
  }
}

watch(
  () => props.peerId,
  (peerId) => {
    if (peerId) void loadInitial(peerId);
  },
  { immediate: true },
);

watch(
  () => props.thread,
  (thread) => {
    if (!thread || thread.peer.id !== props.peerId) return;
    peer.value = thread.peer;
    isFriend.value = thread.isFriend;
    stranger.value = thread.stranger;
    peerReadAt.value = thread.peerReadAt ?? peerReadAt.value;
    blockedByMe.value = Boolean(thread.blockedByMe);
    blockedMe.value = Boolean(thread.blockedMe);
  },
);

onMounted(() => {
  pollTimer = setInterval(() => void pollNewMessages(), 5000);
  clockTimer = setInterval(() => {
    nowTick.value = Date.now();
  }, 15000);
});

onBeforeUnmount(() => {
  active = false;
  if (pollTimer) clearInterval(pollTimer);
  if (clockTimer) clearInterval(clockTimer);
});
</script>

<template>
  <section class="dc-main dc-dm-main">
    <header class="dc-chat-head dc-dm-head">
      <button class="dc-icon-btn dc-mobile-back" type="button" aria-label="返回" @click="emit('back')">
        <Icon name="arrow-left" :size="20" />
      </button>
      <UserAvatar :user="peerUser" size="sm" />
      <div class="dc-head-text">
        <h1>{{ displayName() }}</h1>
        <span class="dc-dm-sub">
          <i
            class="dc-presence-dot"
            :class="presenceDot(peer?.status ?? thread?.peer.status)"
          ></i>
          {{ presenceLabel(peer?.status ?? thread?.peer.status) }} · @{{
            peer?.username ?? thread?.peer.username ?? ""
          }}
          <em v-if="isFriend" class="dc-dm-tag">好友</em>
          <em v-else class="dc-dm-tag warn">陌生人消息</em>
        </span>
      </div>
      <div class="dc-head-actions">
        <template v-if="windowMode">
          <button
            class="dc-icon-btn"
            :class="{ active: pinned }"
            type="button"
            :title="pinned ? '取消置顶窗口' : '置顶窗口'"
            :aria-label="pinned ? '取消置顶窗口' : '置顶窗口'"
            :aria-pressed="pinned ? 'true' : 'false'"
            @click="emit('togglePin')"
          >
            <Icon name="pin" :size="18" />
          </button>
          <button
            class="dc-icon-btn"
            type="button"
            title="关闭私聊窗口"
            aria-label="关闭私聊窗口"
            @click="emit('closeWindow')"
          >
            <Icon name="x" :size="18" />
          </button>
        </template>
        <button
          v-else
          class="dc-icon-btn"
          type="button"
          title="查看资料"
          aria-label="查看资料"
          @click="emit('openProfile', peerId)"
        >
          <Icon name="users" :size="18" />
        </button>
        <div class="dc-dm-menu-wrap">
          <button
            class="dc-icon-btn"
            type="button"
            title="私聊安全操作"
            aria-label="私聊安全操作"
            :aria-expanded="menuOpen ? 'true' : 'false'"
            @click="menuOpen = !menuOpen"
          >
            <Icon name="more" :size="18" />
          </button>
          <div v-if="menuOpen" class="dc-menu-scrim" @click="menuOpen = false"></div>
          <div v-if="menuOpen" class="dc-menu dc-dm-menu" role="menu">
            <button
              class="dc-menu-item"
              :class="{ danger: !blockedByMe }"
              type="button"
              role="menuitem"
              :disabled="blockBusy"
              @click="toggleBlock"
            >
              <Icon name="shield" :size="16" />
              <span>{{ blockedByMe ? "解除拉黑" : "拉黑对方" }}</span>
            </button>
            <div class="dc-menu-sep" role="separator"></div>
            <button
              class="dc-menu-item"
              type="button"
              role="menuitem"
              @click="openReport(null)"
            >
              <Icon name="flag" :size="16" />
              <span>举报</span>
            </button>
          </div>
        </div>
      </div>
    </header>

    <div ref="feedRef" class="dc-feed dc-dm-feed">
      <div v-if="loading" class="dc-empty">
        <span class="spinner" aria-hidden="true"></span>
        <p>正在加载私信…</p>
      </div>
      <template v-else>
        <div v-if="stranger" class="dc-dm-notice">
          <Icon name="message" :size="16" />
          <span>
            你们还不是好友。若对方允许陌生人私聊，消息会送达；否则发送时会提示无法送达。
          </span>
        </div>
        <div v-if="blockedByMe" class="dc-dm-notice danger" role="status">
          <Icon name="shield" :size="16" />
          <span>你已拉黑对方，解除拉黑后才能发送消息。</span>
        </div>
        <div v-else-if="blockedMe" class="dc-dm-notice danger" role="status">
          <Icon name="shield" :size="16" />
          <span>对方已将你拉黑，无法发送消息。</span>
        </div>
        <div v-if="restricted" class="dc-dm-notice danger" role="alert">
          <Icon name="shield" :size="16" />
          <span>
            你的私聊功能已被管理员暂停，暂时无法发送消息（至
            {{ formatDateTime(myRestrictedUntil) }}）。
          </span>
        </div>
        <div v-if="hasMore" class="dc-dm-more">
          <button class="dc-btn ghost sm" type="button" :disabled="loadingOlder" @click="loadOlder">
            <span v-if="loadingOlder" class="spinner sm" aria-hidden="true"></span>
            <span>加载更早的消息</span>
          </button>
        </div>
        <div v-if="messages.length === 0" class="dc-empty compact">
          <span class="dc-empty-mark" aria-hidden="true"><Icon name="message" :size="28" /></span>
          <h2>这是你和 {{ displayName() }} 的私聊</h2>
          <p>发送第一条消息，开始聊天。</p>
        </div>
        <article
          v-for="message in messages"
          :key="message.id"
          class="dc-dm-msg"
          :class="{ mine: isMine(message) }"
        >
          <UserAvatar
            :user="isMine(message) ? currentUser : peerUser"
            size="sm"
          />
          <div class="dc-dm-msg-body">
            <div class="dc-dm-msg-head">
              <strong>{{ isMine(message) ? currentUser.displayName : displayName() }}</strong>
              <time>{{ formatDateTime(message.createdAt) }}</time>
              <button
                v-if="!isMine(message)"
                class="dc-dm-msg-report"
                type="button"
                title="举报该消息"
                aria-label="举报该消息"
                @click="openReport(message.id)"
              >
                <Icon name="flag" :size="13" />
                <span>举报</span>
              </button>
            </div>
            <p>{{ message.content }}</p>
          </div>
        </article>
        <p
          v-if="lastOwnMessage() && isFriend"
          class="dc-dm-receipt"
          :class="{ read: peerReadAt !== null && peerReadAt >= (lastOwnMessage()?.createdAt ?? 0) }"
        >
          {{ peerReadAt !== null && peerReadAt >= (lastOwnMessage()?.createdAt ?? 0) ? "已读" : "已送达" }}
        </p>
      </template>
    </div>

    <div class="dc-composer dc-dm-composer">
      <p v-if="errorText" class="dc-dm-error" role="alert">{{ errorText }}</p>
      <div class="dc-composer-box">
        <textarea
          v-model="draft"
          rows="1"
          maxlength="4000"
          :placeholder="composerPlaceholder"
          aria-label="私信内容"
          :disabled="composeBlocked"
          @keydown="onComposerKeydown"
        ></textarea>
        <button
          class="dc-send-btn"
          type="button"
          :disabled="sending || !draft.trim() || composeBlocked"
          title="发送消息"
          aria-label="发送消息"
          @click="sendMessage"
        >
          <Icon name="send" :size="18" />
        </button>
      </div>
    </div>

    <Modal
      v-if="reportOpen"
      title="举报对方"
      subtitle="举报会提交给管理员人工处理，对方不会收到通知。"
      @close="closeReport"
    >
      <div class="dc-report-target">
        <UserAvatar :user="peerUser" size="md" />
        <div>
          <strong>{{ displayName() }}</strong>
          <span v-if="peerUser.username">@{{ peerUser.username }}</span>
        </div>
      </div>
      <p v-if="reportMessageId" class="dc-report-context">
        <Icon name="flag" :size="14" />
        <span>已附带被举报的消息作为处理上下文</span>
      </p>
      <div class="dc-report-cats" role="group" aria-label="举报分类">
        <button
          v-for="item in REPORT_CATEGORIES"
          :key="item.value"
          type="button"
          class="dc-chip"
          :class="{ active: reportCategory === item.value }"
          :disabled="reportBusy"
          @click="reportCategory = item.value"
        >
          {{ item.label }}
        </button>
      </div>
      <label class="field">
        <span>举报说明</span>
        <textarea
          v-model="reportNote"
          rows="3"
          maxlength="500"
          placeholder="请描述发生了什么，方便管理员判断…"
          :disabled="reportBusy"
        ></textarea>
      </label>
      <p class="hint">
        举报后你仍可继续正常私聊、拉黑或解除拉黑；请如实填写，滥用举报可能影响你的账号使用。
      </p>
      <p v-if="reportError" class="form-error" role="alert">{{ reportError }}</p>
      <template #footer>
        <button class="btn ghost" type="button" :disabled="reportBusy" @click="closeReport">
          取消
        </button>
        <button class="btn primary" type="button" :disabled="reportBusy" @click="submitReport">
          {{ reportBusy ? "提交中…" : "提交举报" }}
        </button>
      </template>
    </Modal>
  </section>
</template>
