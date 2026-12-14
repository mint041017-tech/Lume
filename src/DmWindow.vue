<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import DmChat from "./components/DmChat.vue";
import Icon from "./components/Icon.vue";
import { api, normalizeError, type DmThread, type User } from "./lib/api";

const loading = ref(true);
const fatal = ref<string | null>(null);
const user = ref<User | null>(null);
const peerId = ref<string | null>(null);
const thread = ref<DmThread | null>(null);
const pinned = ref(false);
const notice = ref<string | null>(null);
let unlistenPeer: UnlistenFn | null = null;
let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let refreshSeq = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

function showNotice(message: string) {
  notice.value = message;
  if (noticeTimer) clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    notice.value = null;
  }, 3200);
}

async function refreshThreads() {
  const seq = ++refreshSeq;
  const currentPeer = peerId.value;
  if (!currentPeer) {
    thread.value = null;
    return;
  }
  try {
    const threads = await api.listDmThreads();
    if (seq !== refreshSeq) return;
    thread.value = threads.find((item) => item.peer.id === currentPeer) ?? null;
  } catch (error) {
    const normalized = normalizeError(error);
    if (normalized.code === "unauthorized") {
      fatal.value = "登录状态已失效，请从主窗口重新登录";
    }
  }
}

async function switchPeer(nextPeerId: string) {
  const trimmed = nextPeerId.trim();
  if (!trimmed) return;
  peerId.value = trimmed;
  thread.value = null;
  await refreshThreads();
}

async function togglePin() {
  try {
    const next = !pinned.value;
    await api.setDmWindowPinned(next);
    pinned.value = next;
    showNotice(next ? "私聊窗口已置顶" : "已取消窗口置顶");
  } catch (error) {
    showNotice(normalizeError(error).message);
  }
}

async function closeWindow() {
  try {
    await api.closeDmWindow();
  } catch (error) {
    showNotice(normalizeError(error).message);
  }
}

onMounted(async () => {
  try {
    unlistenPeer = await listen<string>("dm-peer-changed", (event) => {
      if (typeof event.payload === "string") void switchPeer(event.payload);
    });
    const current = await api.authRestore();
    if (!current) {
      fatal.value = "尚未登录，请先在 Lume 主窗口登录";
      return;
    }
    user.value = current;
    void api.presenceHeartbeat().catch(() => {});
    heartbeatTimer = setInterval(() => {
      void api.presenceHeartbeat().catch(() => {});
    }, 60000);
    const initialPeer = await api.dmWindowPeer();
    if (!initialPeer) {
      return;
    }
    peerId.value = initialPeer;
    await refreshThreads();
  } catch (error) {
    fatal.value = normalizeError(error).message;
  } finally {
    loading.value = false;
  }
});

onBeforeUnmount(() => {
  unlistenPeer?.();
  if (noticeTimer) clearTimeout(noticeTimer);
  if (heartbeatTimer) clearInterval(heartbeatTimer);
});
</script>

<template>
  <div class="dm-window-root">
    <div v-if="loading" class="dm-window-state">
      <span class="spinner" aria-hidden="true"></span>
      <p>正在打开私聊…</p>
    </div>
    <div v-else-if="fatal" class="dm-window-state">
      <span class="dc-empty-mark" aria-hidden="true"><Icon name="message" :size="28" /></span>
      <h2>{{ fatal }}</h2>
    </div>
    <div v-else-if="!peerId || !user" class="dm-window-state">
      <span class="dc-empty-mark" aria-hidden="true"><Icon name="message" :size="28" /></span>
      <h2>没有可打开的私聊</h2>
      <p>从好友列表、私信入口或频道成员名单中点击「发消息」即可开始私聊。</p>
    </div>
    <DmChat
      v-else
      :peer-id="peerId"
      :thread="thread"
      :current-user="user"
      window-mode
      :pinned="pinned"
      @threads-changed="refreshThreads"
      @toast="showNotice"
      @unauthorized="fatal = '登录状态已失效，请从主窗口重新登录'"
      @toggle-pin="togglePin"
      @close-window="closeWindow"
    />
    <div v-if="notice" class="dm-window-notice" role="status">{{ notice }}</div>
  </div>
</template>
