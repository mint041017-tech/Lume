<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import Modal from "./Modal.vue";
import Icon from "./Icon.vue";
import {
  DEFAULT_SCREEN_OPTIONS,
  listScreenAudioApps,
  listScreenSources,
  screenShareErrorMessage,
  type ScreenAudioApp,
  type ScreenAudioMode,
  type ScreenShareAudioOptions,
  type ScreenShareOptions,
  type ScreenSource,
} from "../lib/screenShare";

const props = withDefaults(
  defineProps<{
    busy?: boolean;
    error?: string | null;
  }>(),
  { busy: false, error: null },
);

const emit = defineEmits<{
  close: [];
  start: [sourceId: string, options: ScreenShareOptions];
}>();

const RESOLUTION_PRESETS = [
  {
    key: "1080",
    label: "1080p",
    hint: "1920×1080",
    options: { maxWidth: 1920, maxHeight: 1080 },
  },
  {
    key: "720",
    label: "720p",
    hint: "1280×720",
    options: { maxWidth: 1280, maxHeight: 720 },
  },
  {
    key: "540",
    label: "540p",
    hint: "960×540",
    options: { maxWidth: 960, maxHeight: 540 },
  },
] as const;

const FPS_PRESETS = [
  { key: 60, label: "60 fps", hint: "更连贯" },
  { key: 30, label: "30 fps", hint: "均衡" },
  { key: 15, label: "15 fps", hint: "更省流量" },
] as const;

const AUDIO_MODES: ReadonlyArray<{ key: ScreenAudioMode; label: string; hint: string }> = [
  { key: "none", label: "不共享", hint: "不共享电脑上的声音，麦克风保持通话。" },
  { key: "system", label: "系统声音", hint: "共享电脑正在播放的声音，麦克风保持通话。" },
  {
    key: "app",
    label: "应用声音",
    hint: "只共享所选应用的声音，其他应用的声音不会共享；麦克风保持通话。",
  },
];

const sources = ref<ScreenSource[]>([]);
const loading = ref(true);
const loadError = ref<string | null>(null);
const tab = ref<"screen" | "window">("screen");
const selectedId = ref<string | null>(null);
const resolution = ref<(typeof RESOLUTION_PRESETS)[number]["key"]>("1080");
const fps = ref<(typeof FPS_PRESETS)[number]["key"]>(60);
const captureCursor = ref<boolean>(DEFAULT_SCREEN_OPTIONS.captureCursor);
const audioMode = ref<ScreenAudioMode>("system");
const audioApps = ref<ScreenAudioApp[]>([]);
const audioAppPid = ref<number | null>(null);

const screens = computed(() => sources.value.filter((source) => source.kind === "screen"));
const windows = computed(() => sources.value.filter((source) => source.kind === "window"));
const visibleSources = computed(() => (tab.value === "screen" ? screens.value : windows.value));
const selected = computed(
  () => sources.value.find((source) => source.id === selectedId.value) ?? null,
);
const isWindowSource = computed(() => selected.value?.kind === "window");
const audioAppOptions = computed<ScreenAudioApp[]>(() => {
  const out: ScreenAudioApp[] = [];
  const seen = new Set<number>();
  for (const win of windows.value) {
    const pid =
      typeof win.processId === "number"
        ? win.processId
        : typeof win.pid === "number"
          ? win.pid
          : null;
    if (pid && !seen.has(pid)) {
      seen.add(pid);
      out.push({
        processId: pid,
        appName: win.appName?.trim() || win.title || `进程 ${pid}`,
      });
    }
  }
  for (const app of audioApps.value) {
    if (!seen.has(app.processId)) {
      seen.add(app.processId);
      out.push(app);
    }
  }
  return out;
});
const audioAppSelected = computed(
  () => audioAppOptions.value.find((app) => app.processId === audioAppPid.value) ?? null,
);
const audioHint = computed(
  () => AUDIO_MODES.find((item) => item.key === audioMode.value)?.hint ?? "",
);
const canStart = computed(
  () =>
    !!selectedId.value &&
    !props.busy &&
    !loading.value &&
    (audioMode.value !== "app" || (isWindowSource.value && !!audioAppSelected.value)),
);

watch(audioAppOptions, (options) => {
  if (audioAppPid.value == null || !options.some((app) => app.processId === audioAppPid.value)) {
    audioAppPid.value = options[0]?.processId ?? null;
  }
});

watch(isWindowSource, (isWindow) => {
  if (!isWindow && audioMode.value === "app") audioMode.value = "system";
});

function sourceSubtitle(source: ScreenSource): string {
  const parts: string[] = [];
  if (source.kind === "window" && source.appName) parts.push(source.appName);
  if (source.width && source.height) parts.push(`${source.width}×${source.height}`);
  if (source.kind === "screen" && source.primary) parts.push("主屏幕");
  return parts.join(" · ");
}

function select(source: ScreenSource) {
  selectedId.value = source.id;
  if (source.kind === "window") {
    const pid =
      typeof source.processId === "number"
        ? source.processId
        : typeof source.pid === "number"
          ? source.pid
          : null;
    if (pid) audioAppPid.value = pid;
  }
}

async function loadSources() {
  loading.value = true;
  loadError.value = null;
  try {
    const list = await listScreenSources();
    sources.value = list;
    const stillValid = selectedId.value && list.some((item) => item.id === selectedId.value);
    if (!stillValid) {
      selectedId.value =
        list.find((item) => item.kind === "screen" && item.primary)?.id ??
        list.find((item) => item.kind === "screen")?.id ??
        list[0]?.id ??
        null;
    }
    if (tab.value === "screen" && screens.value.length === 0 && windows.value.length > 0) {
      tab.value = "window";
    }
    if (tab.value === "window" && windows.value.length === 0 && screens.value.length > 0) {
      tab.value = "screen";
    }
  } catch (error) {
    sources.value = [];
    loadError.value = screenShareErrorMessage(error);
  } finally {
    loading.value = false;
  }
}

function submit() {
  if (!canStart.value || !selectedId.value) return;
  const preset =
    RESOLUTION_PRESETS.find((item) => item.key === resolution.value) ?? RESOLUTION_PRESETS[0];
  emit("start", selectedId.value, {
    ...preset.options,
    fps: fps.value,
    captureCursor: captureCursor.value,
    audio: buildAudioOptions(),
  });
}

function buildAudioOptions(): ScreenShareAudioOptions {
  if (audioMode.value === "none") return { mode: "none" };
  if (audioMode.value === "system") return { mode: "system" };
  const app = audioAppSelected.value;
  return {
    mode: "app",
    appProcessId: app?.processId ?? null,
    appName: app?.appName ?? null,
  };
}

function onItemKeydown(event: KeyboardEvent, source: ScreenSource) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    select(source);
  }
}

onMounted(() => {
  void loadSources();
  void listScreenAudioApps().then((list) => {
    audioApps.value = list;
  });
});
</script>

<template>
  <Modal
    title="共享屏幕"
    subtitle="选择要共享的屏幕或应用窗口，频道内成员将实时看到画面。"
    size="lg"
    @close="emit('close')"
  >
    <div class="share-dialog">
      <div class="share-tabs" role="tablist" aria-label="共享来源类型">
        <button
          type="button"
          role="tab"
          class="share-tab"
          :class="{ active: tab === 'screen' }"
          :aria-selected="tab === 'screen'"
          @click="tab = 'screen'"
        >
          <Icon name="monitor" :size="16" />
          <span>整个屏幕</span>
          <em>{{ screens.length }}</em>
        </button>
        <button
          type="button"
          role="tab"
          class="share-tab"
          :class="{ active: tab === 'window' }"
          :aria-selected="tab === 'window'"
          @click="tab = 'window'"
        >
          <Icon name="app-window" :size="16" />
          <span>应用窗口</span>
          <em>{{ windows.length }}</em>
        </button>
        <button
          v-if="!loading"
          type="button"
          class="icon-btn share-refresh"
          title="刷新来源列表"
          aria-label="刷新来源列表"
          @click="loadSources"
        >
          <Icon name="refresh" :size="15" />
        </button>
      </div>

      <div class="share-source-area" role="tabpanel">
        <div v-if="loading" class="share-state">
          <span class="spinner" aria-hidden="true"></span>
          <p>正在查找可共享的屏幕与窗口…</p>
        </div>
        <div v-else-if="loadError" class="share-state error">
          <span class="share-state-mark">
            <Icon name="alert-triangle" :size="22" />
          </span>
          <p>{{ loadError }}</p>
          <button type="button" class="btn ghost sm" @click="loadSources">
            <Icon name="refresh" :size="14" />
            重新获取
          </button>
        </div>
        <div v-else-if="visibleSources.length === 0" class="share-state">
          <span class="share-state-mark">
            <Icon :name="tab === 'screen' ? 'monitor' : 'app-window'" :size="22" />
          </span>
          <p>
            {{ tab === "screen" ? "没有可共享的屏幕" : "没有可共享的应用窗口" }}
          </p>
          <button
            v-if="tab === 'window' && screens.length > 0"
            type="button"
            class="btn ghost sm"
            @click="tab = 'screen'"
          >
            改为共享整个屏幕
          </button>
        </div>
        <div v-else class="share-grid" role="listbox" aria-label="共享来源">
          <button
            v-for="source in visibleSources"
            :key="source.id"
            type="button"
            role="option"
            class="share-card"
            :class="{ selected: selectedId === source.id }"
            :aria-selected="selectedId === source.id"
            :disabled="busy"
            @click="select(source)"
            @dblclick="select(source); submit()"
            @keydown="onItemKeydown($event, source)"
          >
            <span class="share-thumb">
              <img
                v-if="source.thumbnailDataUrl"
                :src="source.thumbnailDataUrl"
                alt=""
                draggable="false"
              />
              <span v-else class="share-thumb-fallback" aria-hidden="true">
                <Icon :name="source.kind === 'window' ? 'app-window' : 'monitor'" :size="26" />
              </span>
              <span v-if="selectedId === source.id" class="share-check" aria-hidden="true">
                <Icon name="check" :size="13" />
              </span>
            </span>
            <span class="share-card-text">
              <strong :title="source.title">{{ source.title }}</strong>
              <span v-if="sourceSubtitle(source)">{{ sourceSubtitle(source) }}</span>
            </span>
          </button>
        </div>
      </div>

      <div class="share-options">
        <div class="share-option-row">
          <span class="share-option-label">画质</span>
          <div class="share-quality" role="group" aria-label="画质预设">
            <button
              v-for="preset in RESOLUTION_PRESETS"
              :key="preset.key"
              type="button"
              class="share-quality-btn"
              :class="{ active: resolution === preset.key }"
              :aria-pressed="resolution === preset.key"
              :disabled="busy"
              @click="resolution = preset.key"
            >
              <strong>{{ preset.label }}</strong>
              <span>{{ preset.hint }}</span>
            </button>
          </div>
        </div>
        <div class="share-option-row">
          <span class="share-option-label">帧率</span>
          <div class="share-quality" role="group" aria-label="帧率预设">
            <button
              v-for="preset in FPS_PRESETS"
              :key="preset.key"
              type="button"
              class="share-quality-btn"
              :class="{ active: fps === preset.key }"
              :aria-pressed="fps === preset.key"
              :disabled="busy"
              @click="fps = preset.key"
            >
              <strong>{{ preset.label }}</strong>
              <span>{{ preset.hint }}</span>
            </button>
          </div>
        </div>
        <div class="share-option-row">
          <span class="share-option-label">共享声音</span>
          <div class="share-audio">
            <div class="share-audio-modes" role="radiogroup" aria-label="共享声音">
              <button
                v-for="mode in AUDIO_MODES"
                :key="mode.key"
                type="button"
                role="radio"
                class="share-audio-btn"
                :class="{ active: audioMode === mode.key }"
                :aria-checked="audioMode === mode.key"
                :disabled="busy || (mode.key === 'app' && !isWindowSource)"
                @click="audioMode = mode.key"
              >
                {{ mode.label }}
              </button>
            </div>
            <p class="share-audio-hint">{{ audioHint }}</p>
            <p v-if="audioMode !== 'app' && isWindowSource" class="share-audio-note">
              共享应用窗口时，可选「应用声音」只共享该应用的声音。
            </p>
            <label v-if="audioMode === 'app' && isWindowSource" class="share-audio-app">
              <span>共享哪个应用的声音</span>
              <select v-model="audioAppPid" :disabled="busy">
                <option v-for="app in audioAppOptions" :key="app.processId" :value="app.processId">
                  {{ app.appName }}（进程 {{ app.processId }}）
                </option>
              </select>
            </label>
          </div>
        </div>
        <label class="share-cursor-toggle">
          <input v-model="captureCursor" type="checkbox" :disabled="busy" />
          <span>显示鼠标指针</span>
        </label>
      </div>

      <p class="share-notice">
        <Icon name="shield" :size="14" />
        <span>开始后频道内成员将看到所选画面，请先关闭或移开包含密码、私聊等敏感内容。Lume 窗口不会出现在共享或截图中。</span>
      </p>

      <p v-if="error" class="form-error" role="alert">{{ error }}</p>
    </div>

      <template #footer>
        <button class="btn ghost" type="button" :disabled="busy" @click="emit('close')">取消</button>
        <button
          class="btn primary"
          type="button"
          :disabled="!canStart"
          @click="submit"
        >
          <span v-if="busy" class="spinner sm" aria-hidden="true"></span>
          <Icon v-else name="monitor" :size="15" />
          {{ busy ? "正在启动共享…" : selected ? "开始共享" : "请选择来源" }}
        </button>
      </template>
    </Modal>
</template>

<style scoped>
.share-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.share-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: var(--r-md);
  background: var(--surface-sunken);
  border: 1px solid var(--border);
}

.share-tab {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 11px;
  border: 0;
  border-radius: calc(var(--r-md) - 3px);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition:
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.share-tab em {
  font-style: normal;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-3);
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface);
}

.share-tab:hover {
  color: var(--text);
}

.share-tab.active {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-1);
}

.share-tab.active em {
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.share-refresh {
  margin-left: auto;
}

.share-source-area {
  min-height: 236px;
  max-height: min(46vh, 360px);
  overflow-y: auto;
  border-radius: var(--r-lg);
  background: var(--surface-sunken);
  border: 1px solid var(--border);
  padding: 12px;
}

.share-state {
  min-height: 212px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--text-2);
  font-size: 13px;
  text-align: center;
}

.share-state.error {
  color: var(--danger);
}

.share-state-mark {
  display: grid;
  place-items: center;
  width: 46px;
  height: 46px;
  border-radius: var(--r-lg);
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text-2);
}

.share-state.error .share-state-mark {
  color: var(--danger);
  background: var(--danger-soft);
  border-color: transparent;
}

.share-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(172px, 1fr));
  gap: 10px;
}

.share-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 7px;
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    border-color var(--dur-fast) var(--ease),
    box-shadow var(--dur-fast) var(--ease),
    transform var(--dur-fast) var(--ease);
}

.share-card:hover:not(:disabled) {
  border-color: var(--border-strong);
  box-shadow: var(--shadow-2);
}

.share-card:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.share-card.selected {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent), var(--shadow-2);
}

.share-card:disabled {
  opacity: 0.6;
  cursor: default;
}

.share-thumb {
  position: relative;
  display: block;
  width: 100%;
  aspect-ratio: 16 / 10;
  border-radius: calc(var(--r-md) - 4px);
  overflow: hidden;
  background: var(--stage);
}

.share-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.share-thumb-fallback {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--stage-muted);
  background: var(--stage-2);
}

.share-check {
  position: absolute;
  right: 6px;
  top: 6px;
  display: grid;
  place-items: center;
  width: 20px;
  height: 20px;
  border-radius: 50%;
  background: var(--accent);
  color: var(--on-accent);
  box-shadow: var(--shadow-md);
}

.share-card-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 0 2px 2px;
  min-width: 0;
}

.share-card-text strong {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.35;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  word-break: break-word;
}

.share-card-text span {
  font-size: 11.5px;
  color: var(--text-3);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.share-options {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--r-lg);
  border: 1px solid var(--border);
  background: var(--surface);
}

.share-option-row {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.share-option-label {
  flex: none;
  padding-top: 7px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-2);
}

.share-quality {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  flex: 1;
  min-width: 0;
}

.share-quality-btn {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 1px;
  padding: 6px 11px;
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  cursor: pointer;
  transition:
    border-color var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.share-quality-btn strong {
  font-size: 12.5px;
  font-weight: 600;
}

.share-quality-btn span {
  font-size: 11px;
  color: var(--text-3);
}

.share-quality-btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text);
}

.share-quality-btn.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-strong);
}

.share-quality-btn.active span {
  color: var(--accent-strong);
  opacity: 0.82;
}

.share-audio {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 6px;
}

.share-audio-modes {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.share-audio-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-2);
  font: inherit;
  font-size: 12.5px;
  cursor: pointer;
  transition:
    border-color var(--dur-fast) var(--ease),
    background var(--dur-fast) var(--ease),
    color var(--dur-fast) var(--ease);
}

.share-audio-btn:hover:not(:disabled) {
  border-color: var(--border-strong);
  color: var(--text);
}

.share-audio-btn.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent-strong);
  font-weight: 600;
}

.share-audio-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.share-audio-hint,
.share-audio-note {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-3);
}

.share-audio-app {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--text-2);
}

.share-audio-app select {
  min-width: 0;
  flex: 1;
  height: 30px;
  padding: 0 8px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface);
  color: var(--text);
  font: inherit;
  font-size: 12px;
}

.share-cursor-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: fit-content;
  font-size: 12.5px;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}

.share-cursor-toggle input {
  width: 15px;
  height: 15px;
  accent-color: var(--accent);
  margin: 0;
}

.share-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 0;
  padding: 9px 11px;
  border-radius: var(--r-md);
  background: var(--warning-soft);
  color: var(--warning-strong);
  font-size: 12px;
  line-height: 1.6;
}

.share-notice svg {
  flex: none;
  margin-top: 2px;
}

@media (max-width: 640px) {
  .share-grid {
    grid-template-columns: repeat(auto-fill, minmax(136px, 1fr));
  }

  .share-option-row {
    flex-direction: column;
    gap: 6px;
  }

  .share-option-label {
    padding-top: 0;
  }
}
</style>
