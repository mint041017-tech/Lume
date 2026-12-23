// 全局轻量 toast 提示（弱提示，不打断操作）。
import { reactive } from "vue";

export type ToastTone = "ok" | "warn" | "bad" | "info";

export interface ToastItem {
  id: number;
  text: string;
  tone: ToastTone;
}

const items = reactive<ToastItem[]>([]);
let seq = 0;

export function useToastList(): ToastItem[] {
  return items;
}

export function toast(text: string, tone: ToastTone = "info", ms = 3200): number {
  const id = ++seq;
  items.push({ id, text, tone });
  window.setTimeout(() => {
    const index = items.findIndex((item) => item.id === id);
    if (index >= 0) items.splice(index, 1);
  }, ms);
  return id;
}
