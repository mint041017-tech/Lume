<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import Icon from "./Icon.vue";

const desktop = document.documentElement.dataset.desktop === "true";
const maximized = ref(false);
let unlisten: (() => void) | null = null;

async function syncMaximized() {
  try {
    const value = await getCurrentWindow().isMaximized();
    maximized.value = value;
    document.documentElement.dataset.maximized = value ? "true" : "false";
  } catch {
    // ignore
  }
}

async function minimize() {
  try {
    await getCurrentWindow().minimize();
  } catch {
    // ignore
  }
}

async function toggleMaximize() {
  try {
    await getCurrentWindow().toggleMaximize();
    await syncMaximized();
  } catch {
    // ignore
  }
}

async function closeWindow() {
  try {
    await getCurrentWindow().close();
  } catch {
    // ignore
  }
}

onMounted(async () => {
  if (!desktop) return;
  await syncMaximized();
  try {
    unlisten = await getCurrentWindow().onResized(() => {
      void syncMaximized();
    });
  } catch {
    // ignore
  }
});

onBeforeUnmount(() => {
  unlisten?.();
  unlisten = null;
});
</script>

<template>
  <div v-if="desktop" class="win-chrome" data-tauri-drag-region>
    <div class="win-title" data-tauri-drag-region>
      <span class="win-dot" aria-hidden="true" />
      <span>天天开心！</span>
    </div>
    <div class="win-actions">
      <button class="win-btn" title="最小化" @click="minimize">
        <Icon name="minus" :size="14" />
      </button>
      <button class="win-btn" :title="maximized ? '还原' : '最大化'" @click="toggleMaximize">
        <Icon :name="maximized ? 'restore' : 'maximize-2'" :size="13" />
      </button>
      <button class="win-btn win-close" title="关闭" @click="closeWindow">
        <Icon name="x" :size="14" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.win-chrome {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: var(--chrome-h);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 6px 0 14px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  user-select: none;
  z-index: var(--z-chrome);
}

.win-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  font-weight: 620;
  color: var(--text-2);
  letter-spacing: 0.01em;
  flex: 1;
  height: 100%;
}

.win-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
}

.win-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

.win-btn {
  width: 34px;
  height: 26px;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--text-2);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.win-btn:hover {
  background: var(--surface-2);
  color: var(--text);
}

.win-close:hover {
  background: var(--danger, #e5484d);
  color: #fff;
}
</style>
