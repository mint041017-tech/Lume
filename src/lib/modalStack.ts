import { ref } from "vue";

/**
 * Lightweight global registry of currently-open modal surfaces.
 * Screen-share overlay windows are native child HWNDs that always paint above
 * the WebView, so the voice stage hides them while any modal is open.
 */
const openCount = ref(0);

export function useModalLayer() {
  return openCount;
}

export function registerModalLayer(): () => void {
  openCount.value += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    openCount.value = Math.max(0, openCount.value - 1);
  };
}
