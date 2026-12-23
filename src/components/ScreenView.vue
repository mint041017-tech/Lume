<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { clearScreenView, syncScreenView, type ScreenStreamType } from "../lib/screenShare";
import Icon from "./Icon.vue";

const props = defineProps<{
  viewId: string;
  uid: number | null;
  streamType: ScreenStreamType;
  label: string;
  active: boolean;
  ready?: boolean;
  paused?: boolean;
  switching?: boolean;
  suspended?: boolean;
  zoomable?: boolean;
  fullscreen?: boolean;
  gallery?: boolean;
  /** Video pixel aspect ratio (width / height) for pan bounds, when known. */
  aspect?: number | null;
}>();

const emit = defineEmits<{
  (e: "zoom-change", state: { zoom: number; panX: number; panY: number }): void;
  (e: "activate"): void;
  (e: "tap", pointerType: string): void;
}>();

const root = ref<HTMLElement | null>(null);
let pollTimer: number | null = null;
let ro: ResizeObserver | null = null;
let lastKey = "";
let lastVisible = false;
let lastSentAt = 0;
let disposed = false;
let inFlight = false;
let pendingForce = false;

/* ------------------------------------------------------------------ */
/* Zoom / pan                                                          */
/* ------------------------------------------------------------------ */

const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const zoom = ref(1);
const panX = ref(0);
const panY = ref(0);
const dragging = ref(false);
let dragStartX = 0;
let dragStartY = 0;
let dragStartPanX = 0;
let dragStartPanY = 0;
let pointerDownAt = 0;
let lastPointerType = "mouse";
let movedDistance = 0;
let pinchActive = false;
let pinchStartDist = 1;
let pinchStartZoom = 1;
let pinchStartMidX = 0;
let pinchStartMidY = 0;
let pinchStartPanX = 0;
let pinchStartPanY = 0;
const activePointers = new Map<number, { x: number; y: number }>();

const canZoom = computed(() => props.zoomable !== false);
const isZoomed = computed(() => zoom.value > 1.001);

function emitZoom() {
  emit("zoom-change", { zoom: zoom.value, panX: panX.value, panY: panY.value });
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function fitContentSize(vw: number, vh: number): { cw: number; ch: number } {
  const aspect = props.aspect;
  if (aspect && aspect > 0) {
    if (vw / vh > aspect) return { cw: vh * aspect, ch: vh };
    return { cw: vw, ch: vw / aspect };
  }
  return { cw: vw, ch: vh };
}

function clampPan(px: number, py: number): { px: number; py: number } {
  const el = root.value;
  if (!el || zoom.value <= 1.001) return { px: 0, py: 0 };
  const rect = el.getBoundingClientRect();
  const vw = rect.width || 1;
  const vh = rect.height || 1;
  const { cw, ch } = fitContentSize(vw, vh);
  const maxX = Math.max(0, (cw * zoom.value - vw) / 2);
  const maxY = Math.max(0, (ch * zoom.value - vh) / 2);
  return {
    px: Math.min(maxX, Math.max(-maxX, px)),
    py: Math.min(maxY, Math.max(-maxY, py)),
  };
}

function applyPan(px: number, py: number) {
  const clamped = clampPan(px, py);
  panX.value = clamped.px;
  panY.value = clamped.py;
}

/** Zoom so the content point under (clientX, clientY) stays put. */
function setZoomAt(nextZoom: number, clientX?: number, clientY?: number) {
  if (!canZoom.value) return;
  const el = root.value;
  const clampedZoom = clampZoom(nextZoom);
  if (clampedZoom === zoom.value) return;
  if (!el || clientX === undefined || clientY === undefined) {
    zoom.value = clampedZoom;
    if (clampedZoom <= 1.001) {
      panX.value = 0;
      panY.value = 0;
    } else {
      applyPan(panX.value, panY.value);
    }
    emitZoom();
    void tick(true);
    return;
  }
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const relX = clientX - cx;
  const relY = clientY - cy;
  if (clampedZoom <= 1.001) {
    zoom.value = 1;
    panX.value = 0;
    panY.value = 0;
  } else {
    const oldZoom = zoom.value || 1;
    const qx = (relX - panX.value) / oldZoom;
    const qy = (relY - panY.value) / oldZoom;
    zoom.value = clampedZoom;
    applyPan(relX - qx * clampedZoom, relY - qy * clampedZoom);
  }
  emitZoom();
  void tick(true);
}

function resetZoom(announce = true) {
  if (zoom.value === 1 && panX.value === 0 && panY.value === 0) return;
  zoom.value = 1;
  panX.value = 0;
  panY.value = 0;
  dragging.value = false;
  activePointers.clear();
  pinchActive = false;
  if (announce) emitZoom();
  void tick(true);
}

function onWheel(event: WheelEvent) {
  if (!canZoom.value || !props.active) return;
  event.preventDefault();
  if (!event.deltaY) return;
  const factor = Math.exp(-event.deltaY * 0.002);
  setZoomAt(zoom.value * factor, event.clientX, event.clientY);
}

function onDblClick(event: MouseEvent) {
  if (!canZoom.value) return;
  event.preventDefault();
  if (isZoomed.value) {
    resetZoom();
  } else {
    setZoomAt(2, event.clientX, event.clientY);
  }
}

function beginDrag(event: PointerEvent) {
  dragStartX = event.clientX;
  dragStartY = event.clientY;
  dragStartPanX = panX.value;
  dragStartPanY = panY.value;
  dragging.value = isZoomed.value;
  movedDistance = 0;
  pointerDownAt = performance.now();
}

function onPointerDown(event: PointerEvent) {
  if (!canZoom.value) return;
  if (event.pointerType === "mouse" && event.button !== 0) return;
  const el = root.value;
  if (!el) return;
  lastPointerType = event.pointerType || "mouse";
  activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
  try {
    el.setPointerCapture(event.pointerId);
  } catch {
    /* ignore */
  }
  if (activePointers.size === 2) {
    // 双指缩放开始
    const pts = [...activePointers.values()];
    pinchActive = true;
    dragging.value = false;
    movedDistance = 999;
    pinchStartDist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
    pinchStartZoom = zoom.value;
    pinchStartMidX = (pts[0].x + pts[1].x) / 2;
    pinchStartMidY = (pts[0].y + pts[1].y) / 2;
    pinchStartPanX = panX.value;
    pinchStartPanY = panY.value;
    event.preventDefault();
    return;
  }
  if (activePointers.size === 1) {
    beginDrag(event);
    if (isZoomed.value) event.preventDefault();
  }
}

function applyPinch() {
  const el = root.value;
  if (!el) return;
  const pts = [...activePointers.values()];
  const dist = Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
  const midX = (pts[0].x + pts[1].x) / 2;
  const midY = (pts[0].y + pts[1].y) / 2;
  const nextZoom = clampZoom(pinchStartZoom * (dist / pinchStartDist));
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const relStartX = pinchStartMidX - cx;
  const relStartY = pinchStartMidY - cy;
  const relX = midX - cx;
  const relY = midY - cy;
  if (nextZoom <= 1.001) {
    zoom.value = 1;
    panX.value = 0;
    panY.value = 0;
  } else {
    const startZoom = pinchStartZoom || 1;
    const qx = (relStartX - pinchStartPanX) / startZoom;
    const qy = (relStartY - pinchStartPanY) / startZoom;
    zoom.value = nextZoom;
    applyPan(relX - qx * nextZoom, relY - qy * nextZoom);
  }
  emitZoom();
  void tick(true);
}

function onPointerMove(event: PointerEvent) {
  const point = activePointers.get(event.pointerId);
  if (!point) return;
  point.x = event.clientX;
  point.y = event.clientY;
  if (activePointers.size === 2 && pinchActive) {
    applyPinch();
    event.preventDefault();
    return;
  }
  if (activePointers.size === 1) {
    const dx = event.clientX - dragStartX;
    const dy = event.clientY - dragStartY;
    movedDistance = Math.max(movedDistance, Math.hypot(dx, dy));
    if (dragging.value) {
      applyPan(dragStartPanX + dx, dragStartPanY + dy);
      emitZoom();
      void tick(true);
    }
  }
}

function onPointerUp(event?: PointerEvent) {
  if (!event) return;
  if (!activePointers.has(event.pointerId)) return;
  activePointers.delete(event.pointerId);
  try {
    root.value?.releasePointerCapture(event.pointerId);
  } catch {
    /* ignore */
  }
  if (pinchActive) {
    if (activePointers.size < 2) {
      pinchActive = false;
      const rest = [...activePointers.entries()][0];
      if (rest) {
        dragStartX = rest[1].x;
        dragStartY = rest[1].y;
        dragStartPanX = panX.value;
        dragStartPanY = panY.value;
        dragging.value = isZoomed.value;
      } else {
        dragging.value = false;
      }
    }
    event.preventDefault();
    return;
  }
  const wasTap =
    activePointers.size === 0 &&
    movedDistance < 8 &&
    performance.now() - pointerDownAt < 450;
  if (activePointers.size === 0) {
    dragging.value = false;
  }
  if (wasTap) {
    emit("tap", lastPointerType);
    if (props.gallery) emit("activate");
  }
  event.preventDefault();
}

function onPointerCancel(event: PointerEvent) {
  activePointers.delete(event.pointerId);
  if (activePointers.size < 2) pinchActive = false;
  if (activePointers.size === 0) {
    dragging.value = false;
  }
}

function onStageClick() {
  if (props.gallery) emit("activate");
}

watch(
  () => [props.zoomable, props.active, props.viewId] as const,
  ([zoomable, active]) => {
    if (zoomable === false || active === false) resetZoom(false);
  },
);

watch(
  () => props.aspect,
  () => {
    if (zoom.value > 1.001) {
      applyPan(panX.value, panY.value);
      emitZoom();
      void tick(true);
    }
  },
);

defineExpose({
  resetZoom,
  getZoomState: () => ({ zoom: zoom.value, panX: panX.value, panY: panY.value }),
  refresh: () => {
    void tick(true);
  },
});

/* ------------------------------------------------------------------ */
/* Native overlay sync                                                */
/* ------------------------------------------------------------------ */

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  cornerRadius: number;
}

const ZERO_RECT: Rect = { x: 0, y: 0, width: 0, height: 0, visible: false, cornerRadius: 0 };

interface HoleRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * HTML overlays that sit on top of the video area (e.g. the ShareStage HUD)
 * carry `data-screen-hole`. Native overlays draw above the WebView on Windows
 * and Android, so those rectangles are cut out of the native video region to
 * keep the controls visible and clickable.
 */
function measureHoles(viewRect: Rect): HoleRect[] {
  if (!viewRect.visible) return [];
  let nodes: NodeListOf<HTMLElement>;
  try {
    nodes = document.querySelectorAll<HTMLElement>("[data-screen-hole]");
  } catch {
    return [];
  }
  if (!nodes.length) return [];
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const holes: HoleRect[] = [];
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= vh || rect.left >= vw) continue;
    try {
      const style = window.getComputedStyle(node);
      if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) < 0.05) {
        continue;
      }
    } catch {
      /* ignore */
    }
    const left = Math.max(viewRect.x, Math.round(rect.left));
    const top = Math.max(viewRect.y, Math.round(rect.top));
    const right = Math.min(viewRect.x + viewRect.width, Math.round(rect.right));
    const bottom = Math.min(viewRect.y + viewRect.height, Math.round(rect.bottom));
    if (right - left < 4 || bottom - top < 4) continue;
    holes.push({ x: left, y: top, width: right - left, height: bottom - top });
  }
  return holes;
}

function measure(): Rect {
  const el = root.value;
  if (!el) return ZERO_RECT;
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth;
  const vh = window.innerHeight || document.documentElement.clientHeight;
  const left = Math.max(0, Math.round(rect.left));
  const top = Math.max(0, Math.round(rect.top));
  const right = Math.min(vw, Math.round(rect.right));
  const bottom = Math.min(vh, Math.round(rect.bottom));
  const width = Math.max(0, right - left);
  const height = Math.max(0, bottom - top);
  if (!width || !height) return ZERO_RECT;
  let rendered = true;
  let cornerRadius = 0;
  try {
    const style = window.getComputedStyle(el);
    rendered = style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) > 0.02;
    const parsed = Number.parseFloat(style.borderTopLeftRadius);
    if (Number.isFinite(parsed) && parsed > 0) {
      cornerRadius = Math.round(Math.min(parsed, width / 2, height / 2));
    }
  } catch {
    rendered = true;
  }
  const allowed =
    props.active &&
    !props.suspended &&
    !props.paused &&
    document.visibilityState === "visible";
  return {
    x: left,
    y: top,
    width,
    height,
    visible: allowed && rendered && width >= 8 && height >= 8,
    cornerRadius,
  };
}

function buildSync(rect: Rect, holes: HoleRect[]) {
  return {
    viewId: props.viewId,
    uid: props.uid,
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: rect.height,
    visible: rect.visible,
    streamType: props.streamType,
    zoom: zoom.value,
    panX: panX.value,
    panY: panY.value,
    fullscreen: Boolean(props.fullscreen),
    cornerRadius: rect.cornerRadius,
    holes: holes.map((hole) => [hole.x, hole.y, hole.width, hole.height]),
  };
}

async function tick(force = false) {
  if (disposed) return;
  if (inFlight) {
    if (force) pendingForce = true;
    return;
  }
  const rect = measure();
  const holes = measureHoles(rect);
  const now = performance.now();
  const key = [
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    zoom.value.toFixed(3),
    Math.round(panX.value),
    Math.round(panY.value),
    props.streamType,
    props.fullscreen ? 1 : 0,
    rect.cornerRadius,
    holes.map((hole) => `${hole.x},${hole.y},${hole.width},${hole.height}`).join(";"),
  ].join(",");
  const moved = key !== lastKey;
  const visibilityChanged = rect.visible !== lastVisible;
  const heartbeat = rect.visible && now - lastSentAt > 1200;
  const hiddenNeedsClear = !rect.visible && visibilityChanged;
  if (!force && !moved && !visibilityChanged && !heartbeat && !hiddenNeedsClear) return;
  lastKey = key;
  lastVisible = rect.visible;
  lastSentAt = now;
  inFlight = true;
  try {
    await syncScreenView(buildSync(rect, holes));
  } finally {
    inFlight = false;
    if (pendingForce) {
      pendingForce = false;
      void tick(true);
    }
  }
}

function attach() {
  if (ro) ro.disconnect();
  ro = null;
  if (root.value && typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => {
      void tick();
    });
    ro.observe(root.value);
  }
}

onMounted(() => {
  attach();
  void tick(true);
  // 布局变化由 ResizeObserver / resize / scroll 即时触发，这里只做低频心跳与兜底轮询；
  // 页面隐藏时跳过（仅当原生覆盖层仍可见时补一次清理）。
  pollTimer = window.setInterval(() => {
    if (!document.hidden || lastVisible) void tick();
  }, 400);
  window.addEventListener("resize", onViewportChange, { passive: true });
  window.addEventListener("scroll", onViewportChange, { passive: true, capture: true });
  document.addEventListener("visibilitychange", onViewportChange);
});

function onViewportChange() {
  void tick();
}

async function clearView() {
  lastKey = "";
  lastVisible = false;
  await clearScreenView(props.viewId);
}

watch(
  () => [props.active, props.suspended, props.paused, props.uid, props.viewId, props.fullscreen] as const,
  ([active]) => {
    if (!active) {
      lastKey = "";
      lastVisible = false;
      void clearView();
      return;
    }
    void tick(true);
  },
);

watch(
  () => props.active,
  (active, previous) => {
    if (previous && !active) {
      // 分享结束：释放原生覆盖层，避免残影
      lastKey = "";
      lastVisible = false;
      void clearScreenView(props.viewId);
    }
  },
);

onBeforeUnmount(() => {
  disposed = true;
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  ro?.disconnect();
  ro = null;
  window.removeEventListener("resize", onViewportChange);
  window.removeEventListener("scroll", onViewportChange, true);
  document.removeEventListener("visibilitychange", onViewportChange);
  void clearScreenView(props.viewId);
});
</script>

<template>
  <div
    class="share-view"
    :class="{
      'is-window': streamType === 'window',
      'is-ready': ready,
      'is-paused': paused,
      'is-zoomed': isZoomed,
      'is-gallery': gallery,
      'is-fullscreen': fullscreen,
    }"
  >
    <div
      ref="root"
      class="share-view-stage"
      :class="{
        'is-zoomable': canZoom,
        'is-pannable': canZoom && isZoomed,
        'is-dragging': dragging,
      }"
      :aria-label="`屏幕共享画面：${label}`"
      @wheel="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @lostpointercapture="onPointerCancel"
      @dblclick="onDblClick"
      @click="onStageClick"
    >
      <div class="share-view-placeholder" :class="{ 'is-hidden': ready || paused }" aria-hidden="true">
        <span class="share-view-mark">
          <Icon :name="streamType === 'window' ? 'app-window' : 'monitor'" :size="26" />
        </span>
        <span v-if="!ready && !paused" class="share-view-wait">
          <span class="spinner sm" aria-hidden="true"></span>
          {{ switching ? "正在切换来源…" : "正在等待画面…" }}
        </span>
      </div>
      <div v-if="paused" class="share-view-paused" role="status">
        <span class="share-view-paused-mark">
          <Icon name="pause" :size="22" />
        </span>
        <strong>已暂停等待恢复</strong>
        <span>分享者暂停了画面，恢复后会自动继续</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.share-view {
  position: relative;
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  border-radius: inherit;
  background: var(--stage);
}

.share-view-stage {
  position: relative;
  border-radius: inherit;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  overflow: hidden;
  background: var(--stage);
  cursor: default;
  -webkit-user-select: none;
  user-select: none;
}

.share-view-stage.is-pannable {
  cursor: grab;
  touch-action: none;
}

.share-view-stage.is-zoomable {
  touch-action: none;
}

.share-view-stage.is-dragging {
  cursor: grabbing;
}

.share-view-placeholder {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  color: var(--stage-muted);
  background: var(--stage);
  transition: opacity 180ms ease;
}

.share-view-placeholder.is-hidden {
  opacity: 0;
  pointer-events: none;
}

.share-view-mark {
  display: grid;
  place-items: center;
  width: 52px;
  height: 52px;
  border-radius: 14px;
  color: var(--stage-text);
  background: color-mix(in srgb, var(--stage-text) 6%, transparent);
  border: 1px solid color-mix(in srgb, var(--stage-text) 10%, transparent);
}

.share-view-wait {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  letter-spacing: 0.02em;
  color: var(--stage-muted);
}

.share-view-paused {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  background: var(--stage);
  color: var(--stage-text);
  text-align: center;
  padding: 16px;
}

.share-view-paused-mark {
  display: grid;
  place-items: center;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  border: 1px solid var(--stage-border);
  background: color-mix(in srgb, var(--stage-text) 5%, transparent);
}

.share-view-paused strong {
  font-size: 14px;
  font-weight: 600;
}

.share-view-paused span:last-child {
  font-size: 12px;
  color: var(--stage-muted);
}
</style>
