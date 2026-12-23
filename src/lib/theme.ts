import { computed, ref } from "vue";

export type Theme = "light" | "dark";

const STORAGE_KEY = "lume:theme";

const media =
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;

function readStoredTheme(): Theme | null {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" ? value : null;
  } catch {
    return null;
  }
}

const current = ref<Theme>("light");

function apply(theme: Theme) {
  current.value = theme;
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
}

let themeTimer: ReturnType<typeof setTimeout> | null = null;

function animateSwitch() {
  const root = document.documentElement;
  root.classList.add("theme-changing");
  if (themeTimer) clearTimeout(themeTimer);
  themeTimer = setTimeout(() => {
    root.classList.remove("theme-changing");
    themeTimer = null;
  }, 420);
}

export function initTheme(): Theme {
  apply(readStoredTheme() ?? (media?.matches ? "dark" : "light"));
  media?.addEventListener?.("change", (event) => {
    if (!readStoredTheme()) {
      animateSwitch();
      apply(event.matches ? "dark" : "light");
    }
  });
  return current.value;
}

export function setTheme(theme: Theme, withMotion = true) {
  if (withMotion) animateSwitch();
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // 本地存储不可用时仅切换当前界面
  }
  apply(theme);
}

export function toggleTheme() {
  setTheme(current.value === "dark" ? "light" : "dark");
}

export function useTheme() {
  return {
    theme: computed(() => current.value),
    toggleTheme,
    setTheme,
  };
}

export function detectDesktopHost(): boolean {
  if (typeof window === "undefined") return false;
  const tauri = "__TAURI_INTERNALS__" in window;
  const android = typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
  const desktop = tauri && !android;
  document.documentElement.dataset.desktop = desktop ? "true" : "false";
  return desktop;
}
