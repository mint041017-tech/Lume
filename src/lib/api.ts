// 业务 API 的 TypeScript 类型与 Tauri 命令封装。
// 网络、令牌与重试等都在 Rust 侧处理；这里只做类型化调用与错误归一化。

import { invoke } from "@tauri-apps/api/core";

export type Role = "owner" | "admin" | "member";
export type Visibility = "private" | "public";

export interface User {
  id: string;
  username: string;
  displayName: string;
  createdAt: number;
}

export interface Group {
  id: string;
  name: string;
  description: string;
  visibility: Visibility;
  ownerId: string;
  role: Role;
  memberCount: number;
  createdAt: number;
  channelCount?: number;
  joinedAt?: number;
  lastActiveAt?: number;
}

export interface Channel {
  id: string;
  name: string;
  createdAt: number;
}

export interface Member {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  joinedAt: number;
}

export interface GroupEvent {
  id: string;
  channelId: string;
  content: string;
  createdAt: number;
}

export interface GroupDetail {
  group: Group;
  channels: Channel[];
  members: Member[];
  events: GroupEvent[];
}

export interface SearchGroup {
  id: string;
  name: string;
  description: string;
  memberCount: number;
  joined: boolean;
}

export interface Invite {
  id: string;
  code: string;
  url: string;
  createdAt: number;
}

export interface JoinResult {
  alreadyMember: boolean;
  group: Group;
}

export interface RtcToken {
  appId: string;
  channelName: string;
  userAccount: string;
  token: string;
  issuedAt: number;
  expiresAt: number;
  ttlSeconds: number;
}

export interface LeastActiveGroup {
  id: string;
  name: string;
  lastActiveAt: number;
}

export interface ApiErrorShape {
  code: string;
  message: string;
  leastActiveGroups?: LeastActiveGroup[];
  [key: string]: unknown;
}

export const LUME_MAX_GROUPS = 100;

export const api = {
  baseUrl: () => invoke<string>("api_base_url"),
  authRestore: () => invoke<User | null>("auth_restore"),
  register: (input: { username: string; password: string; displayName: string }) =>
    invoke<User>("auth_register", { input }),
  login: (input: { username: string; password: string }) => invoke<User>("auth_login", { input }),
  logout: () => invoke<void>("auth_logout"),
  listGroups: () => invoke<Group[]>("groups_list"),
  createGroup: (input: { name: string; description: string; visibility: Visibility }) =>
    invoke<Group>("groups_create", { input }),
  searchGroups: (query: string) => invoke<SearchGroup[]>("groups_search", { query }),
  groupDetail: (groupId: string) => invoke<GroupDetail>("group_detail", { groupId }),
  createChannel: (groupId: string, name: string) =>
    invoke<Channel>("channel_create", { groupId, name }),
  createInvite: (groupId: string) => invoke<Invite>("invite_create", { groupId }),
  redeemInvite: (code: string) => invoke<JoinResult>("invite_redeem", { code }),
  joinGroup: (groupId: string) => invoke<JoinResult>("groups_join", { groupId }),
  leaveGroup: (groupId: string) => invoke<void>("groups_leave", { groupId }),
  transferOwnership: (groupId: string, userId: string) =>
    invoke<void>("groups_transfer", { groupId, userId }),
  removeMember: (groupId: string, userId: string) =>
    invoke<void>("member_remove", { groupId, userId }),
  setMemberRole: (groupId: string, userId: string, role: "admin" | "member") =>
    invoke<void>("member_set_role", { groupId, userId, role }),
  channelRtcToken: (channelId: string) =>
    invoke<RtcToken>("channel_rtc_token", { channelId }),
};

export function normalizeError(error: unknown): ApiErrorShape {
  if (error && typeof error === "object" && "code" in error && "message" in error) {
    const shape = error as { code: unknown; message: unknown };
    return {
      ...(error as Record<string, unknown>),
      code: typeof shape.code === "string" ? shape.code : "unknown_error",
      message: typeof shape.message === "string" ? shape.message : "操作失败",
    };
  }
  if (typeof error === "string") {
    return { code: "unknown_error", message: error };
  }
  return { code: "unknown_error", message: "操作失败，请稍后重试" };
}

export function roleLabel(role: Role): string {
  switch (role) {
    case "owner":
      return "群主";
    case "admin":
      return "管理员";
    default:
      return "成员";
  }
}

export function visibilityLabel(visibility: Visibility): string {
  return visibility === "public" ? "公开" : "私密";
}

export function formatDate(ts: number): string {
  if (!ts) return "—";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ts));
  } catch {
    return "—";
  }
}

export function formatDateTime(ts: number): string {
  if (!ts) return "—";
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ts));
  } catch {
    return "—";
  }
}

export function initialOf(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "?";
  const first = Array.from(trimmed)[0] ?? "?";
  return first.toUpperCase();
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续走兼容回退
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}
