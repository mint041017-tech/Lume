// Typed wrappers around the Tauri commands exposed by the Rust core.
// Only state/control messages belong here — never realtime media frames.

import { invoke } from "@tauri-apps/api/core";

export interface AppInfo {
  name: string;
  version: string;
  platform: string;
  arch: string;
  debug: boolean;
}

export interface NativeInfo {
  abiVersion: number;
  name: string;
  version: string;
  platform: string;
  arch: string;
  compiler: string;
  cxxStandard: number;
}

export interface NativeSelfTest {
  payload: string;
  expectedChecksum: number;
  nativeChecksum: number;
  passed: boolean;
  elapsedMicros: number;
}

export const bridge = {
  appInfo: () => invoke<AppInfo>("app_info"),
  nativeInfo: () => invoke<NativeInfo>("native_info"),
  nativeSelfTest: () => invoke<NativeSelfTest>("native_self_test"),
};

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}
