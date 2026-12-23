<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { listScreenSources, screenShareErrorMessage, type ScreenSource } from "../../lib/screenShare";
import { registerModalLayer } from "../../lib/modalStack";
import Icon from "../Icon.vue";

const props = defineProps<{
  currentSourceId?: string | null;
  busy?: boolean;
  error?: string | null;
}>();

const emit = defineEmits<{
  (e: "close"): void;
  (e: "confirm", sourceId: string): void;
}>();

const sources = ref<ScreenSource[]>([]);
const loading = ref(true);
const loadError = ref<string | null>(null);
const query = ref("");
const selectedId = ref<string | null>(null);
const confirmOpen = ref(false);

function isWindow(source: ScreenSource): boolean {
  return source.kind === "window";
}
function isScreen(source: ScreenSource): boolean {
  return source.kind !== "window";
}

function sourceAppName(source: ScreenSource): string {
  return (source.appName ?? "").trim();
}

const filtered = computed<ScreenSource[]>(() => {
  const needle = query.value.trim().toLowerCase();
  if (!needle) return sources.value;
  return sources.value.filter((source) =>
    `${source.title} ${source.appName ?? ""}`.toLowerCase().includes(needle),
  );
});
const filteredScreens = computed(() => filtered.value.filter(isScreen));
const filteredWindows = computed(() => filtered.value.filter(isWindow));

const selectedSource = computed<ScreenSource | null>(
  () => sources.value.find((source) => source.id === selectedId.value) ?? null,
);
const canConfirm = computed(
  () => Boolean(selectedSource.value) && selectedId.value !== props.currentSourceId && !props.busy,
);
const hasSources = computed(() => sources.value.length > 0);

async function loadSources() {
  loading.value = true;
  loadError.value = null;
  try {
    sources.value = await listScreenSources();
  } catch (error) {
    loadError.value = screenShareErrorMessage(error);
  } finally {
    loading.value = false;
  }
}

function choose(source: ScreenSource) {
  if (props.busy) return;
  selectedId.value = source.id;
  confirmOpen.value = false;
}

function requestConfirm() {
  if (!canConfirm.value || !selectedSource.value) return;
  confirmOpen.value = true;
}

function confirmSwitch() {
  if (!selectedId.value || props.busy) return;
  confirmOpen.value = false;
  emit("confirm", selectedId.value);
}

function close() {
  if (props.busy) return;
  emit("close");
}

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  if (confirmOpen.value) {
    confirmOpen.value = false;
    return;
  }
  if (!props.busy) emit("close");
}

let releaseModal: (() => void) | null = null;

onMounted(() => {
  releaseModal = registerModalLayer();
  void loadSources();
  window.addEventListener("keydown", onKeydown);
});
onBeforeUnmount(() => {
  releaseModal?.();
  releaseModal = null;
  window.removeEventListener("keydown", onKeydown);
});
</script>

<template>
  <div class="switch-backdrop" @click.self="close">
    <section class="switch-dialog" role="dialog" aria-modal="true" aria-label="切换共享来源">
      <header class="switch-head">
        <div>
          <h2>切换共享来源</h2>
          <p>选择另一个屏幕或窗口来替换当前共享画面。</p>
        </div>
        <button type="button" class="switch-close icon-btn" aria-label="关闭" :disabled="busy" @click="close">
          <Icon name="x" :size="16" />
        </button>
      </header>

      <div class="switch-search">
        <Icon name="search" :size="14" />
        <input v-model="query" type="search" placeholder="搜索屏幕或窗口" aria-label="搜索共享来源" />
      </div>

      <div class="switch-body">
        <div v-if="loading" class="switch-empty">
          <span class="spinner sm" aria-hidden="true"></span>
          正在读取可共享的来源…
        </div>
        <div v-else-if="loadError" class="switch-empty err">
          <span>{{ loadError }}</span>
          <button type="button" class="switch-retry" @click="loadSources">重试</button>
        </div>
        <template v-else-if="hasSources">
          <template v-if="filteredScreens.length">
            <h3>屏幕</h3>
            <div class="switch-list">
              <button
                v-for="source in filteredScreens"
                :key="source.id"
                type="button"
                class="switch-source"
                :class="{ 'is-selected': source.id === selectedId }"
                :aria-pressed="source.id === selectedId"
                :disabled="busy"
                @click="choose(source)"
              >
                <span class="switch-source-icon"><Icon name="monitor" :size="16" /></span>
                <span class="switch-source-main">
                  <strong>{{ source.title }}</strong>
                  <small>
                    屏幕
                    <template v-if="source.width && source.height"> · {{ source.width }}×{{ source.height }}</template>
                    <template v-if="source.id === currentSourceId"> · 当前来源</template>
                  </small>
                </span>
                <Icon v-if="source.id === selectedId" name="check" :size="16" />
              </button>
            </div>
          </template>

          <template v-if="filteredWindows.length">
            <h3>应用窗口</h3>
            <div class="switch-list">
              <button
                v-for="source in filteredWindows"
                :key="source.id"
                type="button"
                class="switch-source"
                :class="{ 'is-selected': source.id === selectedId }"
                :aria-pressed="source.id === selectedId"
                :disabled="busy"
                @click="choose(source)"
              >
                <span class="switch-source-icon"><Icon name="app-window" :size="16" /></span>
                <span class="switch-source-main">
                  <strong>{{ source.title }}</strong>
                  <small>
                    {{ sourceAppName(source) || "窗口" }}
                    <template v-if="source.id === currentSourceId"> · 当前来源</template>
                  </small>
                </span>
                <Icon v-if="source.id === selectedId" name="check" :size="16" />
              </button>
            </div>
          </template>

          <p v-if="!filteredScreens.length && !filteredWindows.length" class="switch-empty">
            没有找到匹配的来源
          </p>
        </template>
        <p v-else class="switch-empty">没有可切换的屏幕或窗口</p>
      </div>

      <p v-if="error" class="switch-error" role="alert">{{ error }}</p>

      <footer class="switch-foot">
        <span class="switch-hint">切换成功前，当前共享会继续保持，不会中断。</span>
        <button type="button" class="switch-cancel" :disabled="busy" @click="close">取消</button>
        <button type="button" class="switch-next" :disabled="!canConfirm" @click="requestConfirm">
          <span v-if="busy" class="spinner sm" aria-hidden="true"></span>
          切换来源
        </button>
      </footer>

      <div v-if="confirmOpen" class="switch-confirm-wrap">
        <div class="switch-confirm" role="alertdialog" aria-modal="true" aria-label="确认切换来源">
          <span class="switch-confirm-mark"><Icon name="alert-triangle" :size="20" /></span>
          <h3>切换来源将中断当前共享画面，确认切换？</h3>
          <p class="switch-confirm-desc">
            将切换到「{{ selectedSource?.title }}」。观看者的画面会短暂中断后切换到新来源。
          </p>
          <div class="switch-confirm-actions">
            <button type="button" class="switch-cancel" :disabled="busy" @click="confirmOpen = false">
              取消
            </button>
            <button type="button" class="switch-next" :disabled="busy" @click="confirmSwitch">
              确认切换
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.switch-backdrop {
  position: fixed;
  inset: 0;
  z-index: 390;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--scrim);
}

.switch-dialog {
  position: relative;
  display: flex;
  flex-direction: column;
  width: min(640px, 100%);
  max-height: min(80vh, 720px);
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 16px;
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-lg);
}

.switch-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px 10px;
}

.switch-head h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
}

.switch-head p {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: var(--text-2);
}

.switch-close {
  flex: none;
}

.switch-search {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 18px 10px;
  padding: 0 10px;
  height: 34px;
  border: 1px solid var(--border);
  border-radius: 9px;
  background: var(--surface-2);
  color: var(--text-3);
}

.switch-search input {
  flex: 1;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text);
  font-size: 13px;
}

.switch-body {
  flex: 1 1 auto;
  min-height: 180px;
  overflow-y: auto;
  padding: 0 18px 10px;
}

.switch-body h3 {
  margin: 10px 0 6px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.03em;
  color: var(--text-3);
}

.switch-list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.switch-source {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 8px 9px;
  border: 1px solid var(--border);
  border-radius: 10px;
  background: var(--surface);
  color: var(--text);
  text-align: left;
  cursor: pointer;
}

.switch-source:hover:not(:disabled) {
  background: var(--surface-hover);
}

.switch-source.is-selected {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}

.switch-source:disabled {
  opacity: 0.6;
  cursor: default;
}

.switch-source-icon {
  display: grid;
  place-items: center;
  flex: none;
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--text-2);
}

.switch-source-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  flex: 1;
}

.switch-source-main strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
  font-weight: 600;
}

.switch-source-main small {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  color: var(--text-3);
}

.switch-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 32px 0;
  font-size: 12.5px;
  color: var(--text-3);
}

.switch-empty.err {
  color: var(--danger);
}

.switch-retry {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  padding: 2px 8px;
  font-size: 12px;
  cursor: pointer;
}

.switch-error {
  margin: 0 18px 8px;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--surface-2);
  color: var(--danger);
  font-size: 12px;
}

.switch-foot {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px 14px;
  border-top: 1px solid var(--border);
}

.switch-hint {
  flex: 1;
  min-width: 0;
  font-size: 11.5px;
  color: var(--text-3);
}

.switch-cancel,
.switch-next {
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 550;
  cursor: pointer;
}

.switch-cancel {
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
}

.switch-next {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid var(--accent);
  background: var(--accent);
  color: var(--accent-contrast);
}

.switch-next:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.switch-confirm-wrap {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--scrim-soft);
}

.switch-confirm {
  width: min(400px, 100%);
  padding: 18px 20px 16px;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--shadow-lg);
  text-align: center;
}

.switch-confirm-mark {
  display: inline-grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border-radius: 50%;
  background: var(--surface-2);
  color: var(--text);
}

.switch-confirm h3 {
  margin: 10px 0 6px;
  font-size: 14.5px;
  font-weight: 650;
}

.switch-confirm-desc {
  margin: 0;
  font-size: 12.5px;
  color: var(--text-2);
}

.switch-confirm-actions {
  display: flex;
  justify-content: center;
  gap: 8px;
  margin-top: 14px;
}

@media (max-width: 640px) {
  .switch-list {
    grid-template-columns: 1fr;
  }
}
</style>
