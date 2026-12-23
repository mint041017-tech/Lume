<script setup lang="ts">
import { computed, onMounted, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import Icon from "./Icon.vue";
import Modal from "./Modal.vue";

interface P2PSource {
  id: string;
  name: string;
  kind: string;
}

const props = withDefaults(defineProps<{ busy?: boolean }>(), { busy: false });
const emit = defineEmits<{
  close: [];
  start: [sourceId: string, options: { width: number; height: number; fps: number; bitrate: number }];
}>();

const QUALITY_PRESETS = [
  { key: "1080", label: "1080p", hint: "1920×1080", width: 1920, height: 1080, bitrate: 6_000_000 },
  { key: "720", label: "720p", hint: "1280×720", width: 1280, height: 720, bitrate: 3_500_000 },
  { key: "540", label: "540p", hint: "960×540", width: 960, height: 540, bitrate: 2_000_000 },
] as const;
const FPS_PRESETS = [60, 30, 15] as const;
const quality = ref<(typeof QUALITY_PRESETS)[number]["key"]>("1080");
const fps = ref<(typeof FPS_PRESETS)[number]>(30);

const sources = ref<P2PSource[]>([]);
const loading = ref(true);
const loadError = ref<string | null>(null);
const tab = ref<"display" | "window">("display");
const selectedId = ref<string | null>(null);
const previews = ref<Record<string, string | null>>({});
const previewLoading = ref<Record<string, boolean>>({});
let previewToken = 0;

const displays = computed(() => sources.value.filter((s) => s.kind === "display"));
const windows = computed(() => sources.value.filter((s) => s.kind === "window"));
const visibleSources = computed(() => (tab.value === "display" ? displays.value : windows.value));

function pickDefault() {
  if (selectedId.value && sources.value.some((s) => s.id === selectedId.value)) return;
  selectedId.value = displays.value[0]?.id ?? windows.value[0]?.id ?? null;
}

async function loadSources() {
  loading.value = true;
  loadError.value = null;
  previewToken += 1;
  previews.value = {};
  previewLoading.value = {};
  try {
    const list = await invoke<P2PSource[]>("p2p_sources");
    sources.value = list;
    pickDefault();
    if (tab.value === "display" && displays.value.length === 0 && windows.value.length > 0) {
      tab.value = "window";
    }
  } catch (error) {
    sources.value = [];
    loadError.value = typeof error === "string" ? error : "无法获取可共享的屏幕与窗口";
  } finally {
    loading.value = false;
  }
  if (!loadError.value) void loadPreviews();
}

async function loadPreviews() {
  const token = ++previewToken;
  const list = [...visibleSources.value];
  let cursor = 0;
  async function worker() {
    while (cursor < list.length) {
      const source = list[cursor++];
      if (token !== previewToken) return;
      if (previews.value[source.id] !== undefined) continue;
      previewLoading.value = { ...previewLoading.value, [source.id]: true };
      try {
        const data = await invoke<string | null>("p2p_preview", { sourceId: source.id });
        if (token !== previewToken) return;
        previews.value = { ...previews.value, [source.id]: data };
      } catch {
        if (token !== previewToken) return;
        previews.value = { ...previews.value, [source.id]: null };
      } finally {
        if (token === previewToken) {
          const next = { ...previewLoading.value };
          delete next[source.id];
          previewLoading.value = next;
        }
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(2, list.length) }, () => worker()),
  );
}

watch(tab, () => {
  void loadPreviews();
});

function submit() {
  if (!selectedId.value || props.busy || loading.value) return;
  const preset = QUALITY_PRESETS.find((item) => item.key === quality.value) ?? QUALITY_PRESETS[0];
  emit("start", selectedId.value, {
    width: preset.width,
    height: preset.height,
    fps: fps.value,
    bitrate: preset.bitrate,
  });
}

onMounted(() => {
  void loadSources();
});
</script>

<template>
  <Modal
    title="共享屏幕"
    subtitle="选择要共享的屏幕或应用窗口。作为声网分享不可用时的 P2P 直连兜底。"
    size="lg"
    @close="emit('close')"
  >
    <div class="p2p-picker">
      <div class="p2p-tabs" role="tablist" aria-label="共享来源类型">
        <button
          type="button"
          role="tab"
          class="p2p-tab"
          :class="{ active: tab === 'display' }"
          :aria-selected="tab === 'display'"
          @click="tab = 'display'"
        >
          <Icon name="monitor" :size="15" />
          <span>整个屏幕</span>
          <em>{{ displays.length }}</em>
        </button>
        <button
          type="button"
          role="tab"
          class="p2p-tab"
          :class="{ active: tab === 'window' }"
          :aria-selected="tab === 'window'"
          @click="tab = 'window'"
        >
          <Icon name="app-window" :size="15" />
          <span>应用窗口</span>
          <em>{{ windows.length }}</em>
        </button>
        <button
          v-if="!loading"
          type="button"
          class="icon-btn sm p2p-refresh"
          title="刷新来源列表"
          aria-label="刷新来源列表"
          @click="loadSources"
        >
          <Icon name="refresh" :size="15" />
        </button>
      </div>

      <div class="p2p-body" role="tabpanel">
        <div v-if="loading" class="p2p-state">
          <span class="spinner" aria-hidden="true"></span>
          <p>正在查找可共享的屏幕与窗口…</p>
        </div>
        <div v-else-if="loadError" class="p2p-state error">
          <Icon name="alert-triangle" :size="22" />
          <p>{{ loadError }}</p>
          <button type="button" class="btn btn-ghost btn-sm" @click="loadSources">
            <Icon name="refresh" :size="14" />
            重新获取
          </button>
        </div>
        <div v-else-if="visibleSources.length === 0" class="p2p-state">
          <Icon :name="tab === 'display' ? 'monitor' : 'app-window'" :size="22" />
          <p>{{ tab === "display" ? "没有可共享的屏幕" : "没有可共享的应用窗口" }}</p>
        </div>
        <div v-else class="p2p-grid" role="listbox" aria-label="共享来源">
          <button
            v-for="source in visibleSources"
            :key="source.id"
            type="button"
            role="option"
            class="p2p-item"
            :class="{ selected: selectedId === source.id }"
            :aria-selected="selectedId === source.id"
            :disabled="busy"
            @click="selectedId = source.id"
            @dblclick="selectedId = source.id; submit()"
          >
            <span class="p2p-thumb">
              <img v-if="previews[source.id]" :src="previews[source.id]!" alt="" draggable="false" />
              <span v-else-if="previewLoading[source.id]" class="p2p-thumb-loading">
                <span class="spinner sm" aria-hidden="true"></span>
              </span>
              <Icon
                v-else
                class="p2p-thumb-icon"
                :name="source.kind === 'window' ? 'app-window' : 'monitor'"
                :size="24"
              />
              <Icon v-if="selectedId === source.id" name="check" :size="14" class="p2p-check" />
            </span>
            <span class="p2p-item-name" :title="source.name">{{ source.name }}</span>
          </button>
        </div>
      </div>

      <div class="p2p-options">
        <div class="p2p-option-row">
          <span class="p2p-option-label">画质</span>
          <div class="p2p-option-group" role="group" aria-label="画质">
            <button
              v-for="preset in QUALITY_PRESETS"
              :key="preset.key"
              type="button"
              class="p2p-option-btn"
              :class="{ active: quality === preset.key }"
              :aria-pressed="quality === preset.key"
              :disabled="busy"
              @click="quality = preset.key"
            >
              <strong>{{ preset.label }}</strong>
              <span>{{ preset.hint }}</span>
            </button>
          </div>
        </div>
        <div class="p2p-option-row">
          <span class="p2p-option-label">帧率</span>
          <div class="p2p-option-group" role="group" aria-label="帧率">
            <button
              v-for="option in FPS_PRESETS"
              :key="option"
              type="button"
              class="p2p-option-btn fps"
              :class="{ active: fps === option }"
              :aria-pressed="fps === option"
              :disabled="busy"
              @click="fps = option"
            >
              <strong>{{ option }} fps</strong>
              <span>{{ option === 60 ? "更连贯" : option === 30 ? "均衡" : "更省流量" }}</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <button type="button" class="btn btn-ghost btn-sm" @click="emit('close')">取消</button>
      <button
        type="button"
        class="btn btn-primary btn-sm"
        :disabled="!selectedId || loading || busy"
        @click="submit"
      >
        <span v-if="busy" class="spinner sm" />
        <Icon v-else name="screen-share" :size="14" />
        {{ busy ? "正在开始…" : "开始分享" }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.p2p-picker {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-height: 0;
}

.p2p-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
}

.p2p-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-2);
  font-size: 12.5px;
  cursor: pointer;
}

.p2p-tab em {
  font-style: normal;
  font-size: 11px;
  color: var(--text-3);
}

.p2p-tab.active {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}

.p2p-refresh {
  margin-left: auto;
}

.p2p-body {
  min-height: 260px;
  max-height: 52vh;
  overflow: auto;
}

.p2p-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
  gap: 10px;
}

.p2p-item {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 7px;
  padding: 8px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  color: var(--text);
  text-align: left;
  font-size: 12.5px;
  cursor: pointer;
}

.p2p-item:hover {
  border-color: var(--border-strong);
  background: var(--surface-2);
}

.p2p-item.selected {
  border-color: var(--accent-border);
  background: var(--accent-soft);
}

.p2p-thumb {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 16 / 9;
  overflow: hidden;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  background: var(--surface-2);
  color: var(--accent);
}

.p2p-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.p2p-thumb-loading {
  display: inline-flex;
  color: var(--text-3);
}

.p2p-item-name {
  min-width: 0;
  padding: 0 2px 2px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.p2p-check {
  position: absolute;
  top: 6px;
  right: 6px;
  padding: 3px;
  border-radius: 999px;
  background: var(--accent);
  color: var(--accent-contrast);
}

.p2p-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 38px 16px;
  color: var(--text-3);
  text-align: center;
  font-size: 12.5px;
}

.p2p-state.error {
  color: var(--danger, #d93025);
}

.p2p-options {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px dashed var(--border);
}

.p2p-option-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.p2p-option-label {
  flex: none;
  width: 36px;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-2);
}

.p2p-option-group {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.p2p-option-btn {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface);
  color: var(--text-2);
  font-size: 12px;
  cursor: pointer;
}

.p2p-option-btn strong {
  font-weight: 700;
}

.p2p-option-btn span {
  font-size: 10.5px;
  color: var(--text-3);
}

.p2p-option-btn:hover {
  border-color: var(--border-strong);
}

.p2p-option-btn.active {
  border-color: var(--accent-border);
  background: var(--accent-soft);
  color: var(--accent);
}

.p2p-option-btn.active span {
  color: var(--accent);
  opacity: 0.8;
}
</style>
