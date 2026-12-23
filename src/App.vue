<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import AppChrome from "./components/AppChrome.vue";
import HomeView from "./components/HomeView.vue";
import Icon from "./components/Icon.vue";
import RoomView from "./components/RoomView.vue";
import SplashScreen from "./components/SplashScreen.vue";
import ToastHost from "./components/ToastHost.vue";
import { api, errorMessage, type AppConfig, type LocalIdentity } from "./lib/room";
import { disposeScreenShare, initScreenShare } from "./lib/screenShare";

const desktop = document.documentElement.dataset.desktop === "true";
// 桌面端和 Android 端都是 Tauri WebView：声网共享的远端事件监听与原生叠加层同步
// 在两端都需要初始化（Android 不能本地发起共享，但需要观看远端共享）。
const embedded = "__TAURI_INTERNALS__" in window;

const splashVisible = ref(true);
const splashStartedAt = performance.now();
const SPLASH_MIN_MS = 1750;
let splashHideRequested = false;

const booting = ref(true);
const bootError = ref<string | null>(null);
const config = ref<AppConfig | null>(null);
const identity = ref<LocalIdentity | null>(null);
const apiBaseUrl = ref("");
const roomCode = ref<string | null>(null);

function roomFromLocation(): string | null {
  try {
    const raw = new URLSearchParams(window.location.search).get("room");
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

function updateLocation(code: string | null) {
  try {
    const url = new URL(window.location.href);
    if (code) url.searchParams.set("room", code);
    else url.searchParams.delete("room");
    window.history.replaceState(null, "", url.toString());
  } catch {
    // ignore
  }
}

function enterRoom(code: string) {
  roomCode.value = code;
  updateLocation(code);
}

function leaveRoom() {
  roomCode.value = null;
  updateLocation(null);
}

async function boot() {
  booting.value = true;
  bootError.value = null;
  try {
    const [cfg, id, base] = await Promise.all([
      api.appConfig(),
      api.identityGet(),
      api.apiBaseUrl(),
    ]);
    config.value = cfg;
    identity.value = id;
    apiBaseUrl.value = base;
  } catch (err) {
    bootError.value = errorMessage(err, "初始化失败，请稍后重试");
  } finally {
    booting.value = false;
    hideSplashSoon();
  }

  if (bootError.value) return;
  const initial = roomFromLocation();
  if (initial) {
    try {
      const status = await api.roomGet(initial);
      enterRoom(status.code);
    } catch {
      updateLocation(null);
    }
  }
}

/** 等启动就绪且至少展示满最短时长后，平滑揭幕。 */
function hideSplashSoon() {
  if (splashHideRequested) return;
  splashHideRequested = true;
  const remaining = Math.max(0, SPLASH_MIN_MS - (performance.now() - splashStartedAt));
  window.setTimeout(() => {
    splashVisible.value = false;
  }, remaining);
}

function onIdentityUpdated(next: LocalIdentity) {
  identity.value = next;
}

let screenInited = false;

onMounted(async () => {
  // 兜底：即使初始化卡住，也不让开屏永久遮挡界面。
  window.setTimeout(() => hideSplashSoon(), 5000);
  if (embedded) {
    try {
      await initScreenShare();
      screenInited = true;
    } catch {
      // 屏幕分享初始化失败不影响房间与语音功能
    }
  }
  void boot();
});

onBeforeUnmount(() => {
  if (screenInited) disposeScreenShare();
});
</script>

<template>
  <div class="app-frame" :class="{ 'with-chrome': desktop }">
    <AppChrome v-if="desktop" />
    <ToastHost />
    <div class="app-frame-inner" :class="{ 'is-revealed': !splashVisible }">
      <div v-if="booting" class="boot">
        <span class="spinner" />
        <p>正在准备 Lume…</p>
      </div>

      <div v-else-if="bootError" class="boot">
        <Icon name="alert-triangle" :size="26" />
        <p>{{ bootError }}</p>
        <button class="btn btn-secondary btn-sm" @click="boot">重试</button>
      </div>

      <RoomView
        v-else-if="roomCode && identity"
        :key="roomCode"
        :room-code="roomCode"
        :identity="identity"
        :config="config"
        :api-base-url="apiBaseUrl"
        @leave="leaveRoom"
      />

      <HomeView
        v-else-if="identity"
        :identity="identity"
        :config="config"
        :api-base-url="apiBaseUrl"
        @enter="enterRoom"
        @identity-updated="onIdentityUpdated"
      />
    </div>
    <Transition name="splash">
      <SplashScreen v-if="splashVisible" />
    </Transition>
  </div>
</template>

<style scoped>
.app-frame-inner {
  opacity: 0;
  transform: translateY(22px) scale(0.955);
  filter: blur(10px);
  transition:
    opacity 560ms var(--ease-out) 120ms,
    transform 760ms var(--ease-spring) 120ms,
    filter 520ms var(--ease-out) 120ms;
}

.app-frame-inner.is-revealed {
  opacity: 1;
  transform: translateY(0) scale(1);
  filter: blur(0);
}

.boot {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  color: var(--text-2);
  font-size: 13px;
  text-align: center;
}

.boot p {
  max-width: 420px;
  line-height: 1.6;
}
</style>

<style>
.splash-leave-active {
  transition:
    opacity 560ms cubic-bezier(0.4, 0, 0.2, 1),
    transform 640ms cubic-bezier(0.4, 0, 0.2, 1),
    filter 640ms cubic-bezier(0.4, 0, 0.2, 1);
  will-change: opacity, transform, filter;
}

.splash-leave-to {
  opacity: 0;
  transform: scale(1.06) translateY(-12px);
  filter: blur(12px);
}
</style>
