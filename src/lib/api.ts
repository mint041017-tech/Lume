// 业务 API 的 TypeScript 类型与 Tauri 命令封装。
// 网络、令牌与重试等都在 Rust 侧处理；这里只做类型化调用与错误归一化。

import { invoke } from "@tauri-apps/api/core";

export type Role = "owner" | "admin" | "member";
export type Visibility = "private" | "public";

export interface User {
  id: string;
  username: string;
  displayName: string;
  bio: string;
  createdAt: number;
  avatarUpdatedAt?: number;
  isAdmin?: boolean;
  dmRestrictedUntil?: number;
}

export interface DownloadedMedia {
  contentType: string;
  dataBase64: string;
}

export type FriendRequestPolicy = "1d" | "7d" | "never";
export type FriendsTab = "friends" | "pending" | "add";

export interface AuthSettings {
  allowStrangerDm: boolean;
  friendRequestPolicy: FriendRequestPolicy;
}

export type PresenceStatus = "online" | "idle" | "dnd" | "invisible";

export interface PresenceSettings {
  status: PresenceStatus;
  voiceVisible: boolean;
}

export interface MeResponse {
  user: User;
  settings: AuthSettings;
  presence?: PresenceSettings | null;
}

export interface PublicGroup {
  id: string;
  name: string;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  bio: string;
  publicGroups: PublicGroup[];
  inVoice: boolean;
  status?: string;
  avatarUpdatedAt?: number;
}

export type UserRelation =
  | "self"
  | "friend"
  | "incoming"
  | "outgoing"
  | "rejected"
  | "pending"
  | "none";

export interface SearchUser extends PublicUser {
  relation: string;
}

export interface UserProfile extends PublicUser {
  relation: string;
  remark?: string | null;
  groupId?: string | null;
}

export interface FriendEntry {
  user: PublicUser;
  remark?: string | null;
  groupId?: string | null;
  inVoice: boolean;
  since: number;
}

export interface FriendGroup {
  id: string;
  name: string;
  createdAt: number;
}

export interface FriendRequestEntry {
  id: string;
  status: string;
  createdAt: number;
  respondedAt?: number | null;
  profile: PublicUser;
}

export interface RejectedForMe {
  requestId: string;
  profile: PublicUser;
  rejectedAt: number;
}

export interface FriendsResponse {
  friends: FriendEntry[];
  groups: FriendGroup[];
  incoming: FriendRequestEntry[];
  outgoing: FriendRequestEntry[];
  rejectedForMe: RejectedForMe[];
}

export interface FriendUpdateResult {
  remark?: string | null;
  groupId?: string | null;
}

export interface DmLastMessage {
  id: string;
  senderId: string;
  content: string;
  createdAt: number;
}

export interface DmThread {
  id: string;
  peer: PublicUser;
  isFriend: boolean;
  remark?: string | null;
  stranger: boolean;
  lastMessage: DmLastMessage;
  lastMessageAt: number;
  unreadCount: number;
  peerReadAt?: number | null;
  blockedByMe: boolean;
  blockedMe: boolean;
}

export interface ChannelActivityMessage {
  id: string;
  groupId: string;
  groupName: string;
  channelId: string;
  channelName: string;
  authorId: string;
  authorName: string;
  content: string;
  hasAttachment: boolean;
  createdAt: number;
}

export interface ChannelActivityResponse {
  cursor: number;
  messages: ChannelActivityMessage[];
  voiceInvites: VoiceInvite[];
  dmNotices: DmNotice[];
}

export interface VoiceInvite {
  id: string;
  groupId: string;
  groupName: string;
  channelId: string;
  channelName: string;
  fromUserId: string;
  fromUserName: string;
  createdAt: number;
  expiresAt: number;
}

export interface VoiceInviteAccepted {
  groupId: string;
  groupName: string;
  channelId: string;
  channelName: string;
}

export interface DmMessage {
  id: string;
  senderId: string;
  content: string;
  createdAt: number;
}

export interface DmMessagePage {
  messages: DmMessage[];
  nextCursor?: string | null;
  hasMore: boolean;
  peer: PublicUser;
  isFriend: boolean;
  stranger: boolean;
  peerReadAt?: number | null;
  blockedByMe: boolean;
  blockedMe: boolean;
  myRestrictedUntil: number;
}

export interface DmReadResult {
  ok: boolean;
  lastReadAt?: number | null;
}

export interface DmBlockResult {
  blocked: boolean;
  blockedAt?: number | null;
}

export interface DmReportSubmitResult {
  id: string;
  createdAt: number;
}

export interface DmNotice {
  id: string;
  kind: string;
  content: string;
  createdAt: number;
  readAt?: number | null;
}

export interface AdminDmReport {
  id: string;
  threadId: string;
  reporterId: string;
  reportedId: string;
  reporter?: PublicUser | null;
  reported?: PublicUser | null;
  messageId?: string | null;
  category: string;
  note: string;
  createdAt: number;
  status: string;
  resolvedAt?: number | null;
  resolvedBy?: string | null;
  resolution?: string | null;
  resolutionNote: string;
  reportedRestrictedUntil: number;
}

export interface DmReportFlagUser {
  user: PublicUser;
  openCount: number;
  latestReportAt: number;
  restrictedUntil: number;
}

export interface AdminDmReportSummary {
  openReports: number;
  resolvedReports: number;
  threshold: number;
  flaggedUsers: DmReportFlagUser[];
}

export interface AdminDmReportsResponse {
  summary: AdminDmReportSummary;
  reports: AdminDmReport[];
}

export interface DmResolveResult {
  ok: boolean;
  resolution: string;
  restrictedUntil?: number | null;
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
  retentionDays?: number | null;
  dissolveAt?: number | null;
  dissolveRevoked?: boolean;
  canRevokeDissolve?: boolean;
  iconUpdatedAt?: number;
}

export interface DissolveResult {
  dissolveAt?: number | null;
  dissolveRevoked: boolean;
}

export interface ArchiveExportResult {
  path: string;
  fileCount: number;
  attachmentCount: number;
  failedAttachments: string[];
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
  inVoice?: boolean;
  status?: string;
  mutedUntil?: number | null;
  avatarUpdatedAt?: number;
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

export interface ModerationUser {
  id: string;
  username: string;
  displayName: string;
}

export interface ReportMessagePreview {
  id: string;
  content?: string | null;
  createdAt?: number | null;
}

export interface GroupReport {
  id: string;
  category: string;
  detail: string;
  status: "open" | "resolved";
  decision?: string | null;
  decisionNote: string;
  createdAt: number;
  resolvedAt?: number | null;
  resolvedBy?: string | null;
  reporter: ModerationUser;
  target: ModerationUser;
  message?: ReportMessagePreview | null;
}

export interface ModerationLogEntry {
  id: string;
  reportId?: string | null;
  action: string;
  note: string;
  durationSeconds?: number | null;
  createdAt: number;
  actor: ModerationUser;
  target?: ModerationUser | null;
}

export interface GroupModeration {
  reports: GroupReport[];
  log: ModerationLogEntry[];
}

export interface ReportCreated {
  id: string;
  groupId: string;
  targetUserId: string;
  messageId?: string | null;
  category: string;
  detail: string;
  status: string;
  createdAt: number;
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

export interface MessageAuthor {
  id: string;
  username: string;
  displayName: string;
  avatarUpdatedAt?: number;
}

export interface ReplyTo {
  id: string;
  expired?: boolean;
  authorName?: string | null;
  preview?: string | null;
  createdAt?: number | null;
}

export interface AttachmentInfo {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  groupId: string;
  kind: string;
  content?: string | null;
  system?: Record<string, unknown> | null;
  author?: MessageAuthor | null;
  replyTo?: ReplyTo | null;
  attachments: AttachmentInfo[];
  createdAt: number;
}

export interface MessagePage {
  messages: ChatMessage[];
  nextCursor?: string | null;
  hasMore: boolean;
}

export interface AppConfig {
  messageMaxBytes: number;
  messageMaxChars: number;
  retentionOptions: number[];
}

export interface ListMessagesQuery {
  q?: string;
  authorId?: string;
  from?: number;
  to?: number;
  before?: string;
  after?: string;
  limit?: number;
}

export interface AttachmentInput {
  fileName: string;
  contentType?: string;
  dataBase64: string;
}

export interface DownloadedAttachment {
  fileName: string;
  contentType: string;
  dataBase64: string;
}

export interface LeastActiveGroup {
  id: string;
  name: string;
  lastActiveAt: number;
}

export interface OwnedGroup {
  id: string;
  name: string;
}

export interface ApiErrorShape {
  code: string;
  message: string;
  leastActiveGroups?: LeastActiveGroup[];
  ownedGroups?: OwnedGroup[];
  [key: string]: unknown;
}

export const LUME_MAX_GROUPS = 100;

export const api = {
  baseUrl: () => invoke<string>("api_base_url"),
  authRestore: () => invoke<User | null>("auth_restore"),
  authProfile: () => invoke<MeResponse>("auth_profile"),
  updateProfile: (displayName?: string, bio?: string) =>
    invoke<MeResponse>("auth_update_profile", {
      displayName: displayName ?? null,
      bio: bio ?? null,
    }),
  avatarUpload: (contentType: string, dataBase64: string) =>
    invoke<MeResponse>("avatar_upload", { contentType, dataBase64 }),
  avatarDelete: () => invoke<MeResponse>("avatar_delete"),
  avatarGet: (userId: string) => invoke<DownloadedMedia>("avatar_get", { userId }),
  updateSettings: (input: {
    allowStrangerDm?: boolean;
    friendRequestPolicy?: FriendRequestPolicy;
  }) =>
    invoke<AuthSettings>("auth_update_settings", {
      allowStrangerDm: input.allowStrangerDm ?? null,
      friendRequestPolicy: input.friendRequestPolicy ?? null,
    }),
  getPresence: () => invoke<PresenceSettings>("presence_get"),
  updatePresence: (input: { status?: PresenceStatus; voiceVisible?: boolean }) =>
    invoke<PresenceSettings>("presence_update", {
      status: input.status ?? null,
      voiceVisible: input.voiceVisible ?? null,
    }),
  presenceHeartbeat: () => invoke<PresenceSettings>("presence_heartbeat"),
  searchUsers: (query: string) => invoke<SearchUser[]>("users_search", { query }),
  userProfile: (userId: string) => invoke<UserProfile>("user_profile", { userId }),
  listFriends: () => invoke<FriendsResponse>("friends_list"),
  createFriendRequest: (userId: string) =>
    invoke<FriendRequestEntry>("friend_request_create", { userId }),
  acceptFriendRequest: (requestId: string) =>
    invoke<void>("friend_request_accept", { requestId }),
  rejectFriendRequest: (requestId: string) =>
    invoke<void>("friend_request_reject", { requestId }),
  cancelFriendRequest: (requestId: string) =>
    invoke<void>("friend_request_cancel", { requestId }),
  deleteFriend: (friendId: string) => invoke<void>("friend_delete", { friendId }),
  deleteRejection: (applicantId: string) =>
    invoke<void>("friend_rejection_delete", { applicantId }),
  updateFriend: (friendId: string, remark?: string | null, groupId?: string | null) =>
    invoke<FriendUpdateResult>("friend_update", {
      friendId,
      remark: remark === undefined ? null : remark,
      groupId: groupId === undefined ? null : groupId,
    }),
  createFriendGroup: (name: string) =>
    invoke<FriendGroup>("friend_group_create", { name }),
  updateFriendGroup: (groupId: string, name: string) =>
    invoke<void>("friend_group_update", { groupId, name }),
  deleteFriendGroup: (groupId: string) =>
    invoke<void>("friend_group_delete", { groupId }),
  listDmThreads: () => invoke<DmThread[]>("dm_threads"),
  channelActivity: (since?: number) =>
    invoke<ChannelActivityResponse>("channel_activity", { since: since ?? null }),
  // 仅 Android 使用：把后台通知轮询所需的最小配置写到 session.json 同目录，
  // 供原生前台服务在 WebView 计时器暂停时继续轮询（桌面端为 no-op）。
  backgroundNotifySync: (ignoreDnd: boolean, cursor: number | null) =>
    invoke<void>("background_notify_sync", { ignoreDnd, cursor }),
  inviteFriendToVoice: (friendId: string, channelId: string) =>
    invoke<VoiceInvite>("invite_friend_to_voice", { friendId, channelId }),
  acceptVoiceInvite: (inviteId: string) =>
    invoke<VoiceInviteAccepted>("accept_voice_invite", { inviteId }),
  declineVoiceInvite: (inviteId: string) =>
    invoke<void>("decline_voice_invite", { inviteId }),
  listDmMessages: (peerId: string, query: { before?: string; after?: string; limit?: number } = {}) =>
    invoke<DmMessagePage>("dm_messages", {
      peerId,
      before: query.before ?? null,
      after: query.after ?? null,
      limit: query.limit ?? null,
    }),
  sendDm: (peerId: string, content: string) =>
    invoke<DmMessage>("dm_send", { peerId, content }),
  markDmRead: (peerId: string) => invoke<DmReadResult>("dm_mark_read", { peerId }),
  blockDmUser: (peerId: string) => invoke<DmBlockResult>("dm_block_user", { peerId }),
  unblockDmUser: (peerId: string) => invoke<DmBlockResult>("dm_unblock_user", { peerId }),
  reportDmUser: (peerId: string, category: string, note: string, messageId?: string | null) =>
    invoke<DmReportSubmitResult>("dm_report_user", {
      peerId,
      category,
      note,
      messageId: messageId ?? null,
    }),
  listDmNotices: () => invoke<DmNotice[]>("dm_notices"),
  readDmNotice: (noticeId: string) => invoke<void>("dm_notice_read", { noticeId }),
  adminDmReports: () => invoke<AdminDmReportsResponse>("admin_dm_reports"),
  resolveDmReport: (
    reportId: string,
    decision: "warning" | "restrict_dm" | "dismiss",
    note: string,
    durationSeconds?: number | null,
  ) =>
    invoke<DmResolveResult>("admin_dm_report_resolve", {
      reportId,
      decision,
      note,
      durationSeconds: durationSeconds ?? null,
    }),
  openDmWindow: (peerId: string) => invoke<void>("dm_window_open", { peerId }),
  dmWindowPeer: () => invoke<string | null>("dm_window_peer"),
  setDmWindowPinned: (pinned: boolean) => invoke<void>("dm_window_pin", { pinned }),
  closeDmWindow: () => invoke<void>("dm_window_close"),
  register: (input: { username: string; password: string; displayName: string }) =>
    invoke<User>("auth_register", { input }),
  login: (input: { username: string; password: string }) => invoke<User>("auth_login", { input }),
  logout: () => invoke<void>("auth_logout"),
  deleteAccount: (password: string) => invoke<void>("auth_delete_account", { password }),
  listGroups: () => invoke<Group[]>("groups_list"),
  createGroup: (input: {
    name: string;
    description: string;
    visibility: Visibility;
    retentionDays?: number | null;
  }) => invoke<Group>("groups_create", { input }),
  appConfig: () => invoke<AppConfig>("app_config"),
  setRetention: (groupId: string, retentionDays: number | null) =>
    invoke<Group>("group_set_retention", { groupId, retentionDays }),
  scheduleDissolve: (groupId: string, durationSeconds: number) =>
    invoke<DissolveResult>("group_schedule_dissolve", { groupId, durationSeconds }),
  cancelDissolve: (groupId: string) =>
    invoke<DissolveResult>("group_cancel_dissolve", { groupId }),
  exportGroupArchive: (groupId: string) =>
    invoke<ArchiveExportResult>("group_archive_export", { groupId }),
  searchGroups: (query: string) => invoke<SearchGroup[]>("groups_search", { query }),
  groupDetail: (groupId: string) => invoke<GroupDetail>("group_detail", { groupId }),
  groupIconUpload: (groupId: string, contentType: string, dataBase64: string) =>
    invoke<GroupDetail>("group_icon_upload", { groupId, contentType, dataBase64 }),
  groupIconDelete: (groupId: string) => invoke<GroupDetail>("group_icon_delete", { groupId }),
  groupIconGet: (groupId: string) => invoke<DownloadedMedia>("group_icon_get", { groupId }),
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
  muteMember: (groupId: string, userId: string, durationSeconds: number) =>
    invoke<number | null>("member_mute", { groupId, userId, durationSeconds }),
  unmuteMember: (groupId: string, userId: string) =>
    invoke<void>("member_unmute", { groupId, userId }),
  reportMember: (
    groupId: string,
    userId: string,
    category: string,
    detail: string,
    messageId?: string | null,
  ) =>
    invoke<ReportCreated>("member_report", {
      groupId,
      userId,
      category,
      detail,
      messageId: messageId ?? null,
    }),
  groupModeration: (groupId: string) =>
    invoke<GroupModeration>("group_moderation", { groupId }),
  resolveReport: (
    groupId: string,
    reportId: string,
    decision: string,
    note: string,
    durationSeconds?: number | null,
  ) =>
    invoke<number | null>("report_resolve", {
      groupId,
      reportId,
      decision,
      note,
      durationSeconds: durationSeconds ?? null,
    }),
  moderationNote: (groupId: string, userId: string, note: string) =>
    invoke<void>("moderation_note", { groupId, userId, note }),
  channelRtcToken: (channelId: string) =>
    invoke<RtcToken>("channel_rtc_token", { channelId }),
  listMessages: (channelId: string, query: ListMessagesQuery = {}) =>
    invoke<MessagePage>("chat_messages", { channelId, query }),
  sendMessage: (input: {
    channelId: string;
    content: string;
    replyToId?: string | null;
    attachments: AttachmentInput[];
  }) =>
    invoke<ChatMessage>("chat_send_message", {
      channelId: input.channelId,
      content: input.content,
      replyToId: input.replyToId ?? null,
      attachments: input.attachments,
    }),
  downloadAttachment: (attachmentId: string, fileName: string) =>
    invoke<DownloadedAttachment>("chat_download_attachment", { attachmentId, fileName }),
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

export function reportCategoryLabel(category: string): string {
  switch (category) {
    case "spam":
      return "垃圾广告";
    case "abuse":
      return "辱骂攻击";
    case "harassment":
      return "骚扰";
    default:
      return "其他";
  }
}

export function moderationDecisionLabel(decision: string | null | undefined): string {
  switch (decision) {
    case "warning":
      return "警告";
    case "mute":
      return "禁言";
    case "remove":
      return "移除成员";
    case "no_action":
      return "无需处理";
    default:
      return decision || "";
  }
}

export function moderationActionLabel(action: string): string {
  switch (action) {
    case "unmute":
      return "解除禁言";
    case "note":
      return "处理备注";
    default:
      return moderationDecisionLabel(action);
  }
}

export function visibilityLabel(visibility: Visibility): string {
  return visibility === "public" ? "公开" : "私密";
}

export function presenceLabel(status?: string | null): string {
  switch (status) {
    case "online":
      return "在线";
    case "idle":
      return "空闲";
    case "dnd":
      return "勿扰";
    case "invisible":
      return "隐身";
    default:
      return "离线";
  }
}

export function presenceDot(status?: string | null): string {
  switch (status) {
    case "online":
      return "online";
    case "idle":
      return "idle";
    case "dnd":
      return "dnd";
    default:
      return "offline";
  }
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
