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
import UserAvatar from "./UserAvatar.vue";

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
let pollTimer: ReturnType<typeof setInterval> | null = null;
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
  if (!content || sending.value) return;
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
    await handleError(error);
  } finally {
    sending.value = false;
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
  },
);

onMounted(() => {
  pollTimer = setInterval(() => void pollNewMessages(), 5000);
});

onBeforeUnmount(() => {
  active = false;
  if (pollTimer) clearInterval(pollTimer);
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
          :placeholder="`发消息给 @${peer?.username ?? thread?.peer.username ?? ''}`"
          aria-label="私信内容"
          @keydown="onComposerKeydown"
        ></textarea>
        <button
          class="dc-send-btn"
          type="button"
          :disabled="sending || !draft.trim()"
          title="发送消息"
          aria-label="发送消息"
          @click="sendMessage"
        >
          <Icon name="send" :size="18" />
        </button>
      </div>
    </div>
  </section>
</template>
