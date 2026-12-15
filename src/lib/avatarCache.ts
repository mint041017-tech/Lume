// 头像与群组图标的懒加载缓存（Rust 侧带令牌请求，前端只缓存 data URL）。
import { reactive } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { normalizeError } from "./api";

export interface DownloadedMedia {
  contentType: string;
  dataBase64: string;
}

export type MediaKind = "user" | "group";

export interface MediaEntry {
  url: string | null;
  loading: boolean;
  failed: boolean;
}

export const mediaState = reactive<Record<string, MediaEntry>>({});

const pending = new Map<string, Promise<void>>();

export function mediaKey(kind: MediaKind, id: string, version: number | undefined): string {
  return `${kind}:${id}:${version ?? 0}`;
}

export function peekMediaUrl(kind: MediaKind, id: string, version?: number): string | null {
  return mediaState[mediaKey(kind, id, version)]?.url ?? null;
}

export function ensureMedia(
  kind: MediaKind,
  id: string,
  version?: number,
  force = false,
): Promise<void> {
  const key = mediaKey(kind, id, version);
  if (!force) {
    const running = pending.get(key);
    if (running) return running;
    if (mediaState[key] && (mediaState[key].url || mediaState[key].failed)) {
      return Promise.resolve();
    }
  }
  if (!mediaState[key]) {
    mediaState[key] = { url: null, loading: true, failed: false };
  } else {
    mediaState[key].loading = true;
    mediaState[key].failed = false;
  }
  const task = (async () => {
    try {
      const media =
        kind === "user"
          ? await invoke<DownloadedMedia>("avatar_get", { userId: id })
          : await invoke<DownloadedMedia>("group_icon_get", { groupId: id });
      const entry = mediaState[key];
      if (entry) {
        entry.url = `data:${media.contentType};base64,${media.dataBase64}`;
        entry.loading = false;
        entry.failed = false;
      }
    } catch (error) {
      const normalized = normalizeError(error);
      const entry = mediaState[key];
      if (entry) {
        entry.url = null;
        entry.loading = false;
        const missing = ["avatar_not_found", "group_icon_not_found", "media_not_found"].includes(
          normalized.code,
        );
        entry.failed = !missing;
      }
    } finally {
      pending.delete(key);
    }
  })();
  pending.set(key, task);
  return task;
}

export function invalidateMedia(kind: MediaKind, id: string): void {
  const prefix = `${kind}:${id}:`;
  for (const key of Object.keys(mediaState)) {
    if (key.startsWith(prefix)) delete mediaState[key];
  }
}

/** 清除内存中的头像/图标/临时附件等图片缓存（不触碰磁盘上的用户文件）。 */
export function clearMediaCache(): void {
  for (const key of Object.keys(mediaState)) delete mediaState[key];
  pending.clear();
}

const ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/** 读取本地图片为 base64（限制类型与 2MB 大小）。 */
export function readImageFile(file: File): Promise<{ contentType: string; dataBase64: string }> {
  if (!ALLOWED_IMAGE_TYPES.includes(file.type)) {
    return Promise.reject(new Error("仅支持 PNG、JPEG 或 WebP 图片"));
  }
  if (file.size === 0) {
    return Promise.reject(new Error("图片不能为空"));
  }
  if (file.size > IMAGE_MAX_BYTES) {
    return Promise.reject(new Error("图片不能超过 2 MB"));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const index = result.indexOf(",");
      if (index < 0) {
        reject(new Error("读取图片失败"));
        return;
      }
      resolve({ contentType: file.type, dataBase64: result.slice(index + 1) });
    };
    reader.readAsDataURL(file);
  });
}
