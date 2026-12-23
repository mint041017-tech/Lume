<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { getCurrentWindow } from "@tauri-apps/api/window";
import ScreenView from "../ScreenView.vue";
import Icon from "../Icon.vue";
import type { StageShare } from "./types";
import {
  screenMetrics,
  shareBusy,
  remoteShares,
  applyViewerOrientation,
  applyImmersiveFullscreen,
  isAndroidRuntime,
  pauseScreenShare,
  resumeScreenShare,
  stopScreenShare,
  setRemoteQuality,
  setSnapshotAllowed,
  snapshotScreenView,
  snapshotReveal,
  screenShareErrorMessage,
  type ScreenQuality,
  type ScreenViewMetrics,
} from "../../lib/screenShare";

const props = defineProps<{
  shares: StageShare[];
  suspended?: boolean;
  micMuted?: boolean;
  speakerMuted?: boolean;
  voiceJoined?: boolean;
  pipSupported?: boolean;
  pipActive?: boolean;
}>();

const emit = defineEmits<{
  (e: "toast", message: string, tone?: "ok" | "bad"): void;
  (e: "switch-source"): void;
  (e: "toggle-mute"): void;
  (e: "toggle-speaker-mute"): void;
  (e: "toggle-pip"): void;
}>();

const activeKey = ref<string | null>(null);
const viewMode = ref<"single" | "gallery">("single");
const fullscreen = ref(false);
const fullscreenPrevMode = ref<"single" | "gallery">("single");
const barVisible = ref(true);
const metricsExpanded = ref(false);
const moreOpen = ref(false);
const moreWrap = ref<HTMLElement | null>(null);
const singleViewRef = ref<InstanceType<typeof ScreenView> | null>(null);
const zoomState = ref({ zoom: 1, panX: 0, panY: 0 });
const snapshotNotice = ref<{ path: string; at: number; label: string } | null>(null);
const lastSnapshotPath = ref<string | null>(null);
const snapshotBusy = ref<string | null>(null);
const qualityChoice = ref<Record<number, ScreenQuality>>({});
const autoLowSeen = ref<Record<string, boolean>>({});
/** 任何会让原生视频叠加层遮住 HTML 浮层的情况（父级菜单/弹窗，或本组件的“更多”菜单）。 */
const screenSuspended = computed(() => Boolean(props.suspended) || moreOpen.value);

const activeShare = computed<StageShare | null>(
  () => props.shares.find((share) => share.key === activeKey.value) ?? props.shares[0] ?? null,
);
const activeSourceTitle = computed(() => {
  const share = activeShare.value;
  if (!share) return "";
  const kind = share.kind === "window" ? "窗口" : "屏幕";
  const title = share.sourceTitle?.trim();
  return title ? `${kind} · ${title}` : kind;
});
const localShareItem = computed<StageShare | null>(
  () => props.shares.find((share) => share.key === "local") ?? null,
);
const hasLocal = computed(() => Boolean(localShareItem.value));
const showGallery = computed(
  () => viewMode.value === "gallery" && !fullscreen.value && props.shares.length > 1,
);
const galleryCols = computed(() => (props.shares.length > 4 ? 3 : 2));

function metricFor(share: StageShare | null): ScreenViewMetrics | null {
  if (!share) return null;
  const payload = screenMetrics.value;
  if (!payload) return null;
  if (share.self) return payload.views.find((view) => view.local || view.uid == null) ?? null;
  if (share.uid == null) return null;
  return payload.views.find((view) => !view.local && view.uid === share.uid) ?? null;
}

function aspectFor(share: StageShare): number | null {
  const metric = metricFor(share);
  if (metric && metric.width > 0 && metric.height > 0) return metric.width / metric.height;
  if (share.width && share.height) return share.width / share.height;
  return null;
}

const activeMetric = computed<ScreenViewMetrics | null>(() => metricFor(activeShare.value));
const activeAspect = computed<number | null>(() =>
  activeShare.value ? aspectFor(activeShare.value) : null,
);
const activeQuality = computed<ScreenQuality>(() => {
  const share = activeShare.value;
  if (!share) return "high";
  const choice = !share.self && share.uid != null ? qualityChoice.value[share.uid] : undefined;
  return choice ?? activeMetric.value?.quality ?? "high";
});
const activeAutoLow = computed(() => {
  if (!activeMetric.value?.autoLow) return false;
  const share = activeShare.value;
  if (share && !share.self && share.uid != null && qualityChoice.value[share.uid]) return false;
  return true;
});

const localAudioLabel = computed(() => {
  const share = localShareItem.value;
  if (!share) return "未共享声音";
  if (share.audioMode === "app") return share.audioActive === false ? "应用声音已关闭" : "应用声音";
  if (share.audioMode === "system") {
    return share.audioActive === false ? "系统声音已关闭" : "系统声音";
  }
  return "未共享声音";
});
const localAudioTitle = computed(() => {
  const share = localShareItem.value;
  if (!share) return "";
  if (share.audioMode === "system") return "正在共享电脑正在播放的声音";
  if (share.audioMode === "app") return "正在共享所选应用的声音";
  return "本次共享未共享声音，仅共享画面";
});

function fmtResolution(metric: ScreenViewMetrics | null): string {
  if (!metric || !metric.width || !metric.height) return "—";
  return `${metric.width}×${metric.height}`;
}
function fmtFps(metric: ScreenViewMetrics | null): string {
  return metric && metric.fps > 0 ? `${Math.round(metric.fps)} fps` : "— fps";
}
function fmtBitrate(metric: ScreenViewMetrics | null): string {
  const kbps = metric?.bitrateKbps ?? 0;
  if (!kbps) return "— kbps";
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${Math.round(kbps)} kbps`;
}
function fmtRtt(metric: ScreenViewMetrics | null): string {
  return metric && metric.rttMs != null ? `${Math.round(metric.rttMs)} ms` : "—";
}
function fmtLoss(metric: ScreenViewMetrics | null): string {
  return metric && metric.lossRate != null ? `${metric.lossRate.toFixed(1)}%` : "—";
}
const metricCompact = computed(() => {
  const metric = activeMetric.value;
  if (!metric) return "指标 —";
  return `${fmtResolution(metric)} · ${fmtFps(metric)} · ${fmtBitrate(metric)}`;
});

/* ------------------------------------------------------------------ */
/* Share selection / view mode                                         */
/* ------------------------------------------------------------------ */

function selectShare(key: string) {
  activeKey.value = key;
  if (viewMode.value === "gallery" && !fullscreen.value) viewMode.value = "single";
  moreOpen.value = false;
}

function focusShare(key: string) {
  selectShare(key);
}

function setViewMode(mode: "single" | "gallery") {
  if (mode === "gallery" && props.shares.length < 2) return;
  viewMode.value = mode;
  moreOpen.value = false;
}

watch(
  () => props.shares.map((share) => share.key),
  (keys, oldKeys) => {
    const old = oldKeys ?? [];
    const removed = old.filter((key) => !keys.includes(key));
    const added = keys.filter((key) => !old.includes(key));
    const prevActive = activeKey.value;

    if (!keys.length) {
      activeKey.value = null;
      if (fullscreen.value) exitFullscreen();
      viewMode.value = "single";
      metricsExpanded.value = false;
      snapshotNotice.value = null;
      zoomState.value = { zoom: 1, panX: 0, panY: 0 };
      return;
    }

    if (!activeKey.value || !keys.includes(activeKey.value)) {
      const candidate = props.shares.find((share) => !share.paused) ?? props.shares[0];
      activeKey.value = candidate?.key ?? keys[0] ?? null;
    } else if (added.includes("local") && prevActive !== "local") {
      // Just started sharing myself: focus the local preview.
      activeKey.value = "local";
    }

    if (removed.length) {
      const prevWasRemote =
        prevActive != null && prevActive !== "local" && removed.includes(prevActive);
      const hasRemoteNow = keys.some((key) => key !== "local");
      // When the last remote share goes away, VoiceStage's own watcher owns the
      // "分享已结束" toast (it also covers the unmount race). Here we only toast
      // when the focused share disappeared but other shares remain.
      if (prevWasRemote && hasRemoteNow) {
        emit("toast", "分享已结束", "ok");
      }
    }
  },
  { immediate: true },
);

watch(activeKey, () => {
  zoomState.value = { zoom: 1, panX: 0, panY: 0 };
  snapshotNotice.value = null;
  moreOpen.value = false;
});

watch(screenMetrics, (payload) => {
  if (!payload) return;
  // Clear optimistic quality choices once metrics catch up (or auto-low wins).
  const nextChoices = { ...qualityChoice.value };
  let choicesChanged = false;
  for (const view of payload.views) {
    if (view.uid == null) continue;
    const choice = nextChoices[view.uid];
    if (choice && (view.quality === choice || view.autoLow)) {
      delete nextChoices[view.uid];
      choicesChanged = true;
    }
  }
  if (choicesChanged) qualityChoice.value = nextChoices;

  // One gentle toast per auto-downgrade episode (per view).
  const prevSeen = autoLowSeen.value;
  const nextSeen = { ...prevSeen };
  let newlyLow = false;
  for (const view of payload.views) {
    const key = view.local ? "local" : `remote-${view.uid}`;
    const now = Boolean(view.autoLow);
    if (now && !prevSeen[key]) newlyLow = true;
    nextSeen[key] = now;
  }
  autoLowSeen.value = nextSeen;
  if (newlyLow) emit("toast", "网络较差，已自动切换为流畅画质", "ok");
});

async function chooseQuality(quality: ScreenQuality) {
  const share = activeShare.value;
  if (!share || share.self || share.uid == null) return;
  try {
    await setRemoteQuality(share.uid, quality);
    qualityChoice.value = { ...qualityChoice.value, [share.uid]: quality };
  } catch (error) {
    emit("toast", screenShareErrorMessage(error), "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Local share controls                                                */
/* ------------------------------------------------------------------ */

async function onTogglePause() {
  const share = localShareItem.value;
  if (!share || shareBusy.value) return;
  try {
    if (share.paused) {
      await resumeScreenShare();
      emit("toast", "已恢复共享", "ok");
    } else {
      await pauseScreenShare();
      emit("toast", "已暂停共享", "ok");
    }
  } catch (error) {
    emit("toast", screenShareErrorMessage(error), "bad");
  }
}

function onSwitchSource() {
  const share = localShareItem.value;
  if (!share || shareBusy.value || share.paused || share.switching) return;
  moreOpen.value = false;
  emit("switch-source");
}

async function onStopLocal() {
  if (shareBusy.value) return;
  moreOpen.value = false;
  await stopScreenShare();
  emit("toast", "已停止屏幕共享", "ok");
}

async function onToggleAllowSnapshot(event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  try {
    await setSnapshotAllowed(checked);
    emit("toast", checked ? "已允许观看者截图" : "已关闭观看者截图", "ok");
  } catch (error) {
    emit("toast", screenShareErrorMessage(error), "bad");
  }
}

/* ------------------------------------------------------------------ */
/* Fullscreen                                                          */
/* ------------------------------------------------------------------ */

let hideTimer: number | null = null;

function clearHideTimer() {
  if (hideTimer !== null) {
    window.clearTimeout(hideTimer);
    hideTimer = null;
  }
}

function scheduleBarHide() {
  clearHideTimer();
  if (!fullscreen.value) return;
  hideTimer = window.setTimeout(() => {
    hideTimer = null;
    if (!fullscreen.value) return;
    if (moreOpen.value) {
      scheduleBarHide();
      return;
    }
    barVisible.value = false;
  }, 3000);
}

function setNativeFullscreen(on: boolean) {
  // Android 走原生沉浸式全屏（隐藏系统栏并去掉根布局的安全区留白）；
  // 桌面端把窗口切换为真正的 OS 全屏。
  if (isAndroidRuntime()) {
    void applyImmersiveFullscreen(on);
    return;
  }
  try {
    void getCurrentWindow()
      .setFullscreen(on)
      .catch(() => {});
  } catch {
    // 非 Tauri 环境（纯浏览器预览）忽略。
  }
}

function enterFullscreen() {
  if (!activeShare.value) return;
  fullscreenPrevMode.value = viewMode.value;
  viewMode.value = "single";
  fullscreen.value = true;
  barVisible.value = true;
  moreOpen.value = false;
  setNativeFullscreen(true);
  if (isAndroidRuntime()) void applyViewerOrientation("landscape");
  scheduleBarHide();
}

function exitFullscreen() {
  if (!fullscreen.value) return;
  fullscreen.value = false;
  viewMode.value =
    fullscreenPrevMode.value === "gallery" && props.shares.length > 1 ? "gallery" : "single";
  barVisible.value = true;
  moreOpen.value = false;
  setNativeFullscreen(false);
  if (isAndroidRuntime()) {
    void applyViewerOrientation("auto");
  }
  clearHideTimer();
}

function toggleFullscreen() {
  if (fullscreen.value) exitFullscreen();
  else enterFullscreen();
}

function onRootPointerMove(event: PointerEvent) {
  if (!fullscreen.value || event.pointerType !== "mouse") return;
  if (!barVisible.value) barVisible.value = true;
  scheduleBarHide();
}

/** Android 全屏下单击画面切换操作栏显隐；桌面端仍用鼠标移动唤出。 */
function onStageTap(pointerType: string) {
  if (!fullscreen.value || pointerType === "mouse") return;
  if (barVisible.value) {
    clearHideTimer();
    barVisible.value = false;
    moreOpen.value = false;
  } else {
    barVisible.value = true;
    scheduleBarHide();
  }
}

// 全屏 / 操作栏显隐会改变 HUD 的可见性与位置，立即重新同步原生视频的挖洞区域，
// 避免 HUD 出现后被原生画面盖住。
watch(
  () => [fullscreen.value, barVisible.value, showGallery.value] as const,
  () => {
    void nextTick(() => {
      singleViewRef.value?.refresh();
    });
  },
);

function onKeydown(event: KeyboardEvent) {
  if (event.key !== "Escape") return;
  if (moreOpen.value) {
    moreOpen.value = false;
    return;
  }
  if (props.suspended) return;
  if (zoomState.value.zoom > 1.001) {
    singleViewRef.value?.resetZoom();
    event.preventDefault();
    return;
  }
  if (fullscreen.value) {
    exitFullscreen();
    event.preventDefault();
  }
}

function onDocPointerDown(event: PointerEvent) {
  if (!moreOpen.value) return;
  const target = event.target as Node | null;
  if (target && moreWrap.value && !moreWrap.value.contains(target)) moreOpen.value = false;
}

/* ------------------------------------------------------------------ */
/* Zoom                                                                */
/* ------------------------------------------------------------------ */

function onZoomChange(state: { zoom: number; panX: number; panY: number }) {
  zoomState.value = state;
}

function resetZoomAction() {
  singleViewRef.value?.resetZoom();
}

/* ------------------------------------------------------------------ */
/* Snapshot                                                            */
/* ------------------------------------------------------------------ */

function canSnapshot(share: StageShare | null): boolean {
  if (!share) return false;
  if (share.self) return true;
  return share.allowSnapshot !== false;
}

function captureActive() {
  if (activeShare.value) void captureShare(activeShare.value);
}

let snapshotTimer: number | null = null;

function clearSnapshotTimer() {
  if (snapshotTimer !== null) {
    window.clearTimeout(snapshotTimer);
    snapshotTimer = null;
  }
}

async function captureShare(share: StageShare) {
  if (snapshotBusy.value) return;
  snapshotBusy.value = share.viewId;
  try {
    const result = await snapshotScreenView(share.viewId, share.label);
    snapshotNotice.value = { path: result.path, at: result.at ?? Date.now(), label: share.label };
    lastSnapshotPath.value = result.path;
    clearSnapshotTimer();
    snapshotTimer = window.setTimeout(() => {
      snapshotNotice.value = null;
      snapshotTimer = null;
    }, 15000);
    emit("toast", `截图已保存：${result.path}`, "ok");
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === "screen_snapshot_forbidden") {
      if (!share.self && share.uid != null && remoteShares.value[share.uid]) {
        remoteShares.value = {
          ...remoteShares.value,
          [share.uid]: { ...remoteShares.value[share.uid], allowSnapshot: false },
        };
      }
      emit("toast", "分享者已关闭截图", "bad");
    } else {
      emit("toast", screenShareErrorMessage(error), "bad");
    }
  } finally {
    snapshotBusy.value = null;
  }
}

async function revealSnapshot(path: string) {
  try {
    await snapshotReveal(path);
  } catch (error) {
    emit("toast", screenShareErrorMessage(error), "bad");
  }
}

function revealLastSnapshot() {
  if (lastSnapshotPath.value) void revealSnapshot(lastSnapshotPath.value);
}

onMounted(() => {
  window.addEventListener("keydown", onKeydown);
  document.addEventListener("pointerdown", onDocPointerDown, true);
});

onBeforeUnmount(() => {
  clearHideTimer();
  clearSnapshotTimer();
  window.removeEventListener("keydown", onKeydown);
  document.removeEventListener("pointerdown", onDocPointerDown, true);
  if (fullscreen.value) setNativeFullscreen(false);
  if (isAndroidRuntime()) void applyViewerOrientation("auto");
});
</script>

<template>
  <Teleport to="body" :disabled="!fullscreen">
  <section
    v-if="activeShare"
    class="share-stage"
    :class="{ 'is-fullscreen': fullscreen }"
    @pointermove="onRootPointerMove"
  >
    <div class="share-chrome" :class="{ 'is-idle': fullscreen && !barVisible }">
      <div class="share-topbar">
        <div class="share-tb-left">
          <button
            v-if="fullscreen"
            type="button"
            class="share-btn"
            title="退出全屏 (Esc)"
            @click="exitFullscreen"
          >
            <Icon name="minimize-2" :size="14" />
            退出全屏
          </button>
          <span
            class="share-status"
            :class="{ 'is-paused': activeShare.paused, 'is-switching': activeShare.switching }"
          >
            <template v-if="activeShare.paused">
              <Icon name="pause" :size="12" />
              已暂停
            </template>
            <template v-else-if="activeShare.switching">
              <span class="spinner sm" aria-hidden="true"></span>
              正在切换来源…
            </template>
            <template v-else>
              <span class="share-live-dot" aria-hidden="true"></span>
              共享中
            </template>
          </span>
          <strong class="share-sharer" :title="activeShare.label">{{ activeShare.label }}</strong>
          <span v-if="!activeShare.self" class="share-source" :title="activeSourceTitle">
            {{ activeSourceTitle }}
          </span>
        </div>

        <div class="share-tb-right">
          <div v-if="props.shares.length > 1" class="share-switcher" role="group" aria-label="切换分享者">
            <button
              v-for="share in props.shares"
              :key="share.key"
              type="button"
              class="share-switch-chip"
              :class="{ 'is-on': share.key === activeShare.key }"
              :aria-pressed="share.key === activeShare.key"
              :title="share.label"
              @click="selectShare(share.key)"
            >
              {{ share.label }}<span v-if="share.paused" class="share-chip-pause"> 已暂停</span>
            </button>
          </div>

          <div v-if="zoomState.zoom > 1.001" class="share-zoom-hud">
            <span>{{ zoomState.zoom.toFixed(1) }}×</span>
            <button type="button" class="share-zoom-reset" @click="resetZoomAction">复位</button>
          </div>

          <div ref="moreWrap" class="share-more-wrap">
            <button
              type="button"
              class="share-btn icon share-more-trigger"
              title="更多"
              aria-label="更多"
              aria-haspopup="menu"
              :aria-expanded="moreOpen"
              @click="moreOpen = !moreOpen"
            >
              <Icon name="more-vertical" :size="16" />
            </button>
            <div v-if="moreOpen" class="share-more-menu" role="menu">
              <button
                v-if="canSnapshot(activeShare)"
                type="button"
                class="share-menu-item"
                role="menuitem"
                :disabled="snapshotBusy === activeShare.viewId"
                @click="moreOpen = false; captureActive()"
              >
                保存截图
              </button>
              <button
                v-if="fullscreen && lastSnapshotPath"
                type="button"
                class="share-menu-item"
                role="menuitem"
                @click="moreOpen = false; revealLastSnapshot()"
              >
                打开截图位置
              </button>
              <template v-if="!activeShare.self">
                <div class="share-menu-sep"></div>
                <button
                  type="button"
                  class="share-menu-item"
                  role="menuitem"
                  :disabled="activeQuality === 'high'"
                  @click="moreOpen = false; chooseQuality('high')"
                >
                  画质：清晰
                </button>
                <button
                  type="button"
                  class="share-menu-item"
                  role="menuitem"
                  :disabled="activeQuality === 'low'"
                  @click="moreOpen = false; chooseQuality('low')"
                >
                  画质：流畅{{ activeAutoLow ? "（自动）" : "" }}
                </button>
              </template>
              <button
                v-if="props.shares.length > 1"
                type="button"
                class="share-menu-item"
                role="menuitem"
                @click="moreOpen = false; setViewMode(viewMode === 'gallery' ? 'single' : 'gallery')"
              >
                {{ viewMode === "gallery" ? "切换为单路" : "切换为画廊" }}
              </button>
              <button
                type="button"
                class="share-menu-item"
                :disabled="zoomState.zoom <= 1.001"
                role="menuitem"
                @click="moreOpen = false; resetZoomAction()"
              >
                重置缩放
              </button>
              <button
                type="button"
                class="share-menu-item"
                role="menuitem"
                @click="moreOpen = false; metricsExpanded = !metricsExpanded"
              >
                {{ metricsExpanded ? "隐藏指标详情" : `显示指标详情（${metricCompact}）` }}
              </button>
              <template v-if="hasLocal">
                <div class="share-menu-sep"></div>
                <div class="share-menu-note" :title="localAudioTitle">声音：{{ localAudioLabel }}</div>
                <button
                  type="button"
                  class="share-menu-item"
                  :disabled="shareBusy"
                  role="menuitem"
                  @click="moreOpen = false; onTogglePause()"
                >
                  {{ localShareItem?.paused ? "继续共享" : "暂停共享" }}
                </button>
                <button
                  type="button"
                  class="share-menu-item"
                  :disabled="shareBusy || localShareItem?.paused || localShareItem?.switching"
                  role="menuitem"
                  @click="onSwitchSource"
                >
                  切换来源…
                </button>
                <button
                  type="button"
                  class="share-menu-item"
                  :disabled="shareBusy"
                  role="menuitem"
                  @click="moreOpen = false; onStopLocal()"
                >
                  停止共享
                </button>
                <div class="share-menu-sep"></div>
                <label class="share-menu-check">
                  <input
                    type="checkbox"
                    :checked="localShareItem?.allowSnapshot"
                    @change="onToggleAllowSnapshot"
                  />
                  允许观看者截图
                </label>
              </template>
            </div>
          </div>
        </div>
      </div>

      <div v-if="activeAutoLow" class="share-alert" role="status">
        <Icon name="wifi-off" :size="14" />
        <span>网络较差，已自动切换为流畅画质</span>
        <button v-if="!activeShare.self" type="button" class="share-linkbtn" @click="chooseQuality('high')">
          切回清晰
        </button>
      </div>

      <div v-if="metricsExpanded" class="share-metrics">
        <div v-if="activeMetric" class="share-metrics-grid">
          <div class="share-metric"><span>分辨率</span><strong>{{ fmtResolution(activeMetric) }}</strong></div>
          <div class="share-metric"><span>帧率</span><strong>{{ fmtFps(activeMetric) }}</strong></div>
          <div class="share-metric"><span>码率</span><strong>{{ fmtBitrate(activeMetric) }}</strong></div>
          <div class="share-metric"><span>RTT</span><strong>{{ fmtRtt(activeMetric) }}</strong></div>
          <div class="share-metric"><span>丢包</span><strong>{{ fmtLoss(activeMetric) }}</strong></div>
          <div class="share-metric">
            <span>质量档</span>
            <strong>{{ activeQuality === "low" ? "流畅" : "清晰" }}{{ activeAutoLow ? "（自动）" : "" }}</strong>
          </div>
          <div class="share-metric"><span>自动降级</span><strong>{{ activeMetric.autoLow ? "是" : "否" }}</strong></div>
        </div>
        <div v-else class="share-metrics-empty">暂无指标数据，共享就绪后约 1 秒内出现</div>
      </div>

      <div v-if="snapshotNotice && !fullscreen" class="share-snap-notice" role="status">
        <Icon name="image" :size="14" />
        <span class="share-snap-text">
          截图已保存：
          <span class="share-snap-path" :title="snapshotNotice.path">{{ snapshotNotice.path }}</span>
        </span>
        <button type="button" class="share-btn" @click="revealSnapshot(snapshotNotice.path)">打开位置</button>
        <button type="button" class="share-btn icon" title="关闭" @click="snapshotNotice = null">
          <Icon name="x" :size="14" />
        </button>
      </div>
    </div>

    <div class="share-body" :class="{ 'is-fullscreen-body': fullscreen }">
      <div v-if="showGallery" class="share-gallery" :class="{ 'cols-3': galleryCols === 3 }">
        <div
          v-for="share in props.shares"
          :key="share.key"
          class="share-tile"
          :class="{ 'is-active': share.key === activeShare.key }"
          role="button"
          tabindex="0"
          :aria-label="`聚焦 ${share.label} 的共享`"
          @click="focusShare(share.key)"
          @keydown.enter="focusShare(share.key)"
        >
          <div class="share-tile-head">
            <span v-if="!share.paused" class="share-live-dot" aria-hidden="true"></span>
            <Icon v-else name="pause" :size="11" />
            <strong class="share-tile-name" :title="share.label">{{ share.label }}</strong>
            <span class="share-tile-kind">{{ share.kind === "window" ? "窗口" : "屏幕" }}</span>
            <span v-if="share.paused" class="share-mini-pill">已暂停</span>
            <span v-if="share.switching" class="share-mini-pill">切换中</span>
            <span v-if="share.self" class="share-mini-pill">我的共享</span>
            <span class="share-tile-spacer"></span>
            <span class="share-tile-focus">聚焦</span>
          </div>
          <div class="share-tile-canvas">
            <ScreenView
              :key="share.viewId"
              :view-id="share.viewId"
              :uid="share.uid"
              :stream-type="share.kind"
              :label="share.label"
              :active="true"
              :ready="share.ready"
              :paused="share.paused"
              :switching="share.switching"
              :suspended="screenSuspended"
              :zoomable="false"
              :gallery="true"
              :aspect="aspectFor(share)"
            />
          </div>
        </div>
      </div>

      <div v-else class="share-single">
        <div class="share-canvas">
          <ScreenView
            v-if="activeShare"
            ref="singleViewRef"
            :key="activeShare.viewId"
            :view-id="activeShare.viewId"
            :uid="activeShare.uid"
            :stream-type="activeShare.kind"
            :label="activeShare.label"
            :active="true"
            :ready="activeShare.ready"
            :paused="activeShare.paused"
            :switching="activeShare.switching"
            :suspended="screenSuspended"
            :zoomable="true"
            :fullscreen="fullscreen"
            :aspect="activeAspect"
            @zoom-change="onZoomChange"
            @tap="onStageTap"
          />
        </div>
      </div>

      <!-- 画面内悬浮快捷控制：麦克风 / 扬声器 / 画中画 / 全屏 -->
      <div class="share-hud" data-screen-hole :class="{ 'is-idle': fullscreen && !barVisible }">
        <template v-if="props.voiceJoined">
          <button
            type="button"
            class="share-btn hud-btn"
            :class="{ 'is-off': props.micMuted }"
            :title="props.micMuted ? '解除静音' : '麦克风静音'"
            :aria-label="props.micMuted ? '解除静音' : '麦克风静音'"
            :aria-pressed="Boolean(props.micMuted)"
            @click="emit('toggle-mute')"
          >
            <Icon :name="props.micMuted ? 'mic-off' : 'mic'" :size="16" />
            <span class="hud-label">{{ props.micMuted ? "已静音" : "麦克风" }}</span>
          </button>
          <button
            type="button"
            class="share-btn hud-btn"
            :class="{ 'is-off': props.speakerMuted }"
            :title="props.speakerMuted ? '打开扬声器' : '扬声器静音'"
            :aria-label="props.speakerMuted ? '打开扬声器' : '扬声器静音'"
            :aria-pressed="Boolean(props.speakerMuted)"
            @click="emit('toggle-speaker-mute')"
          >
            <Icon :name="props.speakerMuted ? 'volume-x' : 'volume-2'" :size="16" />
            <span class="hud-label">{{ props.speakerMuted ? "已静音" : "扬声器" }}</span>
          </button>
        </template>
        <button
          v-if="props.pipSupported"
          type="button"
          class="share-btn hud-btn"
          :class="{ 'is-on': props.pipActive }"
          :title="props.pipActive ? '关闭画中画' : '弹出画中画'"
          :aria-label="props.pipActive ? '关闭画中画' : '弹出画中画'"
          :aria-pressed="Boolean(props.pipActive)"
          @click="emit('toggle-pip')"
        >
          <Icon name="picture-in-picture" :size="16" />
          <span class="hud-label">{{ props.pipActive ? "关闭小窗" : "画中画" }}</span>
        </button>
        <button
          type="button"
          class="share-btn hud-btn"
          :title="fullscreen ? '退出全屏 (Esc)' : '全屏观看'"
          :aria-label="fullscreen ? '退出全屏' : '全屏观看'"
          @click="toggleFullscreen()"
        >
          <Icon :name="fullscreen ? 'minimize-2' : 'maximize-2'" :size="16" />
          <span class="hud-label">{{ fullscreen ? "退出全屏" : "全屏" }}</span>
        </button>
      </div>
    </div>
  </section>
  </Teleport>
</template>

<style scoped>
.share-stage {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  width: 100%;
  height: 100%;
  overflow: hidden;
  color: var(--text);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--r-xl);
}

.share-stage.is-fullscreen {
  position: fixed;
  inset: 0;
  width: auto;
  height: auto;
  z-index: 150;
  border: 0;
  border-radius: 0;
  color: var(--stage-text);
  background: var(--stage);
}

/* 桌面端全屏时窗口本身已切到 OS 全屏（见 setNativeFullscreen），舞台铺满整个屏幕，
   不再为标题栏/窗口圆角留偏移。 */
:global(html[data-desktop="true"] .share-stage.is-fullscreen) {
  inset: 0;
  border-radius: 0;
}

.share-chrome {
  flex: none;
  min-width: 0;
  transition: opacity 180ms ease;
}

.share-chrome.is-idle {
  opacity: 0;
  pointer-events: none;
}

.is-fullscreen .share-chrome.is-idle {
  display: none;
}

.share-topbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 8px;
  min-height: 40px;
  padding: 4px 6px 4px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.is-fullscreen .share-topbar {
  border-bottom-color: var(--stage-border);
  background: var(--stage);
  color: var(--stage-text);
}

.share-tb-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 6px;
  min-width: 0;
  flex: 1 1 140px;
}

.share-tb-right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 4px;
  margin-left: auto;
}

.share-status {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: none;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-2);
  white-space: nowrap;
}

.is-fullscreen .share-status {
  color: var(--stage-text);
}

.share-status.is-paused {
  color: var(--text-3);
}

.share-live-dot {
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
}

.is-fullscreen .share-live-dot {
  background: var(--stage-text);
}

.share-sharer {
  flex: none;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 650;
}

.share-kind {
  flex: none;
  padding: 1px 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  font-size: 10.5px;
  line-height: 1.5;
  color: var(--text-2);
}

.is-fullscreen .share-kind {
  border-color: var(--stage-border);
  color: var(--stage-muted);
}

.share-source {
  min-width: 0;
  max-width: 240px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  color: var(--text-3);
}

.is-fullscreen .share-source {
  color: var(--stage-muted);
}

.share-audio-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  font-size: 11px;
  color: var(--text-2);
  white-space: nowrap;
}

.share-audio-badge.is-off {
  color: var(--text-3);
  text-decoration: line-through;
}

.share-self-tag {
  flex: none;
  font-size: 10.5px;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--accent-soft);
  color: var(--accent);
}

.is-fullscreen .share-self-tag {
  background: color-mix(in srgb, var(--stage-text) 12%, transparent);
  color: var(--stage-text);
}

.share-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 28px;
  padding: 0 8px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--text-2);
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 120ms ease, color 120ms ease;
}

.share-btn:hover:not(:disabled) {
  background: var(--surface-hover);
  color: var(--text);
}

.share-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.share-btn.icon {
  width: 28px;
  padding: 0;
}

.share-btn.outline {
  border-color: var(--border);
  background: var(--surface);
  color: var(--text);
}

.share-btn.danger {
  color: var(--danger);
}

.is-fullscreen .share-btn {
  color: var(--stage-text);
}

.is-fullscreen .share-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--stage-text) 10%, transparent);
}

.share-switcher {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  max-width: 280px;
}

.share-switch-chip {
  height: 24px;
  max-width: 120px;
  padding: 0 8px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text-2);
  font-size: 11.5px;
  cursor: pointer;
}

.share-switch-chip.is-on {
  border-color: var(--accent);
  background: var(--accent);
  color: var(--accent-contrast);
}

.is-fullscreen .share-switch-chip {
  border-color: var(--stage-border);
  color: var(--stage-text);
}

.is-fullscreen .share-switch-chip.is-on {
  background: var(--stage-text);
  color: var(--stage);
}

.share-chip-pause {
  font-size: 10px;
  opacity: 0.7;
}

.share-quality {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.is-fullscreen .share-quality {
  border-color: var(--stage-border);
}

.share-quality-caption {
  padding: 0 4px;
  font-size: 10.5px;
  color: var(--text-3);
}

.is-fullscreen .share-quality-caption {
  color: var(--stage-muted);
}

.share-qbtn {
  height: 22px;
  padding: 0 7px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-2);
  font-size: 11.5px;
  font-weight: 500;
  cursor: pointer;
}

.share-qbtn.is-on {
  background: var(--accent);
  color: var(--accent-contrast);
}

.share-qbtn:disabled {
  cursor: default;
  opacity: 0.85;
}

.is-fullscreen .share-qbtn {
  color: var(--stage-muted);
}

.is-fullscreen .share-qbtn.is-on {
  background: var(--stage-text);
  color: var(--stage);
}

.share-auto-badge {
  margin-right: 3px;
  padding: 1px 4px;
  border-radius: 4px;
  background: var(--surface-2);
  color: var(--text-2);
  font-size: 10px;
}

.is-fullscreen .share-auto-badge {
  background: color-mix(in srgb, var(--stage-text) 12%, transparent);
  color: var(--stage-text);
}

.share-metrics-chip {
  font-variant-numeric: tabular-nums;
  font-size: 11px;
}

.share-zoom-hud {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 4px 0 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  color: var(--text-2);
}

.is-fullscreen .share-zoom-hud {
  border-color: var(--stage-border);
  color: var(--stage-text);
}

.share-zoom-reset {
  height: 20px;
  padding: 0 5px;
  border: 0;
  border-radius: 5px;
  background: var(--surface-2);
  color: var(--text);
  font-size: 10.5px;
  cursor: pointer;
}

.is-fullscreen .share-zoom-reset {
  background: color-mix(in srgb, var(--stage-text) 14%, transparent);
  color: var(--stage-text);
}

.share-viewtoggle {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--border);
  border-radius: 8px;
}

.share-more-wrap {
  position: relative;
}

.share-more-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 60;
  display: flex;
  flex-direction: column;
  min-width: 180px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  box-shadow: var(--shadow-lg);
}

.is-fullscreen .share-more-menu {
  border-color: var(--stage-border);
  background: var(--stage-2);
  color: var(--stage-text);
}

.share-menu-item {
  display: block;
  width: 100%;
  padding: 7px 10px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.share-menu-item:hover:not(:disabled) {
  background: var(--surface-hover);
}

.is-fullscreen .share-menu-item:hover:not(:disabled) {
  background: color-mix(in srgb, var(--stage-text) 10%, transparent);
}

.share-menu-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.share-menu-sep {
  height: 1px;
  margin: 4px 6px;
  background: var(--divider);
}

.share-menu-check {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 7px 10px;
  font-size: 12px;
  cursor: pointer;
}

.share-menu-note {
  padding: 4px 10px 6px;
  font-size: 11px;
  color: var(--text-3);
}

.is-fullscreen .share-menu-note {
  color: var(--stage-muted);
}

.share-fs-local {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.share-owner-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px 10px;
  padding: 6px 10px 6px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
}

.share-owner-info {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 5px 7px;
  min-width: 0;
  font-size: 12px;
}

.share-owner-mark {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text-2);
}

.share-owner-title {
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-2);
}

.share-owner-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  margin-left: auto;
}

.share-allow {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-right: 4px;
  font-size: 11.5px;
  color: var(--text-2);
  cursor: pointer;
}

.share-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 10.5px;
  color: var(--text-2);
}

.share-pill.is-paused {
  font-weight: 600;
  color: var(--text);
}

.share-alert {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 5px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 12px;
  color: var(--text-2);
}

.is-fullscreen .share-alert {
  border-bottom-color: var(--stage-border);
  background: var(--stage-2);
  color: var(--stage-text);
}

.share-linkbtn {
  border: 0;
  background: transparent;
  padding: 0 2px;
  color: var(--accent);
  font-size: 12px;
  font-weight: 600;
  text-decoration: underline;
  cursor: pointer;
}

.is-fullscreen .share-linkbtn {
  color: var(--stage-text);
}

.share-metrics {
  padding: 8px 12px 10px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
}

.is-fullscreen .share-metrics {
  border-bottom-color: var(--stage-border);
  background: var(--stage-2);
}

.share-metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(88px, 1fr));
  gap: 5px 14px;
}

.share-metric {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.share-metric span {
  font-size: 10px;
  color: var(--text-3);
}

.share-metric strong {
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.is-fullscreen .share-metric span {
  color: var(--stage-muted);
}

.share-metrics-empty {
  font-size: 12px;
  color: var(--text-3);
}

.share-snap-notice {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 5px 8px 5px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--surface-2);
  font-size: 12px;
}

.share-snap-text {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.share-snap-path {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-2);
}

.share-body {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  padding: 10px;
}

.share-body.is-fullscreen-body {
  display: flex;
  flex-direction: column;
  padding: 0;
}

.share-single {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  border-radius: 12px;
  background: var(--stage);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--text) 12%, transparent);
}

.is-fullscreen .share-single {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  border-radius: 0;
  box-shadow: none;
}

.share-canvas {
  position: relative;
  flex: 1 1 auto;
  width: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--stage);
}

.is-fullscreen .share-canvas {
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
}

.share-hud {
  position: absolute;
  right: 18px;
  bottom: 18px;
  z-index: 6;
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(10, 14, 20, 0.62);
  backdrop-filter: blur(10px);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  color: #fff;
}

.is-fullscreen .share-hud {
  right: 22px;
  bottom: 22px;
}

.share-hud.is-idle {
  display: none;
}

.share-btn.hud-btn {
  color: #fff;
  background: transparent;
  gap: 5px;
  padding: 0 9px;
}

.share-btn.hud-btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.16);
  color: #fff;
}

.share-btn.hud-btn.is-off {
  color: #fff;
  background: #c8564c;
}

.share-btn.hud-btn.is-off:hover:not(:disabled) {
  color: #fff;
  background: #b44a41;
}

.share-btn.hud-btn.is-on {
  color: #fff;
  background: rgba(255, 255, 255, 0.2);
}

.hud-label {
  font-size: 11.5px;
  white-space: nowrap;
}

@media (max-width: 640px) {
  .share-hud {
    right: 10px;
    bottom: 10px;
  }
  .hud-label {
    display: none;
  }
  .share-btn.hud-btn {
    padding: 0 8px;
  }
}

.share-gallery {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.share-gallery.cols-3 {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.share-tile {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface-2);
  cursor: pointer;
}

.share-tile:hover {
  border-color: var(--border-strong);
}

.share-tile.is-active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}

.share-tile-head {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  padding: 4px 8px;
  font-size: 11.5px;
}

.share-tile-name {
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 600;
}

.share-tile-kind {
  flex: none;
  font-size: 10px;
  color: var(--text-3);
}

.share-mini-pill {
  flex: none;
  padding: 0 4px;
  border-radius: 4px;
  background: var(--surface);
  border: 1px solid var(--border);
  font-size: 10px;
  color: var(--text-2);
}

.share-tile-spacer {
  flex: 1;
}

.share-tile-focus {
  flex: none;
  font-size: 10.5px;
  color: var(--text-3);
}

.share-tile-canvas {
  position: relative;
  aspect-ratio: 16 / 9;
  border-radius: 0 0 11px 11px;
  background: var(--stage);
}
</style>
