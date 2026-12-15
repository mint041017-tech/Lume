<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import {
  api,
  formatDateTime,
  normalizeError,
  type AppConfig,
  type AttachmentInfo,
  type AttachmentInput,
  type ChatMessage,
  type Group,
  type ListMessagesQuery,
  type Member,
  type User,
} from "../lib/api";
import Icon from "./Icon.vue";
import UserAvatar from "./UserAvatar.vue";

const props = defineProps<{
  channelId: string;
  channelName: string;
  group: Group;
  user: User;
  members: Member[];
}>();

const emit = defineEmits<{
  toast: [message: string, tone?: "ok" | "bad"];
  unauthorized: [];
  report: [userId: string, messageId: string];
}>();

const DEFAULT_MAX_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 4000;
const PAGE_SIZE = 30;
const POLL_INTERVAL_MS = 4000;

const config = ref<AppConfig>({
  messageMaxBytes: DEFAULT_MAX_BYTES,
  messageMaxChars: DEFAULT_MAX_CHARS,
  retentionOptions: [30, 90],
});

const feedEl = ref<HTMLElement | null>(null);
const composerEl = ref<HTMLTextAreaElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

const messages = ref<ChatMessage[]>([]);
const hasMore = ref(false);
const nextCursor = ref<string | null>(null);
const initialLoading = ref(false);
const olderLoading = ref(false);
const loadError = ref<string | null>(null);
const newCount = ref(0);

const draft = ref("");
const replyTarget = ref<ChatMessage | null>(null);
const pendingFiles = ref<File[]>([]);
const sending = ref(false);
const sendingError = ref<string | null>(null);
const downloadBusyId = ref<string | null>(null);
const now = ref(Date.now());
let clockTimer: ReturnType<typeof setInterval> | null = null;

const searchOpen = ref(false);
const filterQ = ref("");
const filterAuthor = ref("");
const filterFrom = ref("");
const filterTo = ref("");

let pollTimer: ReturnType<typeof setInterval> | null = null;
let loadSeq = 0;
let polling = false;
let flashTimer: ReturnType<typeof setTimeout> | null = null;

const filterActive = computed(
  () => !!(filterQ.value.trim() || filterAuthor.value || filterFrom.value || filterTo.value),
);

const selfMutedUntil = computed(() => {
  const self = props.members.find((member) => member.id === props.user.id);
  return typeof self?.mutedUntil === "number" ? self.mutedUntil : null;
});
const selfMuted = computed(
  () => selfMutedUntil.value !== null && selfMutedUntil.value > now.value,
);
const muteRemaining = computed(() =>
  formatMuteWait((selfMutedUntil.value ?? 0) - now.value),
);

function formatMuteWait(ms: number): string {
  if (ms <= 0) return "0 秒";
  const total = Math.ceil(ms / 1000);
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days} 天 ${hours} 小时 ${minutes} 分钟`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟 ${seconds} 秒`;
  if (minutes > 0) return `${minutes} 分 ${seconds} 秒`;
  return `${seconds} 秒`;
}

interface RenderItem {
  key: string;
  day?: string;
  message?: ChatMessage;
}

function dayKey(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function dayLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

const renderItems = computed<RenderItem[]>(() => {
  const items: RenderItem[] = [];
  let previousDay = "";
  for (const message of messages.value) {
    const day = dayKey(message.createdAt);
    if (day !== previousDay) {
      items.push({ key: `day-${day}`, day: dayLabel(message.createdAt) });
      previousDay = day;
    }
    items.push({ key: message.id, message });
  }
  return items;
});

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function systemText(message: ChatMessage): string {
  const payload = (message.system ?? {}) as {
    type?: string;
    actorName?: string;
    name?: string;
    targetName?: string;
    role?: string;
    dissolveAt?: number;
  };
  if (payload.type === "invite_joined") {
    return `${payload.actorName ?? "新成员"} 通过一次性邀请链接加入了群组`;
  }
  if (payload.type === "public_joined") {
    return `${payload.actorName ?? "新成员"} 通过公开搜索加入了群组`;
  }
  if (payload.type === "dissolve_scheduled") {
    return `${payload.actorName ?? "群主"} 发起了群组解散预告${
      payload.dissolveAt ? `，群组将在 ${formatDateTime(payload.dissolveAt)} 解散` : ""
    }`;
  }
  if (payload.type === "dissolve_revoked" || payload.type === "dissolve_canceled") {
    return `${payload.actorName ?? "群主"} 撤销了群组解散预告`;
  }
  if (payload.type === "ownership_transfer") {
    return `${payload.actorName ?? "原群主"} 将群主转让给 ${
      payload.targetName ?? "新群主"
    }，自己成为管理员`;
  }
  if (payload.type === "member_role") {
    const targetName = payload.targetName ?? "该成员";
    return payload.role === "admin"
      ? `${payload.actorName ?? "群主"} 将 ${targetName} 设为管理员`
      : `${payload.actorName ?? "群主"} 将 ${targetName} 设为成员`;
  }
  const content = (message.content ?? "").trim();
  if (!content || content.startsWith("{")) return "群组设置发生了变更";
  return content;
}

function previewOf(message: ChatMessage): string {
  const content = (message.content ?? "").replace(/\s+/g, " ").trim();
  if (content) return content.length > 60 ? `${content.slice(0, 60)}…` : content;
  if (message.attachments.length > 0) return `[附件] ${message.attachments[0].fileName}`;
  return "（空消息）";
}

function mergeMessages(incoming: ChatMessage[]) {
  if (incoming.length === 0) return;
  const map = new Map<string, ChatMessage>();
  for (const message of messages.value) map.set(message.id, message);
  for (const message of incoming) map.set(message.id, message);
  messages.value = Array.from(map.values()).sort((a, b) => a.createdAt - b.createdAt);
}

function isNearBottom(): boolean {
  const el = feedEl.value;
  if (!el) return true;
  return el.scrollHeight - el.scrollTop - el.clientHeight < 140;
}

async function scrollToBottom(smooth = false) {
  await nextTick();
  const el = feedEl.value;
  if (!el) return;
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
}

function parseDay(value: string, endOfDay: boolean): number | null {
  if (!value) return null;
  const date = new Date(`${value}T${endOfDay ? "23:59:59.999" : "00:00:00"}`);
  return Number.isNaN(date.getTime()) ? null : date.getTime();
}

function buildFilterQuery(): ListMessagesQuery {
  const query: ListMessagesQuery = { limit: PAGE_SIZE };
  const q = filterQ.value.trim();
  if (q) query.q = q;
  if (filterAuthor.value) query.authorId = filterAuthor.value;
  const from = parseDay(filterFrom.value, false);
  const to = parseDay(filterTo.value, true);
  if (from !== null) query.from = from;
  if (to !== null) query.to = to;
  return query;
}

function handleFailure(error: unknown, fallback: string): boolean {
  const normalized = normalizeError(error);
  if (normalized.code === "unauthorized") {
    emit("unauthorized");
    return true;
  }
  emit("toast", normalized.message || fallback, "bad");
  return false;
}

async function loadInitial() {
  const channelId = props.channelId;
  const seq = ++loadSeq;
  initialLoading.value = true;
  loadError.value = null;
  newCount.value = 0;
  try {
    const page = await api.listMessages(
      channelId,
      filterActive.value ? buildFilterQuery() : { limit: PAGE_SIZE },
    );
    if (seq !== loadSeq || channelId !== props.channelId) return;
    messages.value = page.messages;
    hasMore.value = page.hasMore;
    nextCursor.value = page.nextCursor ?? null;
    await nextTick();
    if (filterActive.value) {
      feedEl.value?.scrollTo({ top: 0 });
    } else {
      await scrollToBottom();
    }
  } catch (error) {
    if (seq !== loadSeq || channelId !== props.channelId) return;
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    loadError.value = normalized.message;
  } finally {
    if (seq === loadSeq) initialLoading.value = false;
  }
}

async function loadOlder() {
  if (olderLoading.value || initialLoading.value || !hasMore.value || !nextCursor.value) return;
  const channelId = props.channelId;
  const cursor = nextCursor.value;
  const el = feedEl.value;
  const previousHeight = el?.scrollHeight ?? 0;
  const previousTop = el?.scrollTop ?? 0;
  olderLoading.value = true;
  try {
    const query = filterActive.value
      ? { ...buildFilterQuery(), before: cursor }
      : { limit: PAGE_SIZE, before: cursor };
    const page = await api.listMessages(channelId, query);
    if (channelId !== props.channelId) return;
    mergeMessages(page.messages);
    hasMore.value = page.hasMore;
    nextCursor.value = page.nextCursor ?? null;
    await nextTick();
    if (el) {
      el.scrollTop = el.scrollHeight - previousHeight + previousTop;
    }
  } catch (error) {
    if (channelId === props.channelId) {
      handleFailure(error, "加载更早的消息失败");
    }
  } finally {
    olderLoading.value = false;
  }
}

async function pollOnce() {
  if (polling || initialLoading.value || olderLoading.value || filterActive.value) return;
  if (!props.channelId) return;
  const channelId = props.channelId;
  polling = true;
  try {
    const last = messages.value[messages.value.length - 1];
    const page = await api.listMessages(
      channelId,
      last ? { after: last.id, limit: 50 } : { limit: PAGE_SIZE },
    );
    if (channelId !== props.channelId) return;
    const known = new Set(messages.value.map((message) => message.id));
    const fresh = page.messages.filter((message) => !known.has(message.id));
    if (!last) {
      messages.value = page.messages;
      hasMore.value = page.hasMore;
      nextCursor.value = page.nextCursor ?? null;
      if (page.messages.length > 0) await scrollToBottom();
      return;
    }
    if (fresh.length === 0) return;
    mergeMessages(fresh);
    if (isNearBottom()) {
      await scrollToBottom();
      newCount.value = 0;
    } else {
      newCount.value += fresh.length;
    }
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") emit("unauthorized");
  } finally {
    polling = false;
  }
}

function onFeedScroll() {
  const el = feedEl.value;
  if (!el) return;
  if (el.scrollTop < 80) void loadOlder();
  if (isNearBottom()) newCount.value = 0;
}

function jumpToLatest() {
  newCount.value = 0;
  void scrollToBottom(true);
}

async function jumpToMessage(id: string) {
  const exists = messages.value.some((message) => message.id === id);
  if (!exists) {
    emit("toast", "原消息不在当前加载范围内，可能已过期", "bad");
    return;
  }
  const el = feedEl.value?.querySelector<HTMLElement>(`#msg-${CSS.escape(id)}`);
  if (!el) return;
  el.scrollIntoView({ block: "center", behavior: "smooth" });
  el.classList.add("flash");
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => el.classList.remove("flash"), 1400);
}

function startReply(message: ChatMessage) {
  replyTarget.value = message;
  composerEl.value?.focus();
}

function removePendingFile(index: number) {
  pendingFiles.value.splice(index, 1);
}

function fileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`无法读取文件：${file.name}`));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.readAsDataURL(file);
  });
}

function onFilesSelected(event: Event) {
  const input = event.target as HTMLInputElement;
  const selected = Array.from(input.files ?? []);
  input.value = "";
  if (selected.length === 0) return;
  const maxBytes = config.value.messageMaxBytes;
  if (pendingFiles.value.length + selected.length > 10) {
    emit("toast", "单条消息最多添加 10 个附件", "bad");
    return;
  }
  let totalBytes =
    pendingFiles.value.reduce((sum, file) => sum + file.size, 0) +
    new TextEncoder().encode(draft.value).length;
  for (const file of selected) {
    if (file.size === 0) {
      emit("toast", `「${file.name}」是空文件，无法上传`, "bad");
      continue;
    }
    if (totalBytes + file.size > maxBytes) {
      emit(
        "toast",
        `附件加文字不能超过单条消息上限 ${formatBytes(maxBytes)}（剩余 ${formatBytes(Math.max(0, maxBytes - totalBytes))}）`,
        "bad",
      );
      continue;
    }
    totalBytes += file.size;
    pendingFiles.value.push(file);
  }
}

function resizeComposer() {
  const el = composerEl.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
}

function onComposerKeydown(event: KeyboardEvent) {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  void submit();
}

async function submit() {
  if (sending.value) return;
  sendingError.value = null;
  if (selfMuted.value) {
    sendingError.value = "你已被禁言，暂时无法发送消息";
    return;
  }
  const content = draft.value.trim();
  if (!content && pendingFiles.value.length === 0) return;
  if (content.length > config.value.messageMaxChars) {
    sendingError.value = `消息不能超过 ${config.value.messageMaxChars} 个字符`;
    return;
  }
  const textBytes = new TextEncoder().encode(content).length;
  const fileBytes = pendingFiles.value.reduce((sum, file) => sum + file.size, 0);
  if (textBytes + fileBytes > config.value.messageMaxBytes) {
    sendingError.value = `单条消息不能超过 ${formatBytes(config.value.messageMaxBytes)}`;
    return;
  }

  const channelId = props.channelId;
  sending.value = true;
  try {
    const attachments: AttachmentInput[] = [];
    for (const file of pendingFiles.value) {
      attachments.push({
        fileName: file.name,
        contentType: file.type || undefined,
        dataBase64: await fileBase64(file),
      });
    }
    const message = await api.sendMessage({
      channelId,
      content,
      replyToId: replyTarget.value?.id ?? null,
      attachments,
    });
    if (channelId !== props.channelId) return;
    mergeMessages([message]);
    draft.value = "";
    replyTarget.value = null;
    pendingFiles.value = [];
    await nextTick();
    resizeComposer();
    newCount.value = 0;
    await scrollToBottom();
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      emit("unauthorized");
      return;
    }
    sendingError.value = normalized.message;
    emit("toast", normalized.message, "bad");
  } finally {
    sending.value = false;
  }
}

function applyFilters() {
  const from = parseDay(filterFrom.value, false);
  const to = parseDay(filterTo.value, true);
  if (from !== null && to !== null && from > to) {
    emit("toast", "开始日期不能晚于结束日期", "bad");
    return;
  }
  void loadInitial();
}

function clearFilters() {
  filterQ.value = "";
  filterAuthor.value = "";
  filterFrom.value = "";
  filterTo.value = "";
  void loadInitial();
}

async function downloadAttachment(attachment: AttachmentInfo) {
  if (downloadBusyId.value) return;
  downloadBusyId.value = attachment.id;
  try {
    const downloaded = await api.downloadAttachment(attachment.id, attachment.fileName);
    const binary = atob(downloaded.dataBase64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    const blob = new Blob([bytes], {
      type: downloaded.contentType || attachment.contentType || "application/octet-stream",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = downloaded.fileName || attachment.fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    emit("toast", `已开始下载「${attachment.fileName}」`, "ok");
  } catch (error) {
    handleFailure(error, "下载附件失败");
  } finally {
    downloadBusyId.value = null;
  }
}

watch(
  () => props.channelId,
  () => {
    loadSeq += 1;
    messages.value = [];
    hasMore.value = false;
    nextCursor.value = null;
    initialLoading.value = false;
    olderLoading.value = false;
    loadError.value = null;
    newCount.value = 0;
    draft.value = "";
    replyTarget.value = null;
    pendingFiles.value = [];
    sendingError.value = null;
    searchOpen.value = false;
    filterQ.value = "";
    filterAuthor.value = "";
    filterFrom.value = "";
    filterTo.value = "";
    void loadInitial();
  },
  { immediate: true },
);

onMounted(async () => {
  try {
    config.value = await api.appConfig();
  } catch {
    // 配置读取失败时沿用默认上限
  }
  pollTimer = setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
  clockTimer = setInterval(() => {
    if (selfMutedUntil.value !== null) now.value = Date.now();
  }, 1000);
});

onBeforeUnmount(() => {
  loadSeq += 1;
  if (pollTimer) clearInterval(pollTimer);
  if (flashTimer) clearTimeout(flashTimer);
  if (clockTimer) clearInterval(clockTimer);
});
</script>

<template>
  <div class="chat-col">
    <div class="chat-tools">
      <button
        class="chat-search-toggle"
        :class="{ active: searchOpen || filterActive }"
        type="button"
        :aria-expanded="searchOpen"
        title="搜索当前频道的消息"
        @click="searchOpen = !searchOpen"
      >
        <Icon name="search" :size="15" />
        <span>搜索消息</span>
      </button>
      <form v-if="searchOpen" class="chat-search-form" @submit.prevent="applyFilters">
        <input
          v-model="filterQ"
          class="chat-filter-input"
          type="search"
          maxlength="100"
          placeholder="搜索关键词…"
          aria-label="搜索关键词"
        />
        <select v-model="filterAuthor" class="chat-filter-select" aria-label="发送者">
          <option value="">全部发送者</option>
          <option v-for="member in members" :key="member.id" :value="member.id">
            {{ member.displayName }}
          </option>
        </select>
        <label class="chat-filter-date">
          <span>从</span>
          <input v-model="filterFrom" type="date" aria-label="开始日期" />
        </label>
        <label class="chat-filter-date">
          <span>到</span>
          <input v-model="filterTo" type="date" aria-label="结束日期" />
        </label>
        <button class="btn primary sm" type="submit">
          <Icon name="search" :size="14" />
          <span>搜索</span>
        </button>
        <button v-if="filterActive" class="btn ghost sm" type="button" @click="clearFilters">
          清除
        </button>
      </form>
      <div v-if="filterActive" class="chat-filter-banner">
        <span>正在筛选当前频道的消息</span>
        <button type="button" @click="clearFilters">返回最新消息</button>
      </div>
    </div>

    <div ref="feedEl" class="chat-feed" @scroll.passive="onFeedScroll">
      <slot name="top"></slot>
      <div class="chat-messages">
        <div v-if="hasMore || olderLoading" class="chat-older">
          <button type="button" :disabled="olderLoading" @click="loadOlder">
            {{ olderLoading ? "正在加载…" : "加载更早的消息" }}
          </button>
        </div>

        <div v-if="loadError" class="chat-state">
          <p>{{ loadError }}</p>
          <button class="btn ghost sm" type="button" @click="loadInitial">重试</button>
        </div>
        <div v-else-if="initialLoading" class="chat-state">
          <span class="spinner sm" aria-hidden="true"></span>
          <p>正在加载消息…</p>
        </div>
        <div v-else-if="renderItems.length === 0" class="chat-state">
          <p>{{ filterActive ? "没有符合筛选条件的消息。" : "还没有消息，发送第一条消息开始聊天吧。" }}</p>
        </div>

        <template v-for="item in renderItems" :key="item.key">
          <div v-if="item.day" class="chat-day">
            <span>{{ item.day }}</span>
          </div>
          <article
            v-else-if="item.message"
            :id="`msg-${item.message.id}`"
            class="chat-msg"
            :class="{ system: item.message.kind === 'system' }"
          >
            <template v-if="item.message.kind === 'system'">
              <div class="chat-system">
                <span class="chat-system-dot" aria-hidden="true"></span>
                <p>{{ systemText(item.message) }}</p>
                <time>{{ formatDateTime(item.message.createdAt) }}</time>
              </div>
            </template>
            <template v-else>
              <UserAvatar
                class="chat-msg-avatar"
                :user="item.message.author ?? { id: '', displayName: '?', username: 'unknown' }"
                size="md"
              />
              <div class="chat-msg-body">
                <header class="chat-msg-head">
                  <strong>{{ item.message.author?.displayName || "未知成员" }}</strong>
                  <span class="chat-msg-handle">@{{ item.message.author?.username || "unknown" }}</span>
                  <time>{{ formatDateTime(item.message.createdAt) }}</time>
                </header>

                <div
                  v-if="item.message.replyTo"
                  class="chat-reply-ref"
                  :class="{ expired: item.message.replyTo.expired }"
                  role="button"
                  tabindex="0"
                  @click="jumpToMessage(item.message.replyTo.id)"
                  @keydown.enter="jumpToMessage(item.message.replyTo.id)"
                >
                  <Icon name="reply" :size="13" />
                  <span v-if="item.message.replyTo.expired">消息已过期</span>
                  <span v-else>
                    <strong>{{ item.message.replyTo.authorName || "未知成员" }}</strong>
                    {{ item.message.replyTo.preview || "" }}
                  </span>
                </div>

                <p v-if="item.message.content" class="chat-msg-text">{{ item.message.content }}</p>

                <ul v-if="item.message.attachments.length" class="chat-attachments">
                  <li v-for="attachment in item.message.attachments" :key="attachment.id">
                    <span class="chat-file-badge" aria-hidden="true">
                      <Icon name="paperclip" :size="16" />
                    </span>
                    <span class="chat-file-meta">
                      <strong>{{ attachment.fileName }}</strong>
                      <small>{{ formatBytes(attachment.sizeBytes) }}</small>
                    </span>
                    <button
                      class="chat-file-download"
                      type="button"
                      :disabled="downloadBusyId === attachment.id"
                      :title="`下载 ${attachment.fileName}`"
                      :aria-label="`下载 ${attachment.fileName}`"
                      @click="downloadAttachment(attachment)"
                    >
                      <span v-if="downloadBusyId === attachment.id" class="spinner sm"></span>
                      <Icon v-else name="download" :size="16" />
                    </button>
                  </li>
                </ul>

                <div class="chat-msg-actions">
                  <button type="button" title="回复这条消息" @click="startReply(item.message)">
                    <Icon name="reply" :size="14" />
                    <span>回复</span>
                  </button>
                  <button
                    v-if="item.message.author && item.message.author.id !== user.id"
                    type="button"
                    title="举报这条消息"
                    @click="emit('report', item.message.author.id, item.message.id)"
                  >
                    <Icon name="flag" :size="14" />
                    <span>举报</span>
                  </button>
                </div>
              </div>
            </template>
          </article>
        </template>
      </div>
    </div>

    <button v-if="newCount > 0" class="chat-new-pill" type="button" @click="jumpToLatest">
      <span>有 {{ newCount }} 条新消息</span>
      <Icon name="chevron-down" :size="14" />
    </button>

    <footer class="chat-composer">
      <p v-if="selfMuted" class="chat-muted-banner" role="status">
        <Icon name="mic-off" :size="14" />
        <span>你已被禁言，暂时无法发送消息或加入语音 · 剩余 {{ muteRemaining }}</span>
      </p>
      <div v-if="replyTarget" class="chat-reply-bar">
        <span>
          回复
          <strong>{{ replyTarget.author?.displayName || "成员" }}</strong>
          ：{{ previewOf(replyTarget) }}
        </span>
        <button type="button" title="取消回复" @click="replyTarget = null">
          <Icon name="x" :size="14" />
        </button>
      </div>

      <ul v-if="pendingFiles.length" class="chat-pending-files">
        <li v-for="(file, index) in pendingFiles" :key="`${file.name}-${index}`">
          <Icon name="paperclip" :size="13" />
          <span>{{ file.name }}</span>
          <small>{{ formatBytes(file.size) }}</small>
          <button type="button" :title="`移除 ${file.name}`" @click="removePendingFile(index)">
            <Icon name="x" :size="12" />
          </button>
        </li>
      </ul>

      <p v-if="sendingError" class="chat-send-error" role="alert">{{ sendingError }}</p>

      <div class="chat-composer-box">
        <button
          class="chat-attach-btn"
          type="button"
          title="添加附件"
          aria-label="添加附件"
          :disabled="sending || selfMuted"
          @click="fileInput?.click()"
        >
          <Icon name="plus" :size="18" />
        </button>
        <input
          ref="fileInput"
          class="chat-file-input"
          type="file"
          multiple
          aria-hidden="true"
          tabindex="-1"
          @change="onFilesSelected"
        />
        <textarea
          ref="composerEl"
          v-model="draft"
          rows="1"
          :maxlength="config.messageMaxChars"
          :placeholder="selfMuted ? '你已被禁言，暂时无法发送消息' : `发消息到 #${channelName}`"
          :disabled="sending || selfMuted"
          @input="resizeComposer"
          @keydown="onComposerKeydown"
        ></textarea>
        <button
          class="chat-send-btn"
          type="button"
          :disabled="sending || selfMuted || (!draft.trim() && pendingFiles.length === 0)"
          :title="selfMuted ? '你已被禁言，暂时无法发送消息' : sending ? '发送中…' : '发送消息'"
          aria-label="发送消息"
          @click="submit"
        >
          <span v-if="sending" class="spinner sm" aria-hidden="true"></span>
          <Icon v-else name="send" :size="16" />
        </button>
      </div>
      <p class="chat-composer-hint">
        Enter 发送 · Shift+Enter 换行 · 单条消息上限 {{ formatBytes(config.messageMaxBytes) }}
        <span v-if="filterActive"> · 正在查看筛选结果，自动同步已暂停</span>
      </p>
    </footer>
  </div>
</template>
