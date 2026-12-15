// Lume Cloudflare Worker API — 第 2 步：账号与群组闭环
//
// 范围：注册登录、群组（公开/私密）、频道、一次性入群链接、加入群组、权限校验。
// 媒体（Agora Token）与聊天消息在后续步骤接入；本文件只包含业务状态与权限。
// 所有时间均为 Unix 毫秒；对外字段使用 camelCase。

import { buildRtcToken, validateAgoraCredentials } from "./agora_token";

export interface Env {
  DB: D1Database;
  FILES?: R2Bucket;
  MAX_GROUPS_PER_USER?: string;
  AUTH_TOKEN_TTL_DAYS?: string;
  AGORA_APP_ID?: string;
  AGORA_APP_CERTIFICATE?: string;
  AGORA_TOKEN_TTL_SECONDS?: string;
  MESSAGE_MAX_BYTES?: string;
}

type Role = "owner" | "admin" | "member";
type Visibility = "private" | "public";

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  password_hash: string;
  created_at: number;
  bio: string;
  allow_stranger_dm: number;
  friend_request_policy: FriendRequestPolicy;
  avatar_key: string | null;
  avatar_updated_at: number;
  is_admin: number;
  dm_restricted_until: number;
}

interface AuthContext {
  tokenHash: string;
  user: {
    id: string;
    username: string;
    displayName: string;
    bio: string;
    createdAt: number;
    avatarUpdatedAt: number;
    isAdmin: boolean;
    dmRestrictedUntil: number;
  };
}

type FriendRequestPolicy = "1d" | "7d" | "never";
type PresenceStatus = "online" | "idle" | "dnd" | "invisible";
const PRESENCE_STATUSES: PresenceStatus[] = ["online", "idle", "dnd", "invisible"];
const PRESENCE_ONLINE_WINDOW_MS = 5 * 60 * 1000;

interface PresenceRow {
  status: PresenceStatus;
  voice_visible: number;
  last_seen_at: number;
}

function presenceSelfDto(row?: PresenceRow | null): Record<string, unknown> {
  return {
    status: row?.status ?? "online",
    voiceVisible: row ? Boolean(row.voice_visible) : true,
  };
}

function visiblePresenceStatus(
  row: PresenceRow | null | undefined,
  now: number,
): "online" | "idle" | "dnd" | "offline" {
  if (!row || now - row.last_seen_at > PRESENCE_ONLINE_WINDOW_MS) return "offline";
  if (row.status === "invisible") return "offline";
  return row.status;
}

async function readPresence(env: Env, userId: string): Promise<PresenceRow | null> {
  return env.DB.prepare(
    "SELECT status, voice_visible, last_seen_at FROM user_presence WHERE user_id = ?",
  )
    .bind(userId)
    .first<PresenceRow>();
}

async function touchPresence(
  env: Env,
  userId: string,
  patch: { status?: PresenceStatus; voiceVisible?: boolean } = {},
  now = Date.now(),
): Promise<PresenceRow> {
  const current = await readPresence(env, userId);
  const next: PresenceRow = {
    status: patch.status ?? current?.status ?? "online",
    voice_visible:
      patch.voiceVisible === undefined
        ? (current?.voice_visible ?? 1)
        : patch.voiceVisible
          ? 1
          : 0,
    last_seen_at: now,
  };
  await env.DB.prepare(
    `INSERT INTO user_presence (user_id, status, voice_visible, last_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       status = excluded.status,
       voice_visible = excluded.voice_visible,
       last_seen_at = excluded.last_seen_at,
       updated_at = excluded.updated_at`,
  )
    .bind(userId, next.status, next.voice_visible, next.last_seen_at, now)
    .run();
  return next;
}

function userDto(user: AuthContext["user"]): Record<string, unknown> {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    bio: user.bio,
    createdAt: user.createdAt,
    avatarUpdatedAt: user.avatarUpdatedAt,
    isAdmin: user.isAdmin,
    dmRestrictedUntil: user.dmRestrictedUntil,
  };
}

function settingsDto(allowStrangerDm: number, friendRequestPolicy: FriendRequestPolicy): Record<string, unknown> {
  return {
    allowStrangerDm: Boolean(allowStrangerDm),
    friendRequestPolicy,
  };
}

class HttpError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function errorResponse(error: HttpError): Response {
  const body: Record<string, unknown> = { code: error.code, message: error.message };
  if (error.extra) Object.assign(body, error.extra);
  return json({ error: body }, error.status);
}

function envInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function groupsLimit(env: Env): number {
  return envInt(env.MAX_GROUPS_PER_USER, 100);
}

function tokenTtlMs(env: Env): number {
  return envInt(env.AUTH_TOKEN_TTL_DAYS, 30) * 24 * 60 * 60 * 1000;
}

function agoraTokenTtlSeconds(env: Env): number {
  return Math.min(envInt(env.AGORA_TOKEN_TTL_SECONDS, 3600), 24 * 60 * 60);
}

const MESSAGE_MAX_CHARS = 4000;
const MESSAGE_PAGE_DEFAULT = 30;
const MESSAGE_PAGE_MAX = 50;

function messageMaxBytes(env: Env): number {
  return envInt(env.MESSAGE_MAX_BYTES, 25 * 1024 * 1024);
}

function parseRetentionDays(value: unknown): number | null {
  if (value === undefined || value === null || value === "" || value === "forever") return null;
  const parsed = typeof value === "string" ? Number.parseInt(value, 10) : value;
  if (parsed === 30 || parsed === 90) return parsed;
  throw new HttpError(400, "validation_error", "消息保留期限只能是 30 天、90 天或永久");
}

// ---------------------------------------------------------------------------
// 编码 / 哈希 / 密码
// ---------------------------------------------------------------------------

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function randomToken(bytes = 32): string {
  return bytesToBase64Url(randomBytes(bytes));
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}

const PASSWORD_ITERATIONS = 100_000;

async function derivePasswordHash(password: string, saltHex: string): Promise<string> {
  const salt = new Uint8Array(saltHex.match(/.{2}/g)!.map((pair) => Number.parseInt(pair, 16)));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PASSWORD_ITERATIONS },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

async function hashPassword(password: string): Promise<string> {
  const saltHex = bytesToHex(randomBytes(16));
  const hashHex = await derivePasswordHash(password, saltHex);
  return `pbkdf2_sha256$${PASSWORD_ITERATIONS}$${saltHex}$${hashHex}`;
}

function timingSafeEqualText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return false;
  const iterations = Number.parseInt(parts[1], 10);
  if (iterations !== PASSWORD_ITERATIONS) return false;
  const candidate = await derivePasswordHash(password, parts[2]);
  return timingSafeEqualText(candidate, parts[3]);
}

// ---------------------------------------------------------------------------
// 输入校验
// ---------------------------------------------------------------------------

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 64 * 1024) {
    throw new HttpError(413, "payload_too_large", "请求体过大");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "请求体不是有效的 JSON");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "invalid_json", "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

function requireString(
  body: Record<string, unknown>,
  field: string,
  label: string,
  options: { min?: number; max?: number } = {},
): string {
  const raw = body[field];
  if (typeof raw !== "string") {
    throw new HttpError(400, "validation_error", `${label}不能为空`);
  }
  const value = raw.trim();
  const min = options.min ?? 1;
  const max = options.max ?? 200;
  if (value.length < min) {
    throw new HttpError(400, "validation_error", `${label}长度不能少于 ${min} 个字符`);
  }
  if (value.length > max) {
    throw new HttpError(400, "validation_error", `${label}长度不能超过 ${max} 个字符`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  field: string,
  label: string,
  options: { max?: number } = {},
): string {
  const raw = body[field];
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw new HttpError(400, "validation_error", `${label}格式无效`);
  }
  const value = raw.trim();
  const max = options.max ?? 200;
  if (value.length > max) {
    throw new HttpError(400, "validation_error", `${label}长度不能超过 ${max} 个字符`);
  }
  return value;
}

function parseVisibility(value: unknown): Visibility {
  if (value === undefined || value === null || value === "") return "private";
  if (value === "private" || value === "public") return value;
  throw new HttpError(400, "validation_error", "群组可见性只能是 private 或 public");
}

function validateUsername(raw: unknown): { username: string } {
  if (typeof raw !== "string") {
    throw new HttpError(400, "validation_error", "账号不能为空");
  }
  const username = raw.trim().toLowerCase();
  if (!/^[a-z0-9_]{3,20}$/.test(username)) {
    throw new HttpError(400, "validation_error", "账号需为 3-20 位字母、数字或下划线");
  }
  return { username };
}

function validatePassword(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new HttpError(400, "validation_error", "密码不能为空");
  }
  if (raw.length < 8 || raw.length > 72) {
    throw new HttpError(400, "validation_error", "密码长度需为 8-72 位");
  }
  return raw;
}

// ---------------------------------------------------------------------------
// 鉴权
// ---------------------------------------------------------------------------

async function authenticate(request: Request, env: Env): Promise<AuthContext> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) {
    throw new HttpError(401, "unauthorized", "请先登录");
  }
  const tokenHash = await sha256Hex(match[1]);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT s.token_hash, u.id, u.username, u.display_name, u.bio, u.created_at, u.avatar_updated_at,
            u.is_admin, u.dm_restricted_until
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(tokenHash, now)
    .first<{
      token_hash: string;
      id: string;
      username: string;
      display_name: string;
      bio: string;
      created_at: number;
      avatar_updated_at: number;
      is_admin: number;
      dm_restricted_until: number;
    }>();
  if (!row) {
    throw new HttpError(401, "unauthorized", "登录已失效，请重新登录");
  }
  return {
    tokenHash: row.token_hash,
    user: {
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      bio: row.bio ?? "",
      createdAt: row.created_at,
      avatarUpdatedAt: row.avatar_updated_at ?? 0,
      isAdmin: Boolean(row.is_admin),
      dmRestrictedUntil: row.dm_restricted_until ?? 0,
    },
  };
}

async function createSession(env: Env, db: D1Database, userId: string): Promise<string> {
  const token = randomToken(32);
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  await db
    .prepare(
      "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
    )
    .bind(tokenHash, userId, now, now + tokenTtlMs(env))
    .run();
  return token;
}

// ---------------------------------------------------------------------------
// 群组辅助
// ---------------------------------------------------------------------------

async function getMembership(
  env: Env,
  groupId: string,
  userId: string,
): Promise<{ role: Role; mutedUntil: number | null } | null> {
  const row = await env.DB.prepare(
    "SELECT role, muted_until FROM group_members WHERE group_id = ? AND user_id = ?",
  )
    .bind(groupId, userId)
    .first<{ role: Role; muted_until: number | null }>();
  return row ? { role: row.role, mutedUntil: row.muted_until ?? null } : null;
}

async function getUserDisplayName(env: Env, userId: string): Promise<string> {
  const row = await env.DB.prepare("SELECT display_name FROM users WHERE id = ?")
    .bind(userId)
    .first<{ display_name: string }>();
  return row?.display_name ?? "成员";
}

function activeMuteUntil(
  membership: { mutedUntil: number | null } | null | undefined,
  now = Date.now(),
): number | null {
  const mutedUntil = membership?.mutedUntil ?? null;
  return mutedUntil !== null && mutedUntil > now ? mutedUntil : null;
}

function throwIfMuted(membership: { mutedUntil: number | null } | null | undefined): void {
  const mutedUntil = activeMuteUntil(membership);
  if (mutedUntil !== null) {
    throw new HttpError(403, "muted", "你已被禁言，暂时无法发送消息或加入语音", { mutedUntil });
  }
}

async function isBanned(env: Env, groupId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS x FROM group_bans WHERE group_id = ? AND user_id = ?",
  )
    .bind(groupId, userId)
    .first<{ x: number }>();
  return Boolean(row);
}

// ---------------------------------------------------------------------------
// 群组解散预告（第 2.4 步）
// ---------------------------------------------------------------------------

async function deleteGroupObjects(env: Env, groupId: string): Promise<void> {
  const attachments = await env.DB.prepare(
    "SELECT storage_key FROM attachments WHERE group_id = ?",
  )
    .bind(groupId)
    .all<{ storage_key: string }>();
  for (const attachment of attachments.results ?? []) {
    try {
      await env.FILES.delete(attachment.storage_key);
    } catch (error) {
      console.error("dissolve: failed to delete attachment object", attachment.storage_key, error);
    }
  }
  const icon = await env.DB.prepare("SELECT icon_key FROM groups WHERE id = ?")
    .bind(groupId)
    .first<{ icon_key: string | null }>();
  if (icon?.icon_key) {
    try {
      await env.FILES.delete(icon.icon_key);
    } catch (error) {
      console.error("dissolve: failed to delete group icon object", icon.icon_key, error);
    }
  }
}

async function purgeGroup(env: Env, groupId: string): Promise<void> {
  await deleteGroupObjects(env, groupId);
  await env.DB.prepare("DELETE FROM groups WHERE id = ?").bind(groupId).run();
}

async function purgeDueGroups(env: Env): Promise<void> {
  const now = Date.now();
  const due = await env.DB.prepare(
    "SELECT id FROM groups WHERE dissolve_at IS NOT NULL AND dissolve_at <= ?",
  )
    .bind(now)
    .all<{ id: string }>();
  for (const row of due.results ?? []) {
    await purgeGroup(env, row.id);
  }
}

async function requireMember(
  env: Env,
  groupId: string,
  userId: string,
): Promise<{ role: Role; mutedUntil: number | null; group: GroupRow }> {
  const group = await env.DB.prepare(
    `SELECT id, name, description, visibility, owner_id, created_at, retention_days,
            dissolve_at, dissolve_revoked, icon_key, icon_updated_at
       FROM groups WHERE id = ?`,
  )
    .bind(groupId)
    .first<GroupRow>();
  if (!group) {
    throw new HttpError(404, "group_not_found", "群组不存在或你没有访问权限");
  }
  if (group.dissolve_at !== null && group.dissolve_at <= Date.now()) {
    // 到期即视为已解散：删除云端数据并保持「群组不存在」的统一返回。
    await purgeGroup(env, groupId);
    throw new HttpError(404, "group_not_found", "群组不存在或你没有访问权限");
  }
  const membership = await getMembership(env, groupId, userId);
  if (!membership) {
    // 非成员（包括被移除进入黑名单者）看不到群组存在
    throw new HttpError(404, "group_not_found", "群组不存在或你没有访问权限");
  }
  return { role: membership.role, mutedUntil: membership.mutedUntil, group };
}

function requireManager(role: Role): void {
  if (role !== "owner" && role !== "admin") {
    throw new HttpError(403, "forbidden", "仅群主或管理员可以执行此操作");
  }
}

async function groupLimitError(env: Env, userId: string): Promise<HttpError> {
  const rows = await env.DB.prepare(
    `SELECT g.id, g.name, gm.last_active_at
       FROM group_members gm JOIN groups g ON g.id = gm.group_id
      WHERE gm.user_id = ?
      ORDER BY gm.last_active_at ASC, gm.joined_at ASC
      LIMIT 5`,
  )
    .bind(userId)
    .all<{ id: string; name: string; last_active_at: number }>();
  return new HttpError(
    409,
    "group_limit_reached",
    `加入的群组数量已达上限（${groupsLimit(env)} 个），请先退出不活跃的群组`,
    {
      leastActiveGroups: (rows.results ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        lastActiveAt: row.last_active_at,
      })),
    },
  );
}

async function ensureGroupQuota(env: Env, userId: string): Promise<void> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM group_members WHERE user_id = ?",
  )
    .bind(userId)
    .first<{ count: number }>();
  if ((row?.count ?? 0) >= groupsLimit(env)) {
    throw await groupLimitError(env, userId);
  }
}

interface GroupRow {
  id: string;
  name: string;
  description: string;
  visibility: Visibility;
  owner_id: string;
  created_at: number;
  retention_days: number | null;
  dissolve_at: number | null;
  dissolve_revoked: number;
  icon_key: string | null;
  icon_updated_at: number;
}

async function groupSummary(
  env: Env,
  groupId: string,
  userId: string,
): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare(
    `SELECT g.id, g.name, g.description, g.visibility, g.owner_id, g.created_at, g.retention_days,
            g.dissolve_at, g.dissolve_revoked, g.icon_updated_at,
            gm.role, gm.joined_at,
            (SELECT COUNT(*) FROM group_members m2 WHERE m2.group_id = g.id) AS member_count,
            (SELECT COUNT(*) FROM channels c WHERE c.group_id = g.id) AS channel_count
       FROM groups g JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = ?
      WHERE g.id = ?`,
  )
    .bind(userId, groupId)
    .first<{
      id: string;
      name: string;
      description: string;
      visibility: Visibility;
      owner_id: string;
      created_at: number;
      retention_days: number | null;
      dissolve_at: number | null;
      dissolve_revoked: number;
      icon_updated_at: number;
      role: Role;
      joined_at: number;
      member_count: number;
      channel_count: number;
    }>();
  if (!row) {
    throw new HttpError(404, "group_not_found", "群组不存在或你没有访问权限");
  }
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    visibility: row.visibility,
    ownerId: row.owner_id,
    role: row.role,
    memberCount: row.member_count,
    channelCount: row.channel_count,
    joinedAt: row.joined_at,
    createdAt: row.created_at,
    retentionDays: row.retention_days,
    dissolveAt: row.dissolve_at ?? null,
    dissolveRevoked: Boolean(row.dissolve_revoked),
    iconUpdatedAt: row.icon_updated_at ?? 0,
  };
}

async function addSystemMessage(
  env: Env,
  groupId: string,
  actorId: string | null,
  payload: Record<string, unknown>,
): Promise<void> {
  const channel = await env.DB.prepare(
    "SELECT id FROM channels WHERE group_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 1",
  )
    .bind(groupId)
    .first<{ id: string }>();
  if (!channel) return;
  await env.DB.prepare(
    `INSERT INTO messages (id, group_id, channel_id, author_id, kind, content, created_at)
     VALUES (?, ?, ?, ?, 'system', ?, ?)`,
  )
    .bind(
      crypto.randomUUID(),
      groupId,
      channel.id,
      actorId,
      JSON.stringify(payload),
      Date.now(),
    )
    .run();
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

// ---------------------------------------------------------------------------
// 文字聊天、引用、附件与保留期限（第 7 步）
// ---------------------------------------------------------------------------

interface ChannelRow {
  id: string;
  group_id: string;
  name: string;
}

interface MessageQueryRow {
  id: string;
  group_id: string;
  channel_id: string;
  author_id: string | null;
  kind: "user" | "system";
  content: string;
  created_at: number;
  reply_to_id: string | null;
  expired_at: number | null;
  author_name: string | null;
  author_username: string | null;
  author_avatar_updated_at: number | null;
  reply_id: string | null;
  reply_kind: string | null;
  reply_content: string | null;
  reply_expired_at: number | null;
  reply_created_at: number | null;
  reply_author_name: string | null;
}

interface AttachmentRow {
  id: string;
  message_id: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
}

const MESSAGE_SELECT = `
  SELECT m.id, m.group_id, m.channel_id, m.author_id, m.kind, m.content, m.created_at,
         m.reply_to_id, m.expired_at,
         u.display_name AS author_name, u.username AS author_username,
         u.avatar_updated_at AS author_avatar_updated_at,
         r.id AS reply_id, r.kind AS reply_kind, r.content AS reply_content,
         r.expired_at AS reply_expired_at, r.created_at AS reply_created_at,
         ru.display_name AS reply_author_name
    FROM messages m
    LEFT JOIN users u ON u.id = m.author_id
    LEFT JOIN messages r ON r.id = m.reply_to_id
    LEFT JOIN users ru ON ru.id = r.author_id`;

async function requireChannel(
  env: Env,
  channelId: string,
  userId: string,
): Promise<{ channel: ChannelRow; role: Role; mutedUntil: number | null; group: GroupRow }> {
  const channel = await env.DB.prepare(
    "SELECT id, group_id, name FROM channels WHERE id = ?",
  )
    .bind(channelId)
    .first<ChannelRow>();
  if (!channel) {
    throw new HttpError(404, "channel_not_found", "频道不存在或你没有访问权限");
  }
  try {
    const membership = await requireMember(env, channel.group_id, userId);
    return { channel, ...membership };
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new HttpError(404, "channel_not_found", "频道不存在或你没有访问权限");
    }
    throw error;
  }
}

function safeJson(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

function truncatePreview(content: string, max = 140): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized;
}

function messageDto(row: MessageQueryRow, attachments: AttachmentRow[]): Record<string, unknown> {
  let replyTo: Record<string, unknown> | null = null;
  if (row.reply_to_id) {
    if (row.reply_id === null || row.reply_expired_at !== null) {
      replyTo = { id: row.reply_to_id, expired: true };
    } else {
      replyTo = {
        id: row.reply_to_id,
        expired: false,
        authorName: row.reply_author_name,
        preview:
          row.reply_kind === "system"
            ? "系统消息"
            : truncatePreview(row.reply_content ?? "") || "[附件]",
        createdAt: row.reply_created_at,
      };
    }
  }
  return {
    id: row.id,
    channelId: row.channel_id,
    groupId: row.group_id,
    kind: row.kind,
    content: row.kind === "user" ? row.content : null,
    system: row.kind === "system" ? safeJson(row.content) : null,
    author: row.author_id
      ? {
          id: row.author_id,
          username: row.author_username ?? "",
          displayName: row.author_name ?? "",
          avatarUpdatedAt: row.author_avatar_updated_at ?? 0,
        }
      : null,
    replyTo,
    attachments: attachments.map((attachment) => ({
      id: attachment.id,
      fileName: attachment.file_name,
      contentType: attachment.content_type,
      sizeBytes: attachment.size_bytes,
    })),
    createdAt: row.created_at,
  };
}

async function attachmentsByMessage(
  env: Env,
  messageIds: string[],
): Promise<Map<string, AttachmentRow[]>> {
  const result = new Map<string, AttachmentRow[]>();
  if (messageIds.length === 0) return result;
  const placeholders = messageIds.map(() => "?").join(", ");
  const rows = await env.DB.prepare(
    `SELECT id, message_id, file_name, content_type, size_bytes
       FROM attachments WHERE message_id IN (${placeholders})
      ORDER BY created_at ASC, rowid ASC`,
  )
    .bind(...messageIds)
    .all<AttachmentRow>();
  for (const row of rows.results ?? []) {
    const list = result.get(row.message_id) ?? [];
    list.push(row);
    result.set(row.message_id, list);
  }
  return result;
}

async function getMessageById(env: Env, messageId: string): Promise<Record<string, unknown> | null> {
  const row = await env.DB.prepare(`${MESSAGE_SELECT} WHERE m.id = ?`)
    .bind(messageId)
    .first<MessageQueryRow>();
  if (!row) return null;
  const attachments = await attachmentsByMessage(env, [row.id]);
  return messageDto(row, attachments.get(row.id) ?? []);
}

async function cleanupGroupMessages(
  env: Env,
  groupId: string,
  retentionDays: number,
): Promise<void> {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  for (;;) {
    const expired = await env.DB.prepare(
      "SELECT id FROM messages WHERE group_id = ? AND created_at < ? AND expired_at IS NULL LIMIT 200",
    )
      .bind(groupId, cutoff)
      .all<{ id: string }>();
    const ids = (expired.results ?? []).map((row) => row.id);
    if (ids.length === 0) break;
    const placeholders = ids.map(() => "?").join(", ");
    const attachments = await env.DB.prepare(
      `SELECT storage_key FROM attachments WHERE message_id IN (${placeholders})`,
    )
      .bind(...ids)
      .all<{ storage_key: string }>();
    const keys = (attachments.results ?? []).map((row) => row.storage_key);
    if (env.FILES && keys.length > 0) {
      await env.FILES.delete(keys);
    }
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM attachments WHERE message_id IN (${placeholders})`).bind(...ids),
      env.DB.prepare(
        `UPDATE messages SET content = '', expired_at = ? WHERE id IN (${placeholders})`,
      ).bind(Date.now(), ...ids),
    ]);
    if (ids.length < 200) break;
  }
}

async function applyGroupRetention(env: Env, groupId: string): Promise<void> {
  const row = await env.DB.prepare("SELECT retention_days FROM groups WHERE id = ?")
    .bind(groupId)
    .first<{ retention_days: number | null }>();
  if (row && row.retention_days !== null) {
    await cleanupGroupMessages(env, groupId, row.retention_days);
  }
}

async function handleGetConfig(env: Env): Promise<Response> {
  return json({
    messageMaxBytes: messageMaxBytes(env),
    messageMaxChars: MESSAGE_MAX_CHARS,
    retentionOptions: [30, 90],
  });
}

async function handleListMessages(
  request: Request,
  env: Env,
  channelId: string,
  url: URL,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { channel } = await requireChannel(env, channelId, auth.user.id);
  await applyGroupRetention(env, channel.group_id);

  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(limitRaw, 1), MESSAGE_PAGE_MAX)
    : MESSAGE_PAGE_DEFAULT;
  const before = url.searchParams.get("before");
  const after = url.searchParams.get("after");
  if (before && after) {
    throw new HttpError(400, "validation_error", "before 与 after 不能同时使用");
  }
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length > 100) {
    throw new HttpError(400, "validation_error", "搜索关键词过长");
  }
  const authorId = (url.searchParams.get("authorId") ?? "").trim();
  const from = Number.parseInt(url.searchParams.get("from") ?? "", 10);
  const to = Number.parseInt(url.searchParams.get("to") ?? "", 10);

  const where: string[] = ["m.channel_id = ?", "m.expired_at IS NULL"];
  const binds: unknown[] = [channelId];
  if (q) {
    where.push("m.kind = 'user'", "m.content LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLike(q)}%`);
  }
  if (authorId) {
    where.push("m.author_id = ?");
    binds.push(authorId);
  }
  if (Number.isFinite(from)) {
    where.push("m.created_at >= ?");
    binds.push(from);
  }
  if (Number.isFinite(to)) {
    where.push("m.created_at <= ?");
    binds.push(to);
  }

  let cursorRow: { created_at: number; rid: number } | null = null;
  const cursorId = before ?? after;
  if (cursorId) {
    cursorRow =
      (await env.DB.prepare(
        "SELECT created_at, rowid AS rid FROM messages WHERE id = ? AND channel_id = ?",
      )
        .bind(cursorId, channelId)
        .first<{ created_at: number; rid: number }>()) ?? null;
    if (!cursorRow) {
      throw new HttpError(400, "invalid_cursor", "分页游标无效");
    }
  }

  let orderSql: string;
  if (after && cursorRow) {
    where.push("(m.created_at > ? OR (m.created_at = ? AND m.rowid > ?))");
    binds.push(cursorRow.created_at, cursorRow.created_at, cursorRow.rid);
    orderSql = "ORDER BY m.created_at ASC, m.rowid ASC";
  } else if (before && cursorRow) {
    where.push("(m.created_at < ? OR (m.created_at = ? AND m.rowid < ?))");
    binds.push(cursorRow.created_at, cursorRow.created_at, cursorRow.rid);
    orderSql = "ORDER BY m.created_at DESC, m.rowid DESC";
  } else {
    orderSql = "ORDER BY m.created_at DESC, m.rowid DESC";
  }

  const rows = await env.DB.prepare(
    `${MESSAGE_SELECT} WHERE ${where.join(" AND ")} ${orderSql} LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<MessageQueryRow>();
  const raw = rows.results ?? [];
  const hasMore = raw.length > limit;
  let page = raw.slice(0, limit);
  let nextCursor: string | null = null;
  if (!after) {
    page = page.reverse();
    if (hasMore && page.length > 0) nextCursor = page[0].id;
  }
  const attachments = await attachmentsByMessage(
    env,
    page.map((row) => row.id),
  );
  return json({
    messages: page.map((row) => messageDto(row, attachments.get(row.id) ?? [])),
    nextCursor,
    hasMore,
  });
}

async function handleSendMessage(
  request: Request,
  env: Env,
  channelId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { channel, mutedUntil } = await requireChannel(env, channelId, auth.user.id);
  throwIfMuted({ mutedUntil });
  await applyGroupRetention(env, channel.group_id);

  let content = "";
  let replyToId = "";
  let files: File[] = [];
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.startsWith("multipart/form-data")) {
    const form = await request.formData();
    const rawContent = form.get("content");
    const rawReply = form.get("replyToId");
    content = typeof rawContent === "string" ? rawContent.trim() : "";
    replyToId = typeof rawReply === "string" ? rawReply.trim() : "";
    const entries = (form as unknown as { getAll(name: string): unknown[] }).getAll("files");
    files = entries.filter(
      (item): item is File =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as File).arrayBuffer === "function",
    );
  } else {
    const body = await readJson(request);
    content = typeof body.content === "string" ? body.content.trim() : "";
    replyToId = typeof body.replyToId === "string" ? body.replyToId.trim() : "";
  }

  if (!content && files.length === 0) {
    throw new HttpError(400, "validation_error", "消息不能为空");
  }
  if (files.some((file) => file.size === 0)) {
    throw new HttpError(400, "validation_error", "不能上传空文件");
  }
  if (content.length > MESSAGE_MAX_CHARS) {
    throw new HttpError(400, "validation_error", `消息长度不能超过 ${MESSAGE_MAX_CHARS} 个字符`);
  }
  if (replyToId) {
    const target = await env.DB.prepare(
      "SELECT id FROM messages WHERE id = ? AND channel_id = ? AND expired_at IS NULL",
    )
      .bind(replyToId, channelId)
      .first<{ id: string }>();
    if (!target) {
      throw new HttpError(404, "reply_not_found", "引用的消息不存在或已过期");
    }
  }

  const maxBytes = messageMaxBytes(env);
  let totalBytes = new TextEncoder().encode(content).byteLength;
  for (const file of files) totalBytes += file.size;
  if (totalBytes > maxBytes) {
    throw new HttpError(413, "message_too_large", "单条消息超过大小上限", { maxBytes });
  }
  if (files.length > 0 && !env.FILES) {
    throw new HttpError(503, "file_storage_not_configured", "文件存储尚未配置");
  }

  const now = Date.now();
  const messageId = crypto.randomUUID();
  const uploadedKeys: string[] = [];
  const attachmentRows: Array<{
    id: string;
    fileName: string;
    contentType: string;
    sizeBytes: number;
    storageKey: string;
  }> = [];
  try {
    for (const file of files) {
      const id = crypto.randomUUID();
      const fileName =
        (file.name || "file").replace(/[\u0000-\u001f\\/]/g, "_").trim().slice(0, 200) || "file";
      const fileType = (file.type || "application/octet-stream").slice(0, 120);
      const bytes = await file.arrayBuffer();
      if (bytes.byteLength === 0) continue;
      const storageKey = `attachments/${channel.group_id}/${channelId}/${messageId}/${id}`;
      if (env.FILES) {
        await env.FILES.put(storageKey, bytes, {
          httpMetadata: { contentType: fileType },
          customMetadata: { fileName, messageId },
        });
        uploadedKeys.push(storageKey);
      }
      attachmentRows.push({
        id,
        fileName,
        contentType: fileType,
        sizeBytes: bytes.byteLength,
        storageKey,
      });
    }
    const statements = [
      env.DB.prepare(
        `INSERT INTO messages (id, group_id, channel_id, author_id, kind, content, created_at, reply_to_id)
         VALUES (?, ?, ?, ?, 'user', ?, ?, ?)`,
      ).bind(
        messageId,
        channel.group_id,
        channelId,
        auth.user.id,
        content,
        now,
        replyToId || null,
      ),
      env.DB.prepare(
        "UPDATE group_members SET last_active_at = ? WHERE group_id = ? AND user_id = ?",
      ).bind(now, channel.group_id, auth.user.id),
      ...attachmentRows.map((attachment) =>
        env.DB.prepare(
          `INSERT INTO attachments (id, message_id, group_id, channel_id, uploader_id, file_name, content_type, size_bytes, storage_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          attachment.id,
          messageId,
          channel.group_id,
          channelId,
          auth.user.id,
          attachment.fileName,
          attachment.contentType,
          attachment.sizeBytes,
          attachment.storageKey,
          now,
        ),
      ),
    ];
    await env.DB.batch(statements);
  } catch (error) {
    if (env.FILES && uploadedKeys.length > 0) {
      await env.FILES.delete(uploadedKeys).catch(() => undefined);
    }
    throw error;
  }

  const message = await getMessageById(env, messageId);
  return json({ message }, 201);
}

async function handleDownloadAttachment(
  request: Request,
  env: Env,
  attachmentId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const row = await env.DB.prepare(
    `SELECT a.id, a.group_id, a.file_name, a.content_type, a.storage_key
       FROM attachments a JOIN messages m ON m.id = a.message_id
      WHERE a.id = ? AND m.expired_at IS NULL`,
  )
    .bind(attachmentId)
    .first<{
      id: string;
      group_id: string;
      file_name: string;
      content_type: string;
      storage_key: string;
    }>();
  if (!row) {
    throw new HttpError(404, "attachment_not_found", "附件不存在或已过期");
  }
  try {
    await requireMember(env, row.group_id, auth.user.id);
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new HttpError(404, "attachment_not_found", "附件不存在或已过期");
    }
    throw error;
  }
  if (!env.FILES) {
    throw new HttpError(503, "file_storage_not_configured", "文件存储尚未配置");
  }
  const object = await env.FILES.get(row.storage_key);
  if (!object) {
    throw new HttpError(404, "attachment_not_found", "附件不存在或已过期");
  }
  return new Response(object.body, {
    headers: {
      "content-type": row.content_type,
      "content-disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(row.file_name)}`,
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

// ---------------------------------------------------------------------------
// 头像与群组图标（§2.6）——上传/读取/移除
// ---------------------------------------------------------------------------

const MEDIA_MAX_BYTES = 2 * 1024 * 1024;

function detectImageType(bytes: Uint8Array): { mime: string; ext: string } | null {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}

async function readUploadedImage(
  request: Request,
): Promise<{ bytes: ArrayBuffer; mime: string; ext: string }> {
  const contentType = (request.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("multipart/form-data")) {
    throw new HttpError(400, "validation_error", "请选择要上传的图片");
  }
  const form = await request.formData();
  const raw = form.get("file");
  if (raw === null || typeof raw !== "object" || typeof (raw as File).arrayBuffer !== "function") {
    throw new HttpError(400, "validation_error", "请选择要上传的图片");
  }
  const file = raw as File;
  if (file.size === 0) {
    throw new HttpError(400, "validation_error", "图片不能为空");
  }
  if (file.size > MEDIA_MAX_BYTES) {
    throw new HttpError(413, "media_too_large", "图片不能超过 2 MB", { maxBytes: MEDIA_MAX_BYTES });
  }
  const bytes = await file.arrayBuffer();
  const detected = detectImageType(new Uint8Array(bytes));
  if (!detected) {
    throw new HttpError(400, "unsupported_media_type", "仅支持 PNG、JPEG 或 WebP 图片");
  }
  return { bytes, mime: detected.mime, ext: detected.ext };
}

async function mediaResponse(env: Env, key: string): Promise<Response> {
  if (!env.FILES) {
    throw new HttpError(503, "file_storage_not_configured", "文件存储尚未配置");
  }
  const object = await env.FILES.get(key);
  if (!object) {
    throw new HttpError(404, "media_not_found", "图片不存在");
  }
  return new Response(object.body, {
    headers: {
      "content-type": object.httpMetadata?.contentType ?? "application/octet-stream",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

async function handleUploadAvatar(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!env.FILES) {
    throw new HttpError(503, "file_storage_not_configured", "文件存储尚未配置");
  }
  const { bytes, mime, ext } = await readUploadedImage(request);
  const old = await env.DB.prepare("SELECT avatar_key FROM users WHERE id = ?")
    .bind(auth.user.id)
    .first<{ avatar_key: string | null }>();
  const key = `avatars/${auth.user.id}/${crypto.randomUUID()}.${ext}`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
  try {
    await env.DB.prepare("UPDATE users SET avatar_key = ?, avatar_updated_at = ? WHERE id = ?")
      .bind(key, Date.now(), auth.user.id)
      .run();
  } catch (error) {
    await env.FILES.delete(key).catch(() => undefined);
    throw error;
  }
  if (old?.avatar_key) {
    await env.FILES.delete(old.avatar_key).catch(() => undefined);
  }
  return handleMe(request, env);
}

async function handleDeleteAvatar(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const old = await env.DB.prepare("SELECT avatar_key FROM users WHERE id = ?")
    .bind(auth.user.id)
    .first<{ avatar_key: string | null }>();
  await env.DB.prepare("UPDATE users SET avatar_key = NULL, avatar_updated_at = 0 WHERE id = ?")
    .bind(auth.user.id)
    .run();
  if (old?.avatar_key && env.FILES) {
    await env.FILES.delete(old.avatar_key).catch(() => undefined);
  }
  return handleMe(request, env);
}

async function handleGetUserAvatar(
  request: Request,
  env: Env,
  userId: string,
): Promise<Response> {
  await authenticate(request, env);
  const row = await env.DB.prepare("SELECT avatar_key FROM users WHERE id = ?")
    .bind(userId)
    .first<{ avatar_key: string | null }>();
  if (!row) {
    throw new HttpError(404, "user_not_found", "用户不存在");
  }
  if (!row.avatar_key) {
    throw new HttpError(404, "avatar_not_found", "该用户尚未设置头像");
  }
  return mediaResponse(env, row.avatar_key);
}

async function handleUploadGroupIcon(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role, group } = await requireMember(env, groupId, auth.user.id);
  if (role !== "owner") {
    throw new HttpError(403, "forbidden", "仅群主可以修改群组图标");
  }
  if (!env.FILES) {
    throw new HttpError(503, "file_storage_not_configured", "文件存储尚未配置");
  }
  const { bytes, mime, ext } = await readUploadedImage(request);
  const key = `group-icons/${groupId}/${crypto.randomUUID()}.${ext}`;
  await env.FILES.put(key, bytes, { httpMetadata: { contentType: mime } });
  try {
    await env.DB.prepare("UPDATE groups SET icon_key = ?, icon_updated_at = ? WHERE id = ?")
      .bind(key, Date.now(), groupId)
      .run();
  } catch (error) {
    await env.FILES.delete(key).catch(() => undefined);
    throw error;
  }
  if (group.icon_key) {
    await env.FILES.delete(group.icon_key).catch(() => undefined);
  }
  return handleGetGroup(request, env, groupId);
}

async function handleDeleteGroupIcon(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role, group } = await requireMember(env, groupId, auth.user.id);
  if (role !== "owner") {
    throw new HttpError(403, "forbidden", "仅群主可以修改群组图标");
  }
  await env.DB.prepare("UPDATE groups SET icon_key = NULL, icon_updated_at = 0 WHERE id = ?")
    .bind(groupId)
    .run();
  if (group.icon_key && env.FILES) {
    await env.FILES.delete(group.icon_key).catch(() => undefined);
  }
  return handleGetGroup(request, env, groupId);
}

async function handleGetGroupIcon(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  await authenticate(request, env);
  const group = await env.DB.prepare("SELECT icon_key FROM groups WHERE id = ?")
    .bind(groupId)
    .first<{ icon_key: string | null }>();
  if (!group) {
    throw new HttpError(404, "group_not_found", "群组不存在");
  }
  if (!group.icon_key) {
    throw new HttpError(404, "group_icon_not_found", "该群组尚未设置图标");
  }
  return mediaResponse(env, group.icon_key);
}

async function handleSetRetention(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  const body = await readJson(request);
  if (!Object.prototype.hasOwnProperty.call(body, "retentionDays")) {
    throw new HttpError(400, "validation_error", "缺少 retentionDays");
  }
  const retentionDays = parseRetentionDays(body.retentionDays);
  await env.DB.prepare("UPDATE groups SET retention_days = ? WHERE id = ?")
    .bind(retentionDays, groupId)
    .run();
  if (retentionDays !== null) {
    await cleanupGroupMessages(env, groupId, retentionDays);
  }
  const group = await groupSummary(env, groupId, auth.user.id);
  return json({ group });
}

// ---------------------------------------------------------------------------
// 路由处理
// ---------------------------------------------------------------------------

async function handleRegister(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const { username } = validateUsername(body.username);
  const password = validatePassword(body.password);
  const displayName =
    body.displayName === undefined || body.displayName === null || body.displayName === ""
      ? username
      : requireString(body, "displayName", "昵称", { min: 1, max: 32 });

  const existing = await env.DB.prepare("SELECT id FROM users WHERE username = ?")
    .bind(username)
    .first<{ id: string }>();
  if (existing) {
    throw new HttpError(409, "username_taken", "该账号已被注册");
  }

  const now = Date.now();
  const userId = crypto.randomUUID();
  const passwordHash = await hashPassword(password);
  const existingAdmin = await env.DB.prepare(
    "SELECT 1 AS x FROM users WHERE is_admin = 1 LIMIT 1",
  ).first<{ x: number }>();
  const isAdmin = existingAdmin ? 0 : 1;
  try {
    await env.DB.prepare(
      "INSERT INTO users (id, username, display_name, password_hash, created_at, is_admin) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(userId, username, displayName, passwordHash, now, isAdmin)
      .run();
  } catch (error) {
    const message = String(error);
    if (message.includes("UNIQUE")) {
      throw new HttpError(409, "username_taken", "该账号已被注册");
    }
    throw error;
  }
  const token = await createSession(env, env.DB, userId);
  const presence = await touchPresence(env, userId, {}, now);
  return json(
    {
      token,
      user: {
        id: userId,
        username,
        displayName,
        bio: "",
        createdAt: now,
        avatarUpdatedAt: 0,
        isAdmin: Boolean(isAdmin),
        dmRestrictedUntil: 0,
      },
      settings: settingsDto(1, "1d"),
      presence: presenceSelfDto(presence),
    },
    201,
  );
}

async function handleLogin(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  const rawUsername = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const rawPassword = typeof body.password === "string" ? body.password : "";
  if (!rawUsername || !rawPassword) {
    throw new HttpError(400, "validation_error", "账号和密码不能为空");
  }
  const user = await env.DB.prepare(
    `SELECT id, username, display_name, password_hash, bio, allow_stranger_dm,
            friend_request_policy, created_at, avatar_updated_at, is_admin, dm_restricted_until
       FROM users WHERE username = ?`,
  )
    .bind(rawUsername)
    .first<UserRow>();
  if (!user || !(await verifyPassword(rawPassword, user.password_hash))) {
    throw new HttpError(401, "invalid_credentials", "账号或密码错误");
  }
  const token = await createSession(env, env.DB, user.id);
  const presence = await touchPresence(env, user.id);
  return json({
    token,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      bio: user.bio ?? "",
      createdAt: user.created_at,
      avatarUpdatedAt: user.avatar_updated_at ?? 0,
      isAdmin: Boolean(user.is_admin),
      dmRestrictedUntil: user.dm_restricted_until ?? 0,
    },
    settings: settingsDto(user.allow_stranger_dm, user.friend_request_policy),
    presence: presenceSelfDto(presence),
  });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(auth.tokenHash),
    env.DB.prepare("DELETE FROM voice_sessions WHERE session_hash = ?").bind(auth.tokenHash),
  ]);
  const remaining = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM sessions WHERE user_id = ? AND expires_at > ?",
  )
    .bind(auth.user.id, Date.now())
    .first<{ count: number }>();
  if (!remaining || remaining.count === 0) {
    await env.DB.prepare(
      "UPDATE user_presence SET last_seen_at = 0, updated_at = ? WHERE user_id = ?",
    )
      .bind(Date.now(), auth.user.id)
      .run();
  }
  return json({ ok: true });
}

async function handleMe(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const row = await env.DB.prepare(
    "SELECT allow_stranger_dm, friend_request_policy FROM users WHERE id = ?",
  )
    .bind(auth.user.id)
    .first<{ allow_stranger_dm: number; friend_request_policy: FriendRequestPolicy }>();
  const presence = await touchPresence(env, auth.user.id);
  return json({
    user: userDto(auth.user),
    settings: settingsDto(row?.allow_stranger_dm ?? 1, row?.friend_request_policy ?? "1d"),
    presence: presenceSelfDto(presence),
  });
}

async function handleGetPresence(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const presence = await touchPresence(env, auth.user.id);
  return json({ presence: presenceSelfDto(presence) });
}

async function handleUpdatePresence(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const patch: { status?: PresenceStatus; voiceVisible?: boolean } = {};
  if (body.status !== undefined) {
    if (!PRESENCE_STATUSES.includes(body.status as PresenceStatus)) {
      throw new HttpError(400, "validation_error", "在线状态只能是 online、idle、dnd 或 invisible");
    }
    patch.status = body.status as PresenceStatus;
  }
  if (body.voiceVisible !== undefined) {
    if (typeof body.voiceVisible !== "boolean") {
      throw new HttpError(400, "validation_error", "语音状态可见性格式无效");
    }
    patch.voiceVisible = body.voiceVisible;
  }
  if (body.heartbeat !== undefined && typeof body.heartbeat !== "boolean") {
    throw new HttpError(400, "validation_error", "心跳标记格式无效");
  }
  const presence = await touchPresence(env, auth.user.id, patch);
  return json({ presence: presenceSelfDto(presence) });
}

async function handleListGroups(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  await purgeDueGroups(env);
  const rows = await env.DB.prepare(
    `SELECT g.id, g.name, g.description, g.visibility, g.owner_id, g.created_at,
            g.dissolve_at, g.dissolve_revoked, g.icon_updated_at,
            gm.role, gm.joined_at, gm.last_active_at,
            (SELECT COUNT(*) FROM group_members m2 WHERE m2.group_id = g.id) AS member_count,
            (SELECT COUNT(*) FROM channels c WHERE c.group_id = g.id) AS channel_count
       FROM groups g JOIN group_members gm ON gm.group_id = g.id AND gm.user_id = ?
      ORDER BY gm.last_active_at DESC, g.created_at DESC`,
  )
    .bind(auth.user.id)
    .all();
  const groups = (rows.results ?? []).map((raw) => {
    const row = raw as unknown as {
      id: string;
      name: string;
      description: string;
      visibility: Visibility;
      owner_id: string;
      created_at: number;
      dissolve_at: number | null;
      dissolve_revoked: number;
      icon_updated_at: number;
      role: Role;
      joined_at: number;
      last_active_at: number;
      member_count: number;
      channel_count: number;
    };
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      visibility: row.visibility,
      ownerId: row.owner_id,
      role: row.role,
      memberCount: row.member_count,
      channelCount: row.channel_count,
      joinedAt: row.joined_at,
      lastActiveAt: row.last_active_at,
      createdAt: row.created_at,
      dissolveAt: row.dissolve_at ?? null,
      dissolveRevoked: Boolean(row.dissolve_revoked),
      iconUpdatedAt: row.icon_updated_at ?? 0,
    };
  });
  return json({ groups });
}

async function handleCreateGroup(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const name = requireString(body, "name", "群组名称", { min: 1, max: 48 });
  const description = optionalString(body, "description", "群组简介", { max: 200 });
  const visibility = parseVisibility(body.visibility);
  const retentionDays = parseRetentionDays(body.retentionDays);

  await ensureGroupQuota(env, auth.user.id);

  const now = Date.now();
  const groupId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  try {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO groups (id, name, description, visibility, owner_id, created_at, retention_days)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(groupId, name, description, visibility, auth.user.id, now, retentionDays),
      env.DB.prepare(
        `INSERT INTO group_members (group_id, user_id, role, joined_at, last_active_at)
         VALUES (?, ?, 'owner', ?, ?)`,
      ).bind(groupId, auth.user.id, now, now),
      env.DB.prepare(
        `INSERT INTO channels (id, group_id, name, created_at, created_by)
         VALUES (?, ?, '大厅', ?, ?)`,
      ).bind(channelId, groupId, now, auth.user.id),
    ]);
  } catch (error) {
    throw error;
  }
  const group = await groupSummary(env, groupId, auth.user.id);
  return json({ group }, 201);
}

async function handleSearchGroups(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await authenticate(request, env);
  await purgeDueGroups(env);
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length === 0) {
    return json({ groups: [] });
  }
  if (q.length > 48) {
    throw new HttpError(400, "validation_error", "搜索关键词过长");
  }
  const pattern = `%${escapeLike(q)}%`;
  const rows = await env.DB.prepare(
    `SELECT g.id, g.name, g.description, g.icon_updated_at,
            (SELECT COUNT(*) FROM group_members m WHERE m.group_id = g.id) AS member_count,
            EXISTS(SELECT 1 FROM group_members m2 WHERE m2.group_id = g.id AND m2.user_id = ?) AS joined
       FROM groups g
      WHERE g.visibility = 'public'
        AND (g.name LIKE ? ESCAPE '\\' OR g.description LIKE ? ESCAPE '\\')
        AND NOT EXISTS (SELECT 1 FROM group_bans b WHERE b.group_id = g.id AND b.user_id = ?)
      ORDER BY g.created_at DESC
      LIMIT 20`,
  )
    .bind(auth.user.id, pattern, pattern, auth.user.id)
    .all();
  const groups = (rows.results ?? []).map((raw) => {
    const row = raw as unknown as {
      id: string;
      name: string;
      description: string;
      member_count: number;
      joined: number;
      icon_updated_at: number;
    };
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      memberCount: row.member_count,
      joined: Boolean(row.joined),
      iconUpdatedAt: row.icon_updated_at ?? 0,
    };
  });
  return json({ groups });
}

async function handleGetGroup(request: Request, env: Env, groupId: string): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role, group } = await requireMember(env, groupId, auth.user.id);

  const now = Date.now();
  const voiceNowSeconds = Math.floor(now / 1000);
  const [channelsResult, membersResult, eventsResult, countResult] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, created_at FROM channels WHERE group_id = ? ORDER BY created_at ASC, rowid ASC",
    )
      .bind(groupId)
      .all<{ id: string; name: string; created_at: number }>(),
    env.DB.prepare(
      `SELECT u.id, u.username, u.display_name, u.avatar_updated_at, gm.role, gm.joined_at, gm.muted_until,
              EXISTS (SELECT 1 FROM voice_sessions vs
                       WHERE vs.user_id = u.id AND vs.expires_at > ?) AS in_voice,
              up.status AS presence_status, up.voice_visible AS voice_visible, up.last_seen_at AS last_seen_at
         FROM group_members gm JOIN users u ON u.id = gm.user_id
         LEFT JOIN user_presence up ON up.user_id = u.id
        WHERE gm.group_id = ?
        ORDER BY CASE gm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                 u.display_name COLLATE NOCASE ASC`,
    )
    .bind(voiceNowSeconds, groupId)
      .all<{
        id: string;
        username: string;
        display_name: string;
        avatar_updated_at: number;
        role: Role;
        joined_at: number;
        muted_until: number | null;
        in_voice: number;
        presence_status: PresenceStatus | null;
        voice_visible: number | null;
        last_seen_at: number | null;
      }>(),
    env.DB.prepare(
      `SELECT id, channel_id, content, created_at FROM messages
        WHERE group_id = ? AND kind = 'system' AND expired_at IS NULL
        ORDER BY created_at DESC, rowid DESC LIMIT 20`,
    )
      .bind(groupId)
      .all<{ id: string; channel_id: string; content: string; created_at: number }>(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM group_members WHERE group_id = ?")
      .bind(groupId)
      .first<{ count: number }>(),
  ]);

  return json({
    group: {
      id: group.id,
      name: group.name,
      description: group.description,
      visibility: group.visibility,
      ownerId: group.owner_id,
      role,
      memberCount: countResult?.count ?? 0,
      createdAt: group.created_at,
      retentionDays: group.retention_days,
      dissolveAt: group.dissolve_at ?? null,
      dissolveRevoked: Boolean(group.dissolve_revoked),
      canRevokeDissolve: group.dissolve_at !== null && !group.dissolve_revoked,
      iconUpdatedAt: group.icon_updated_at ?? 0,
    },
    channels: (channelsResult.results ?? []).map((channel) => ({
      id: channel.id,
      name: channel.name,
      createdAt: channel.created_at,
    })),
    members: (membersResult.results ?? []).map((member) => ({
      id: member.id,
      username: member.username,
      displayName: member.display_name,
      avatarUpdatedAt: member.avatar_updated_at ?? 0,
      role: member.role,
      joinedAt: member.joined_at,
      mutedUntil:
        member.muted_until !== null && member.muted_until > now ? member.muted_until : null,
      inVoice:
        Boolean(member.in_voice) && (member.voice_visible === null || Boolean(member.voice_visible)),
      status: visiblePresenceStatus(
        member.presence_status === null
          ? null
          : {
              status: member.presence_status,
              voice_visible: member.voice_visible ?? 1,
              last_seen_at: member.last_seen_at ?? 0,
            },
        now,
      ),
    })),
    events: (eventsResult.results ?? []).map((event) => ({
      id: event.id,
      channelId: event.channel_id,
      content: event.content,
      createdAt: event.created_at,
    })),
  });
}

const DISSOLVE_DURATIONS = new Set([3600, 86400, 604800]);

async function handleScheduleDissolution(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role, group } = await requireMember(env, groupId, auth.user.id);
  if (role !== "owner") {
    throw new HttpError(403, "forbidden", "仅群主可以设置群组解散预告");
  }
  if (group.dissolve_at !== null) {
    throw new HttpError(409, "dissolve_already_scheduled", "该群组已设置解散预告");
  }
  const body = await readJson(request);
  const durationSeconds = body.durationSeconds;
  if (
    typeof durationSeconds !== "number" ||
    !Number.isInteger(durationSeconds) ||
    !DISSOLVE_DURATIONS.has(durationSeconds)
  ) {
    throw new HttpError(400, "validation_error", "解散预告时长只能是 1 小时、24 小时或 7 天");
  }
  const now = Date.now();
  const dissolveAt = now + durationSeconds * 1000;
  const result = await env.DB.prepare(
    `UPDATE groups
        SET dissolve_at = ?, dissolve_requested_at = ?
      WHERE id = ? AND dissolve_at IS NULL`,
  )
    .bind(dissolveAt, now, groupId)
    .run();
  const changes = Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (changes === 0) {
    throw new HttpError(409, "dissolve_already_scheduled", "该群组已设置解散预告");
  }
  await addSystemMessage(env, groupId, auth.user.id, {
    type: "dissolve_scheduled",
    actorId: auth.user.id,
    actorName: auth.user.displayName,
    durationSeconds,
    dissolveAt,
  });
  return json({
    ok: true,
    dissolveAt,
    dissolveRevoked: Boolean(group.dissolve_revoked),
  });
}

async function handleCancelDissolution(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role, group } = await requireMember(env, groupId, auth.user.id);
  if (role !== "owner") {
    throw new HttpError(403, "forbidden", "仅群主可以撤销群组解散预告");
  }
  if (group.dissolve_at === null) {
    throw new HttpError(409, "no_dissolve_scheduled", "当前没有解散预告");
  }
  if (group.dissolve_revoked) {
    throw new HttpError(409, "dissolve_revoke_exhausted", "解散预告只能撤销一次，无法再次撤销");
  }
  const result = await env.DB.prepare(
    `UPDATE groups
        SET dissolve_at = NULL, dissolve_requested_at = NULL, dissolve_revoked = 1
      WHERE id = ? AND dissolve_at IS NOT NULL AND dissolve_revoked = 0`,
  )
    .bind(groupId)
    .run();
  const changes = Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (changes === 0) {
    throw new HttpError(409, "dissolve_revoke_exhausted", "解散预告只能撤销一次，无法再次撤销");
  }
  await addSystemMessage(env, groupId, auth.user.id, {
    type: "dissolve_revoked",
    actorId: auth.user.id,
    actorName: auth.user.displayName,
  });
  return json({ ok: true, dissolveAt: null, dissolveRevoked: true });
}

async function handleExportArchive(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role, group } = await requireMember(env, groupId, auth.user.id);
  if (role !== "owner") {
    throw new HttpError(403, "forbidden", "仅群主可以导出完整群组归档");
  }
  const now = Date.now();
  const [channelsResult, membersResult, messagesResult, attachmentsResult, voiceResult, historyResult] =
    await Promise.all([
      env.DB.prepare(
        `SELECT c.id, c.name, c.created_at, c.created_by, u.username AS creator_username,
                u.display_name AS creator_display_name
           FROM channels c LEFT JOIN users u ON u.id = c.created_by
          WHERE c.group_id = ?
          ORDER BY c.created_at ASC, c.rowid ASC`,
      )
        .bind(groupId)
        .all<{
          id: string;
          name: string;
          created_at: number;
          created_by: string | null;
          creator_username: string | null;
          creator_display_name: string | null;
        }>(),
      env.DB.prepare(
        `SELECT u.id, u.username, u.display_name, gm.role, gm.joined_at, gm.muted_until
           FROM group_members gm JOIN users u ON u.id = gm.user_id
          WHERE gm.group_id = ?
          ORDER BY CASE gm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,
                   u.display_name COLLATE NOCASE ASC`,
      )
        .bind(groupId)
        .all<{
          id: string;
          username: string;
          display_name: string;
          role: Role;
          joined_at: number;
          muted_until: number | null;
        }>(),
      env.DB.prepare(
        `SELECT m.id, m.channel_id, m.author_id, m.kind, m.content, m.created_at,
                m.reply_to_id, m.expired_at,
                u.username AS author_username, u.display_name AS author_display_name
           FROM messages m LEFT JOIN users u ON u.id = m.author_id
          WHERE m.group_id = ?
          ORDER BY m.created_at ASC, m.rowid ASC`,
      )
        .bind(groupId)
        .all<{
          id: string;
          channel_id: string;
          author_id: string | null;
          kind: string;
          content: string;
          created_at: number;
          reply_to_id: string | null;
          expired_at: number | null;
          author_username: string | null;
          author_display_name: string | null;
        }>(),
      env.DB.prepare(
        `SELECT a.id, a.message_id, a.file_name, a.content_type, a.size_bytes
           FROM attachments a JOIN messages m ON m.id = a.message_id
          WHERE m.group_id = ?
          ORDER BY a.created_at ASC, a.rowid ASC`,
      )
        .bind(groupId)
        .all<{
          id: string;
          message_id: string;
          file_name: string;
          content_type: string;
          size_bytes: number;
        }>(),
      env.DB.prepare(
        `SELECT vs.channel_id, vs.user_id, vs.joined_at, vs.expires_at,
                u.username, u.display_name
           FROM voice_sessions vs JOIN users u ON u.id = vs.user_id
          WHERE vs.group_id = ? AND vs.expires_at > ?
          ORDER BY vs.joined_at ASC`,
      )
        .bind(groupId, Math.floor(now / 1000))
        .all<{
          channel_id: string;
          user_id: string;
          joined_at: number;
          expires_at: number;
          username: string;
          display_name: string;
        }>(),
      env.DB.prepare(
        `SELECT vh.id, vh.channel_id, vh.user_id, vh.action, vh.at,
                c.name AS channel_name, u.username, u.display_name
           FROM voice_history vh
           LEFT JOIN channels c ON c.id = vh.channel_id
           LEFT JOIN users u ON u.id = vh.user_id
          WHERE vh.group_id = ?
          ORDER BY vh.at ASC, vh.rowid ASC`,
      )
        .bind(groupId)
        .all<{
          id: string;
          channel_id: string;
          user_id: string | null;
          action: string;
          at: number;
          channel_name: string | null;
          username: string | null;
          display_name: string | null;
        }>(),
    ]);

  const attachmentsByMessage = new Map<string, Array<Record<string, unknown>>>();
  for (const attachment of attachmentsResult.results ?? []) {
    const list = attachmentsByMessage.get(attachment.message_id) ?? [];
    list.push({
      id: attachment.id,
      fileName: attachment.file_name,
      contentType: attachment.content_type,
      sizeBytes: attachment.size_bytes,
      localPath: null,
    });
    attachmentsByMessage.set(attachment.message_id, list);
  }
  const messages = (messagesResult.results ?? []).map((message) => ({
    id: message.id,
    channelId: message.channel_id,
    authorId: message.author_id,
    authorUsername: message.author_username,
    authorDisplayName: message.author_display_name,
    kind: message.kind,
    content: message.content,
    createdAt: message.created_at,
    replyToId: message.reply_to_id,
    expiredAt: message.expired_at,
    attachments: attachmentsByMessage.get(message.id) ?? [],
  }));
  const systemEvents = (messagesResult.results ?? [])
    .filter((message) => message.kind === "system")
    .map((message) => {
      let payload: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(message.content);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          payload = parsed as Record<string, unknown>;
        }
      } catch {
        payload = { raw: message.content };
      }
      return {
        id: message.id,
        channelId: message.channel_id,
        createdAt: message.created_at,
        type: typeof payload.type === "string" ? payload.type : "unknown",
        ...payload,
      };
    });
  const roleHistory = systemEvents.filter((event) =>
    ["member_role", "ownership_transfer", "invite_joined", "public_joined", "dissolve_scheduled", "dissolve_revoked"].includes(
      event.type,
    ),
  );
  return json({
    formatVersion: 1,
    exportedAt: now,
    group: {
      id: group.id,
      name: group.name,
      description: group.description,
      visibility: group.visibility,
      ownerId: group.owner_id,
      createdAt: group.created_at,
      retentionDays: group.retention_days,
      dissolveAt: group.dissolve_at ?? null,
      dissolveRevoked: Boolean(group.dissolve_revoked),
    },
    channels: (channelsResult.results ?? []).map((channel) => ({
      id: channel.id,
      name: channel.name,
      createdAt: channel.created_at,
      createdBy: channel.created_by,
      createdByUsername: channel.creator_username,
      createdByDisplayName: channel.creator_display_name,
    })),
    members: (membersResult.results ?? []).map((member) => ({
      id: member.id,
      username: member.username,
      displayName: member.display_name,
      role: member.role,
      joinedAt: member.joined_at,
      mutedUntil:
        member.muted_until !== null && member.muted_until > now ? member.muted_until : null,
    })),
    messages,
    systemEvents,
    roleHistory,
    voice: {
      sessions: (voiceResult.results ?? []).map((session) => ({
        channelId: session.channel_id,
        userId: session.user_id,
        username: session.username,
        displayName: session.display_name,
        joinedAt: session.joined_at,
        expiresAt: session.expires_at,
      })),
      history: (historyResult.results ?? []).map((entry) => ({
        id: entry.id,
        channelId: entry.channel_id,
        channelName: entry.channel_name,
        userId: entry.user_id,
        username: entry.username,
        displayName: entry.display_name,
        action: entry.action,
        at: entry.at,
      })),
    },
  });
}

async function handleCreateChannel(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  const body = await readJson(request);
  const name = requireString(body, "name", "频道名称", { min: 1, max: 32 });
  const existing = await env.DB.prepare(
    "SELECT id FROM channels WHERE group_id = ? AND name = ?",
  )
    .bind(groupId, name)
    .first<{ id: string }>();
  if (existing) {
    throw new HttpError(409, "channel_name_taken", "该群组中已存在同名频道");
  }
  const now = Date.now();
  const channelId = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO channels (id, group_id, name, created_at, created_by) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(channelId, groupId, name, now, auth.user.id)
    .run();
  return json({ channel: { id: channelId, name, createdAt: now } }, 201);
}

async function handleCreateRtcToken(
  request: Request,
  env: Env,
  channelId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const channel = await env.DB.prepare(
    "SELECT id, group_id, name FROM channels WHERE id = ?",
  )
    .bind(channelId)
    .first<{ id: string; group_id: string; name: string }>();
  if (!channel) {
    throw new HttpError(404, "channel_not_found", "频道不存在或你没有访问权限");
  }
  const membership = await requireMember(env, channel.group_id, auth.user.id);
  throwIfMuted(membership);

  const appId = (env.AGORA_APP_ID ?? "").trim();
  const appCertificate = (env.AGORA_APP_CERTIFICATE ?? "").trim();
  if (!appId || !appCertificate) {
    throw new HttpError(503, "agora_not_configured", "语音服务尚未配置，请联系管理员");
  }
  try {
    validateAgoraCredentials(appId, appCertificate);
  } catch (error) {
    console.error("Invalid Agora configuration:", error);
    throw new HttpError(503, "agora_not_configured", "语音服务尚未配置，请联系管理员");
  }

  const ttlSeconds = agoraTokenTtlSeconds(env);
  const result = await buildRtcToken({
    appId,
    appCertificate,
    channelName: channel.id,
    userAccount: auth.user.id,
    ttlSeconds,
  });

  // 语音会话租约：绑定当前登录设备会话（tokenHash）。同一账号只允许一个语音频道，
  // 新设备（不同登录会话）加入同一频道时替换旧租约；同一设备续签/重连沿用原租约。
  const now = Date.now();
  const existing = await env.DB.prepare(
    `SELECT channel_id, lease_id, session_hash FROM voice_sessions
      WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1`,
  )
    .bind(auth.user.id)
    .first<{ channel_id: string; lease_id: string; session_hash: string }>();
  let leaseId: string;
  let replaced = false;
  let leftChannelId: string | null = null;
  const historyStatements: D1PreparedStatement[] = [];
  const recordHistory = (historyChannelId: string, action: "joined" | "left" | "replaced") =>
    env.DB.prepare(
      `INSERT INTO voice_history (id, group_id, channel_id, user_id, action, at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      channel.group_id,
      historyChannelId,
      auth.user.id,
      action,
      now,
    );
  if (existing && existing.channel_id === channel.id && existing.session_hash === auth.tokenHash) {
    leaseId = existing.lease_id;
  } else {
    leaseId = crypto.randomUUID();
    replaced = Boolean(existing && existing.channel_id === channel.id);
    leftChannelId = existing && existing.channel_id !== channel.id ? existing.channel_id : null;
    if (existing && existing.channel_id !== channel.id) {
      historyStatements.push(recordHistory(existing.channel_id, "left"));
      historyStatements.push(recordHistory(channel.id, "joined"));
    } else if (replaced) {
      historyStatements.push(recordHistory(channel.id, "replaced"));
    } else {
      historyStatements.push(recordHistory(channel.id, "joined"));
    }
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM voice_sessions WHERE user_id = ? AND channel_id <> ?").bind(
      auth.user.id,
      channel.id,
    ),
    env.DB.prepare(
      `INSERT INTO voice_sessions
         (channel_id, user_id, group_id, lease_id, session_hash, joined_at, expires_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (channel_id, user_id) DO UPDATE SET
         group_id = excluded.group_id,
         lease_id = excluded.lease_id,
         session_hash = excluded.session_hash,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at,
         joined_at = CASE
           WHEN voice_sessions.lease_id = excluded.lease_id THEN voice_sessions.joined_at
           ELSE excluded.joined_at
         END`,
    ).bind(
      channel.id,
      auth.user.id,
      channel.group_id,
      leaseId,
      auth.tokenHash,
      now,
      result.expiresAt,
      now,
    ),
    ...historyStatements,
  ]);
  return json({
    rtc: {
      appId,
      channelName: channel.id,
      userAccount: auth.user.id,
      token: result.token,
      issuedAt: result.issuedAt,
      expiresAt: result.expiresAt,
      ttlSeconds,
      leaseId,
      replaced,
      leftChannelId,
    },
  });
}

async function handleVoiceState(
  request: Request,
  env: Env,
  channelId: string,
  url: URL,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const channel = await env.DB.prepare("SELECT id, group_id FROM channels WHERE id = ?")
    .bind(channelId)
    .first<{ id: string; group_id: string }>();
  if (!channel) {
    throw new HttpError(404, "channel_not_found", "频道不存在或你没有访问权限");
  }
  const membership = await getMembership(env, channel.group_id, auth.user.id);
  if (!membership) {
    // 成员被移除或退出群组：立即清除其语音租约，客户端下次轮询即退出语音。
    await env.DB.prepare("DELETE FROM voice_sessions WHERE group_id = ? AND user_id = ?")
      .bind(channel.group_id, auth.user.id)
      .run();
    throw new HttpError(403, "voice_revoked", "你已失去该群组的语音权限");
  }
  const mutedUntil = activeMuteUntil(membership);
  if (mutedUntil !== null) {
    await env.DB.prepare("DELETE FROM voice_sessions WHERE group_id = ? AND user_id = ?")
      .bind(channel.group_id, auth.user.id)
      .run();
    throw new HttpError(403, "muted", "你已被禁言，已离开语音", { mutedUntil });
  }
  const leaseId = (url.searchParams.get("leaseId") ?? "").trim();
  if (!leaseId) {
    throw new HttpError(400, "validation_error", "缺少语音会话标识");
  }
  const row = await env.DB.prepare(
    "SELECT lease_id, expires_at FROM voice_sessions WHERE channel_id = ? AND user_id = ?",
  )
    .bind(channel.id, auth.user.id)
    .first<{ lease_id: string; expires_at: number }>();
  if (!row) {
    return json({ active: false, reason: "left" });
  }
  if (row.lease_id !== leaseId) {
    return json({ active: false, reason: "replaced" });
  }
  const now = Math.floor(Date.now() / 1000);
  if (row.expires_at <= now) {
    await env.DB.prepare(
      "DELETE FROM voice_sessions WHERE channel_id = ? AND user_id = ? AND lease_id = ?",
    )
      .bind(channel.id, auth.user.id, row.lease_id)
      .run();
    await env.DB.prepare(
      `INSERT INTO voice_history (id, group_id, channel_id, user_id, action, at)
       VALUES (?, ?, ?, ?, 'left', ?)`,
    )
      .bind(crypto.randomUUID(), channel.group_id, channel.id, auth.user.id, Date.now())
      .run();
    return json({ active: false, reason: "expired" });
  }
  return json({
    active: true,
    channelId: channel.id,
    leaseId: row.lease_id,
    expiresAt: row.expires_at,
  });
}

async function handleVoiceLeave(
  request: Request,
  env: Env,
  channelId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const leaseId = requireString(body, "leaseId", "语音会话", { min: 1, max: 64 });
  const channel = await env.DB.prepare("SELECT group_id FROM channels WHERE id = ?")
    .bind(channelId)
    .first<{ group_id: string }>();
  const result = await env.DB.prepare(
    "DELETE FROM voice_sessions WHERE channel_id = ? AND user_id = ? AND lease_id = ?",
  )
    .bind(channelId, auth.user.id, leaseId)
    .run();
  const changes = Number((result.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (changes > 0 && channel) {
    await env.DB.prepare(
      `INSERT INTO voice_history (id, group_id, channel_id, user_id, action, at)
       VALUES (?, ?, ?, ?, 'left', ?)`,
    )
      .bind(crypto.randomUUID(), channel.group_id, channelId, auth.user.id, Date.now())
      .run();
  }
  return json({ ok: true });
}

async function handleCreateInvite(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  // 所有群组成员都可以创建一次性入群链接
  const { group } = await requireMember(env, groupId, auth.user.id);
  if (group.dissolve_at !== null) {
    throw new HttpError(409, "group_dissolving", "群组已设置解散预告，无法创建邀请");
  }
  const now = Date.now();
  const inviteId = crypto.randomUUID();
  const code = randomToken(18);
  await env.DB.prepare(
    `INSERT INTO invite_links (id, code, group_id, created_by, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(inviteId, code, groupId, auth.user.id, now)
    .run();
  return json(
    {
      invite: {
        id: inviteId,
        code,
        url: `lume://invite/${code}`,
        createdAt: now,
      },
    },
    201,
  );
}

async function handleRedeemInvite(
  request: Request,
  env: Env,
  code: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await purgeDueGroups(env);
  const invite = await env.DB.prepare(
    `SELECT id, code, group_id, created_by, created_at, used_by, used_at, revoked_at
       FROM invite_links WHERE code = ?`,
  )
    .bind(code)
    .first<{
      id: string;
      code: string;
      group_id: string;
      created_by: string;
      created_at: number;
      used_by: string | null;
      used_at: number | null;
      revoked_at: number | null;
    }>();
  if (!invite) {
    throw new HttpError(404, "invite_not_found", "邀请链接无效");
  }
  if (invite.revoked_at !== null) {
    throw new HttpError(410, "invite_revoked", "邀请链接已失效");
  }
  if (invite.used_at !== null) {
    throw new HttpError(410, "invite_used", "邀请链接已被使用");
  }
  const group = await env.DB.prepare("SELECT id, name, dissolve_at FROM groups WHERE id = ?")
    .bind(invite.group_id)
    .first<{ id: string; name: string; dissolve_at: number | null }>();
  if (!group) {
    throw new HttpError(404, "group_not_found", "群组不存在");
  }
  if (await isBanned(env, invite.group_id, auth.user.id)) {
    throw new HttpError(403, "banned_from_group", "你已被该群组移除，无法加入");
  }
  const membership = await getMembership(env, invite.group_id, auth.user.id);
  if (membership) {
    const summary = await groupSummary(env, invite.group_id, auth.user.id);
    return json({ alreadyMember: true, group: summary });
  }
  if (group.dissolve_at !== null) {
    throw new HttpError(409, "group_dissolving", "群组已设置解散预告，无法加入");
  }
  await ensureGroupQuota(env, auth.user.id);

  const now = Date.now();
  // 原子占用一次性链接：只有第一个成功者能更新成功
  const claim = await env.DB.prepare(
    `UPDATE invite_links SET used_by = ?, used_at = ?
      WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`,
  )
    .bind(auth.user.id, now, invite.id)
    .run();
  const changes = Number((claim.meta as { changes?: number } | undefined)?.changes ?? 0);
  if (changes === 0) {
    throw new HttpError(410, "invite_used", "邀请链接已被使用");
  }
  try {
    await env.DB.prepare(
      `INSERT INTO group_members (group_id, user_id, role, joined_at, last_active_at)
       VALUES (?, ?, 'member', ?, ?)`,
    )
      .bind(invite.group_id, auth.user.id, now, now)
      .run();
  } catch (error) {
    // 极端并发下成员已存在：回滚占用标记，避免链接被白白消耗
    await env.DB.prepare("UPDATE invite_links SET used_by = NULL, used_at = NULL WHERE id = ?")
      .bind(invite.id)
      .run();
    throw error;
  }
  await addSystemMessage(env, invite.group_id, auth.user.id, {
    type: "invite_joined",
    actorId: auth.user.id,
    actorName: auth.user.displayName,
    channel: "group",
  });
  const summary = await groupSummary(env, invite.group_id, auth.user.id);
  return json({ alreadyMember: false, group: summary });
}

async function handleJoinPublic(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await purgeDueGroups(env);
  const group = await env.DB.prepare(
    "SELECT id, name, visibility, dissolve_at FROM groups WHERE id = ?",
  )
    .bind(groupId)
    .first<{ id: string; name: string; visibility: Visibility; dissolve_at: number | null }>();
  if (!group || group.visibility !== "public") {
    throw new HttpError(404, "group_not_found", "群组不存在或不是公开群组");
  }
  if (await isBanned(env, groupId, auth.user.id)) {
    throw new HttpError(403, "banned_from_group", "你已被该群组移除，无法加入");
  }
  if (await getMembership(env, groupId, auth.user.id)) {
    const summary = await groupSummary(env, groupId, auth.user.id);
    return json({ alreadyMember: true, group: summary });
  }
  if (group.dissolve_at !== null) {
    throw new HttpError(409, "group_dissolving", "群组已设置解散预告，无法加入");
  }
  await ensureGroupQuota(env, auth.user.id);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO group_members (group_id, user_id, role, joined_at, last_active_at)
     VALUES (?, ?, 'member', ?, ?)`,
  )
    .bind(groupId, auth.user.id, now, now)
    .run();
  await addSystemMessage(env, groupId, auth.user.id, {
    type: "public_joined",
    actorId: auth.user.id,
    actorName: auth.user.displayName,
    channel: "group",
  });
  const summary = await groupSummary(env, groupId, auth.user.id);
  return json({ alreadyMember: false, group: summary });
}

async function handleLeaveGroup(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  if (role === "owner") {
    throw new HttpError(409, "owner_must_transfer", "群主需先转让群组或解散群组后才能退出");
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").bind(
      groupId,
      auth.user.id,
    ),
    env.DB.prepare("DELETE FROM voice_sessions WHERE group_id = ? AND user_id = ?").bind(
      groupId,
      auth.user.id,
    ),
    env.DB.prepare(
      "DELETE FROM group_reports WHERE group_id = ? AND target_user_id = ? AND status = 'open'",
    ).bind(groupId, auth.user.id),
  ]);
  return json({ ok: true });
}

async function handleTransferOwnership(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  if (role !== "owner") {
    throw new HttpError(403, "forbidden", "仅群主可以转让群组");
  }
  const body = await readJson(request);
  const targetId = requireString(body, "userId", "目标成员", { min: 1, max: 64 });
  if (targetId === auth.user.id) {
    throw new HttpError(400, "validation_error", "不能转让给自己");
  }
  const target = await getMembership(env, groupId, targetId);
  if (!target) {
    throw new HttpError(404, "member_not_found", "目标用户不是群组成员");
  }
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE group_members SET role = 'owner' WHERE group_id = ? AND user_id = ?",
    ).bind(groupId, targetId),
    env.DB.prepare(
      "UPDATE group_members SET role = 'admin' WHERE group_id = ? AND user_id = ?",
    ).bind(groupId, auth.user.id),
    env.DB.prepare("UPDATE groups SET owner_id = ? WHERE id = ?").bind(targetId, groupId),
  ]);
  await addSystemMessage(env, groupId, auth.user.id, {
    type: "ownership_transfer",
    actorId: auth.user.id,
    actorName: auth.user.displayName,
    targetId,
    targetName: await getUserDisplayName(env, targetId),
  });
  return json({ ok: true });
}

async function handleRemoveMember(
  request: Request,
  env: Env,
  groupId: string,
  targetUserId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  if (targetUserId === auth.user.id) {
    throw new HttpError(400, "validation_error", "不能移除自己");
  }
  const target = await getMembership(env, groupId, targetUserId);
  if (!target) {
    throw new HttpError(404, "member_not_found", "目标用户不是群组成员");
  }
  if (target.role === "owner") {
    throw new HttpError(403, "cannot_remove_owner", "不能移除群主");
  }
  if (role === "admin" && target.role === "admin") {
    throw new HttpError(403, "forbidden", "管理员不能移除其他管理员");
  }
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO group_bans (group_id, user_id, banned_by, banned_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (group_id, user_id) DO UPDATE SET banned_by = excluded.banned_by, banned_at = excluded.banned_at`,
    ).bind(groupId, targetUserId, auth.user.id, now),
    env.DB.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").bind(
      groupId,
      targetUserId,
    ),
    env.DB.prepare("DELETE FROM voice_sessions WHERE group_id = ? AND user_id = ?").bind(
      groupId,
      targetUserId,
    ),
    env.DB.prepare(
      "DELETE FROM group_reports WHERE group_id = ? AND target_user_id = ? AND status = 'open'",
    ).bind(groupId, targetUserId),
  ]);
  return json({ ok: true });
}

async function handleSetMemberRole(
  request: Request,
  env: Env,
  groupId: string,
  targetUserId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  if (role !== "owner") {
    throw new HttpError(403, "forbidden", "仅群主可以调整成员角色");
  }
  const body = await readJson(request);
  const nextRole = body.role;
  if (nextRole !== "admin" && nextRole !== "member") {
    throw new HttpError(400, "validation_error", "角色只能是 admin 或 member");
  }
  if (targetUserId === auth.user.id) {
    throw new HttpError(400, "validation_error", "不能调整自己的角色");
  }
  const target = await getMembership(env, groupId, targetUserId);
  if (!target) {
    throw new HttpError(404, "member_not_found", "目标用户不是群组成员");
  }
  if (target.role === "owner") {
    throw new HttpError(403, "forbidden", "不能调整群主的角色");
  }
  await env.DB.prepare(
    "UPDATE group_members SET role = ? WHERE group_id = ? AND user_id = ?",
  )
    .bind(nextRole, groupId, targetUserId)
    .run();
  await addSystemMessage(env, groupId, auth.user.id, {
    type: "member_role",
    actorId: auth.user.id,
    actorName: auth.user.displayName,
    targetId: targetUserId,
    targetName: await getUserDisplayName(env, targetUserId),
    role: nextRole,
  });
  return json({ ok: true, role: nextRole });
}

const MUTE_DURATIONS = new Set([3600, 86400, 604800]);

async function handleMuteMember(
  request: Request,
  env: Env,
  groupId: string,
  targetUserId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  if (targetUserId === auth.user.id) {
    throw new HttpError(400, "validation_error", "不能禁言自己");
  }
  const target = await getMembership(env, groupId, targetUserId);
  if (!target) {
    throw new HttpError(404, "member_not_found", "目标用户不是群组成员");
  }
  if (target.role === "owner") {
    throw new HttpError(403, "cannot_mute_owner", "不能禁言群主");
  }
  if (role === "admin" && target.role === "admin") {
    throw new HttpError(403, "forbidden", "管理员不能禁言其他管理员");
  }
  const body = await readJson(request);
  const durationSeconds = body.durationSeconds;
  if (
    typeof durationSeconds !== "number" ||
    !Number.isInteger(durationSeconds) ||
    !MUTE_DURATIONS.has(durationSeconds)
  ) {
    throw new HttpError(400, "validation_error", "禁言时长只能是 1 小时、24 小时或 7 天");
  }
  const mutedUntil = Date.now() + durationSeconds * 1000;
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE group_members SET muted_until = ? WHERE group_id = ? AND user_id = ?",
    ).bind(mutedUntil, groupId, targetUserId),
    env.DB.prepare("DELETE FROM voice_sessions WHERE group_id = ? AND user_id = ?").bind(
      groupId,
      targetUserId,
    ),
  ]);
  return json({ ok: true, mutedUntil });
}

async function handleUnmuteMember(
  request: Request,
  env: Env,
  groupId: string,
  targetUserId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  const target = await getMembership(env, groupId, targetUserId);
  if (!target) {
    throw new HttpError(404, "member_not_found", "目标用户不是群组成员");
  }
  if (target.role === "owner") {
    throw new HttpError(403, "cannot_mute_owner", "不能操作群主的禁言状态");
  }
  if (role === "admin" && target.role === "admin") {
    throw new HttpError(403, "forbidden", "管理员不能操作其他管理员");
  }
  const now = Date.now();
  const statements = [
    env.DB.prepare(
      "UPDATE group_members SET muted_until = NULL WHERE group_id = ? AND user_id = ?",
    ).bind(groupId, targetUserId),
  ];
  if (target.mutedUntil !== null && target.mutedUntil > now) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO group_moderation_log
           (id, group_id, report_id, actor_id, target_user_id, action, note, duration_seconds, created_at)
         VALUES (?, ?, NULL, ?, ?, 'unmute', '', NULL, ?)`,
      ).bind(crypto.randomUUID(), groupId, auth.user.id, targetUserId, now),
    );
  }
  await env.DB.batch(statements);
  return json({ ok: true, mutedUntil: null });
}

const REPORT_CATEGORIES = new Set(["spam", "abuse", "harassment", "other"]);
const MODERATION_DECISIONS = new Set(["warning", "mute", "remove", "no_action"]);

async function handleCreateReport(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await requireMember(env, groupId, auth.user.id);
  const body = await readJson(request);
  const targetUserId = requireString(body, "targetUserId", "被举报成员", { min: 1, max: 64 });
  if (targetUserId === auth.user.id) {
    throw new HttpError(400, "validation_error", "不能举报自己");
  }
  const target = await getMembership(env, groupId, targetUserId);
  if (!target) {
    throw new HttpError(404, "member_not_found", "被举报成员不是群组成员");
  }
  const category = body.category === undefined ? "other" : body.category;
  if (typeof category !== "string" || !REPORT_CATEGORIES.has(category)) {
    throw new HttpError(400, "validation_error", "举报类型只能是 spam、abuse、harassment 或 other");
  }
  const detail = optionalString(body, "detail", "举报说明", { max: 500 });
  let messageId: string | null = null;
  if (body.messageId !== undefined && body.messageId !== null && body.messageId !== "") {
    if (typeof body.messageId !== "string") {
      throw new HttpError(400, "validation_error", "被举报消息格式无效");
    }
    const message = await env.DB.prepare(
      `SELECT m.id, m.author_id FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE m.id = ? AND c.group_id = ? AND m.expired_at IS NULL`,
    )
      .bind(body.messageId, groupId)
      .first<{ id: string; author_id: string }>();
    if (!message) {
      throw new HttpError(400, "validation_error", "被举报的消息不存在或已过期");
    }
    if (message.author_id !== targetUserId) {
      throw new HttpError(400, "validation_error", "被举报的消息不属于该成员");
    }
    messageId = message.id;
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO group_reports
       (id, group_id, reporter_id, target_user_id, message_id, category, detail, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
  )
    .bind(id, groupId, auth.user.id, targetUserId, messageId, category, detail, now)
    .run();
  return json(
    {
      report: {
        id,
        groupId,
        targetUserId,
        messageId,
        category,
        detail,
        status: "open",
        createdAt: now,
      },
    },
    201,
  );
}

async function handleGetModeration(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  const [reportsResult, logResult] = await Promise.all([
    env.DB.prepare(
      `SELECT r.id, r.reporter_id, r.target_user_id, r.message_id, r.category, r.detail,
              r.status, r.decision, r.decision_note, r.created_at, r.resolved_at, r.resolved_by,
              ru.username AS reporter_username, ru.display_name AS reporter_display_name,
              tu.username AS target_username, tu.display_name AS target_display_name,
              m.content AS message_content, m.created_at AS message_created_at
         FROM group_reports r
         JOIN users ru ON ru.id = r.reporter_id
         JOIN users tu ON tu.id = r.target_user_id
         LEFT JOIN messages m ON m.id = r.message_id
        WHERE r.group_id = ?
        ORDER BY CASE r.status WHEN 'open' THEN 0 ELSE 1 END, r.created_at DESC, r.rowid DESC
        LIMIT 200`,
    )
      .bind(groupId)
      .all<{
        id: string;
        reporter_id: string;
        target_user_id: string;
        message_id: string | null;
        category: string;
        detail: string;
        status: string;
        decision: string | null;
        decision_note: string;
        created_at: number;
        resolved_at: number | null;
        resolved_by: string | null;
        reporter_username: string;
        reporter_display_name: string;
        target_username: string;
        target_display_name: string;
        message_content: string | null;
        message_created_at: number | null;
      }>(),
    env.DB.prepare(
      `SELECT l.id, l.report_id, l.actor_id, l.target_user_id, l.action, l.note,
              l.duration_seconds, l.created_at,
              au.username AS actor_username, au.display_name AS actor_display_name,
              tu.username AS target_username, tu.display_name AS target_display_name
         FROM group_moderation_log l
         JOIN users au ON au.id = l.actor_id
         LEFT JOIN users tu ON tu.id = l.target_user_id
        WHERE l.group_id = ?
        ORDER BY l.created_at DESC, l.rowid DESC
        LIMIT 200`,
    )
      .bind(groupId)
      .all<{
        id: string;
        report_id: string | null;
        actor_id: string;
        target_user_id: string | null;
        action: string;
        note: string;
        duration_seconds: number | null;
        created_at: number;
        actor_username: string;
        actor_display_name: string;
        target_username: string | null;
        target_display_name: string | null;
      }>(),
  ]);
  return json({
    reports: (reportsResult.results ?? []).map((report) => ({
      id: report.id,
      category: report.category,
      detail: report.detail,
      status: report.status,
      decision: report.decision,
      decisionNote: report.decision_note,
      createdAt: report.created_at,
      resolvedAt: report.resolved_at,
      resolvedBy: report.resolved_by,
      reporter: {
        id: report.reporter_id,
        username: report.reporter_username,
        displayName: report.reporter_display_name,
      },
      target: {
        id: report.target_user_id,
        username: report.target_username,
        displayName: report.target_display_name,
      },
      message: report.message_id
        ? {
            id: report.message_id,
            content: report.message_content,
            createdAt: report.message_created_at,
          }
        : null,
    })),
    log: (logResult.results ?? []).map((entry) => ({
      id: entry.id,
      reportId: entry.report_id,
      action: entry.action,
      note: entry.note,
      durationSeconds: entry.duration_seconds,
      createdAt: entry.created_at,
      actor: {
        id: entry.actor_id,
        username: entry.actor_username,
        displayName: entry.actor_display_name,
      },
      target: entry.target_user_id
        ? {
            id: entry.target_user_id,
            username: entry.target_username ?? "",
            displayName: entry.target_display_name ?? "已离开的成员",
          }
        : null,
    })),
  });
}

async function handleResolveReport(
  request: Request,
  env: Env,
  groupId: string,
  reportId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  const body = await readJson(request);
  const decision = body.decision;
  if (typeof decision !== "string" || !MODERATION_DECISIONS.has(decision)) {
    throw new HttpError(
      400,
      "validation_error",
      "处理决定只能是 warning、mute、remove 或 no_action",
    );
  }
  const note = optionalString(body, "note", "处理备注", { max: 500 });
  let durationSeconds: number | null = null;
  if (decision === "mute") {
    const rawDuration = body.durationSeconds;
    if (
      typeof rawDuration !== "number" ||
      !Number.isInteger(rawDuration) ||
      !MUTE_DURATIONS.has(rawDuration)
    ) {
      throw new HttpError(400, "validation_error", "禁言时长只能是 1 小时、24 小时或 7 天");
    }
    durationSeconds = rawDuration;
  }
  const report = await env.DB.prepare(
    "SELECT id, target_user_id, status FROM group_reports WHERE id = ? AND group_id = ?",
  )
    .bind(reportId, groupId)
    .first<{ id: string; target_user_id: string; status: string }>();
  if (!report) {
    throw new HttpError(404, "report_not_found", "举报记录不存在或已被处理");
  }
  if (report.status !== "open") {
    throw new HttpError(409, "report_already_resolved", "该举报已处理");
  }
  const targetUserId = report.target_user_id;
  const target = await getMembership(env, groupId, targetUserId);
  if ((decision === "warning" || decision === "mute" || decision === "remove") && !target) {
    throw new HttpError(404, "member_not_found", "被举报成员已不在群组");
  }
  if (decision === "mute" || decision === "remove") {
    if (targetUserId === auth.user.id) {
      throw new HttpError(400, "validation_error", "不能对自己执行移除或禁言");
    }
    if (target!.role === "owner") {
      throw new HttpError(
        403,
        decision === "mute" ? "cannot_mute_owner" : "cannot_remove_owner",
        decision === "mute" ? "不能禁言群主" : "不能移除群主",
      );
    }
    if (role === "admin" && target!.role === "admin") {
      throw new HttpError(403, "forbidden", "管理员不能对管理员执行移除或禁言");
    }
  }
  const now = Date.now();
  const statements = [
    env.DB.prepare(
      `UPDATE group_reports
          SET status = 'resolved', decision = ?, decision_note = ?, resolved_at = ?, resolved_by = ?
        WHERE id = ? AND group_id = ? AND status = 'open'`,
    ).bind(decision, note, now, auth.user.id, reportId, groupId),
    env.DB.prepare(
      `INSERT INTO group_moderation_log
         (id, group_id, report_id, actor_id, target_user_id, action, note, duration_seconds, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      crypto.randomUUID(),
      groupId,
      reportId,
      auth.user.id,
      targetUserId,
      decision,
      note,
      durationSeconds,
      now,
    ),
  ];
  let mutedUntil: number | null = null;
  if (decision === "mute") {
    mutedUntil = now + durationSeconds! * 1000;
    statements.push(
      env.DB.prepare(
        "UPDATE group_members SET muted_until = ? WHERE group_id = ? AND user_id = ?",
      ).bind(mutedUntil, groupId, targetUserId),
      env.DB.prepare("DELETE FROM voice_sessions WHERE group_id = ? AND user_id = ?").bind(
        groupId,
        targetUserId,
      ),
    );
  } else if (decision === "remove") {
    statements.push(
      env.DB.prepare(
        `INSERT INTO group_bans (group_id, user_id, banned_by, banned_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (group_id, user_id) DO UPDATE SET banned_by = excluded.banned_by, banned_at = excluded.banned_at`,
      ).bind(groupId, targetUserId, auth.user.id, now),
      env.DB.prepare("DELETE FROM group_members WHERE group_id = ? AND user_id = ?").bind(
        groupId,
        targetUserId,
      ),
      env.DB.prepare("DELETE FROM voice_sessions WHERE group_id = ? AND user_id = ?").bind(
        groupId,
        targetUserId,
      ),
      env.DB.prepare(
        "DELETE FROM group_reports WHERE group_id = ? AND target_user_id = ? AND status = 'open'",
      ).bind(groupId, targetUserId),
    );
  }
  await env.DB.batch(statements);
  return json({
    ok: true,
    report: {
      id: reportId,
      status: "resolved",
      decision,
      decisionNote: note,
      resolvedAt: now,
    },
    mutedUntil,
  });
}

async function handleAddModerationNote(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role } = await requireMember(env, groupId, auth.user.id);
  requireManager(role);
  const body = await readJson(request);
  const targetUserId = requireString(body, "targetUserId", "目标成员", { min: 1, max: 64 });
  const note = requireString(body, "note", "处理备注", { min: 1, max: 500 });
  const target = await getMembership(env, groupId, targetUserId);
  if (!target) {
    throw new HttpError(404, "member_not_found", "目标用户不是群组成员");
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO group_moderation_log
       (id, group_id, report_id, actor_id, target_user_id, action, note, duration_seconds, created_at)
     VALUES (?, ?, NULL, ?, ?, 'note', ?, NULL, ?)`,
  )
    .bind(id, groupId, auth.user.id, targetUserId, note, now)
    .run();
  return json({ entry: { id, targetUserId, action: "note", note, createdAt: now } }, 201);
}

// ---------------------------------------------------------------------------
// 好友与私聊（第 8 步）
// ---------------------------------------------------------------------------

interface PublicUserRow {
  id: string;
  username: string;
  display_name: string;
  bio: string;
  avatar_updated_at?: number;
}

interface FriendRequestRow {
  id: string;
  from_user_id: string;
  to_user_id: string;
  status: "pending" | "accepted" | "rejected" | "cancelled";
  created_at: number;
  responded_at: number | null;
}

interface DmThreadRow {
  id: string;
  user_low_id: string;
  user_high_id: string;
  created_at: number;
}

const FRIEND_GROUP_MAX = 20;
const FRIEND_REQUEST_POLICIES: FriendRequestPolicy[] = ["1d", "7d", "never"];
const DAY_MS = 24 * 60 * 60 * 1000;

function orderedUserPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

async function areFriends(env: Env, a: string, b: string): Promise<boolean> {
  const [low, high] = orderedUserPair(a, b);
  const row = await env.DB.prepare(
    "SELECT 1 AS x FROM friendships WHERE user_low_id = ? AND user_high_id = ?",
  )
    .bind(low, high)
    .first<{ x: number }>();
  return Boolean(row);
}

async function publicProfile(
  env: Env,
  userId: string,
  withPublicGroups = false,
): Promise<Record<string, unknown> | null> {
  const row = await env.DB.prepare(
    "SELECT id, username, display_name, bio, avatar_updated_at FROM users WHERE id = ?",
  )
    .bind(userId)
    .first<PublicUserRow>();
  if (!row) return null;
  const now = Date.now();
  const voice = await env.DB.prepare(
    "SELECT 1 AS x FROM voice_sessions WHERE user_id = ? AND expires_at > ? LIMIT 1",
  )
    .bind(userId, Math.floor(now / 1000))
    .first<{ x: number }>();
  const presence = await readPresence(env, userId);
  const voiceVisible = presence === null || Boolean(presence.voice_visible);
  let publicGroups: Array<{ id: string; name: string }> = [];
  if (withPublicGroups) {
    const groups = await env.DB.prepare(
      `SELECT g.id, g.name FROM groups g JOIN group_members gm ON gm.group_id = g.id
        WHERE gm.user_id = ? AND g.visibility = 'public'
        ORDER BY g.created_at DESC LIMIT 20`,
    )
      .bind(userId)
      .all<{ id: string; name: string }>();
    publicGroups = (groups.results ?? []).map((group) => ({ id: group.id, name: group.name }));
  }
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    bio: row.bio ?? "",
    avatarUpdatedAt: row.avatar_updated_at ?? 0,
    publicGroups,
    inVoice: Boolean(voice) && voiceVisible,
    status: visiblePresenceStatus(presence, now),
  };
}

async function userRelation(env: Env, me: string, target: string): Promise<string> {
  if (me === target) return "self";
  if (await areFriends(env, me, target)) return "friend";
  const pending = await env.DB.prepare(
    `SELECT from_user_id FROM friend_requests
      WHERE status = 'pending'
        AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(me, target, target, me)
    .first<{ from_user_id: string }>();
  if (pending) return pending.from_user_id === me ? "outgoing" : "incoming";
  const rejected = await env.DB.prepare(
    `SELECT 1 AS x FROM friend_requests
      WHERE from_user_id = ? AND to_user_id = ? AND status = 'rejected' LIMIT 1`,
  )
    .bind(me, target)
    .first<{ x: number }>();
  return rejected ? "rejected" : "none";
}

async function handleUpdateMe(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const displayName =
    body.displayName === undefined
      ? auth.user.displayName
      : requireString(body, "displayName", "昵称", { min: 1, max: 32 });
  let bio = auth.user.bio;
  if (body.bio !== undefined) {
    if (typeof body.bio !== "string") {
      throw new HttpError(400, "validation_error", "简介格式无效");
    }
    bio = body.bio.trim();
    if (bio.length > 120) {
      throw new HttpError(400, "validation_error", "简介长度不能超过 120 个字符");
    }
  }
  await env.DB.prepare("UPDATE users SET display_name = ?, bio = ? WHERE id = ?")
    .bind(displayName, bio, auth.user.id)
    .run();
  return handleMe(request, env);
}

async function handleUpdateSettings(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const row = await env.DB.prepare(
    "SELECT allow_stranger_dm, friend_request_policy FROM users WHERE id = ?",
  )
    .bind(auth.user.id)
    .first<{ allow_stranger_dm: number; friend_request_policy: FriendRequestPolicy }>();
  let allowStrangerDm = row?.allow_stranger_dm ?? 1;
  let policy: FriendRequestPolicy = row?.friend_request_policy ?? "1d";
  if (body.allowStrangerDm !== undefined) {
    if (typeof body.allowStrangerDm !== "boolean") {
      throw new HttpError(400, "validation_error", "陌生人私聊开关格式无效");
    }
    allowStrangerDm = body.allowStrangerDm ? 1 : 0;
  }
  if (body.friendRequestPolicy !== undefined) {
    if (!FRIEND_REQUEST_POLICIES.includes(body.friendRequestPolicy as FriendRequestPolicy)) {
      throw new HttpError(400, "validation_error", "好友申请限制只能是 1d、7d 或 never");
    }
    policy = body.friendRequestPolicy as FriendRequestPolicy;
  }
  await env.DB.prepare(
    "UPDATE users SET allow_stranger_dm = ?, friend_request_policy = ? WHERE id = ?",
  )
    .bind(allowStrangerDm, policy, auth.user.id)
    .run();
  return json({ settings: settingsDto(allowStrangerDm, policy) });
}

async function handleDeleteAccount(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const userId = auth.user.id;
  const body = await readJson(request);
  const password = typeof body.password === "string" ? body.password : "";
  if (!password) {
    throw new HttpError(400, "validation_error", "请输入密码确认注销账号");
  }
  const account = await env.DB.prepare("SELECT password_hash, avatar_key FROM users WHERE id = ?")
    .bind(userId)
    .first<{ password_hash: string; avatar_key: string | null }>();
  if (!account) {
    throw new HttpError(401, "unauthorized", "登录已失效，请重新登录");
  }
  if (!(await verifyPassword(password, account.password_hash))) {
    throw new HttpError(403, "password_incorrect", "密码不正确，无法注销账号");
  }
  const owned = await env.DB.prepare(
    "SELECT id, name FROM groups WHERE owner_id = ? ORDER BY created_at ASC",
  )
    .bind(userId)
    .all<{ id: string; name: string }>();
  const ownedGroups = owned.results ?? [];
  if (ownedGroups.length > 0) {
    throw new HttpError(
      409,
      "owned_groups_remain",
      "请先转让或解散你拥有的群组，再注销账号",
      { ownedGroups },
    );
  }

  const attachments = await env.DB.prepare(
    `SELECT DISTINCT a.storage_key AS storage_key
       FROM attachments a
       LEFT JOIN messages m ON m.id = a.message_id
      WHERE a.uploader_id = ? OR m.author_id = ?`,
  )
    .bind(userId, userId)
    .all<{ storage_key: string }>();
  const storageKeys = (attachments.results ?? []).map((row) => row.storage_key);
  if (account.avatar_key) storageKeys.push(account.avatar_key);

  // 账号保留的外键引用（频道、邀请、封禁记录）转交给所在群组的群主，
  // 其余关联数据通过 ON DELETE CASCADE 清理。
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE messages SET reply_to_id = NULL
        WHERE reply_to_id IN (SELECT id FROM messages WHERE author_id = ?)`,
    ).bind(userId),
    env.DB.prepare("DELETE FROM attachments WHERE uploader_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM messages WHERE author_id = ?").bind(userId),
    env.DB.prepare(
      `UPDATE channels
          SET created_by = (SELECT owner_id FROM groups WHERE groups.id = channels.group_id)
        WHERE created_by = ?`,
    ).bind(userId),
    env.DB.prepare(
      `UPDATE invite_links
          SET created_by = (SELECT owner_id FROM groups WHERE groups.id = invite_links.group_id)
        WHERE created_by = ?`,
    ).bind(userId),
    env.DB.prepare("UPDATE invite_links SET used_by = NULL WHERE used_by = ?").bind(userId),
    env.DB.prepare(
      `UPDATE group_bans
          SET banned_by = (SELECT owner_id FROM groups WHERE groups.id = group_bans.group_id)
        WHERE banned_by = ?`,
    ).bind(userId),
    env.DB.prepare("DELETE FROM dm_user_notices WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM dm_reports WHERE reporter_id = ? OR reported_id = ?").bind(
      userId,
      userId,
    ),
    env.DB.prepare("DELETE FROM dm_blocks WHERE blocker_id = ? OR blocked_id = ?").bind(
      userId,
      userId,
    ),
    env.DB.prepare("DELETE FROM dm_thread_participants WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);

  for (let i = 0; i < storageKeys.length; i += 500) {
    await env.FILES.delete(storageKeys.slice(i, i + 500)).catch(() => undefined);
  }

  return json({ ok: true });
}

async function handleSearchUsers(request: Request, env: Env, url: URL): Promise<Response> {
  const auth = await authenticate(request, env);
  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) return json({ users: [] });
  if (q.length > 32) {
    throw new HttpError(400, "validation_error", "搜索关键词过长");
  }
  const pattern = `%${escapeLike(q)}%`;
  const rows = await env.DB.prepare(
    `SELECT id, username, display_name, bio FROM users
      WHERE id <> ? AND (username LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
      ORDER BY CASE WHEN username = ? THEN 0 ELSE 1 END, username COLLATE NOCASE ASC
      LIMIT 20`,
  )
    .bind(auth.user.id, pattern, pattern, q.toLowerCase())
    .all<PublicUserRow>();
  const users: Array<Record<string, unknown>> = [];
  for (const row of rows.results ?? []) {
    const profile = await publicProfile(env, row.id, false);
    if (!profile) continue;
    users.push({
      ...profile,
      relation: await userRelation(env, auth.user.id, row.id),
    });
  }
  return json({ users });
}

async function handleGetUser(request: Request, env: Env, userId: string): Promise<Response> {
  const auth = await authenticate(request, env);
  const profile = await publicProfile(env, userId, true);
  if (!profile) {
    throw new HttpError(404, "user_not_found", "用户不存在");
  }
  const relation = await userRelation(env, auth.user.id, userId);
  const meta =
    relation === "friend"
      ? await env.DB.prepare(
          "SELECT remark, group_id FROM friend_meta WHERE user_id = ? AND friend_user_id = ?",
        )
          .bind(auth.user.id, userId)
          .first<{ remark: string | null; group_id: string | null }>()
      : null;
  return json({
    profile: {
      ...profile,
      relation,
      remark: meta?.remark ?? null,
      groupId: meta?.group_id ?? null,
    },
  });
}

async function handleListFriends(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  const now = Date.now();

  const friendRows = await env.DB.prepare(
    `SELECT u.id, f.created_at AS since, fm.remark, fm.group_id,
            EXISTS (SELECT 1 FROM voice_sessions vs
                     WHERE vs.user_id = u.id AND vs.expires_at > ?) AS in_voice
       FROM friendships f
       JOIN users u ON u.id = CASE WHEN f.user_low_id = ? THEN f.user_high_id ELSE f.user_low_id END
       LEFT JOIN friend_meta fm ON fm.user_id = ? AND fm.friend_user_id = u.id
      WHERE f.user_low_id = ? OR f.user_high_id = ?
      ORDER BY u.display_name COLLATE NOCASE ASC`,
  )
    .bind(Math.floor(now / 1000), me, me, me, me)
    .all<{
      id: string;
      since: number;
      remark: string | null;
      group_id: string | null;
      in_voice: number;
    }>();

  const groupsResult = await env.DB.prepare(
    "SELECT id, name, created_at FROM friend_groups WHERE user_id = ? ORDER BY name COLLATE NOCASE ASC",
  )
    .bind(me)
    .all<{ id: string; name: string; created_at: number }>();

  const friends: Array<Record<string, unknown>> = [];
  for (const row of friendRows.results ?? []) {
    const profile = await publicProfile(env, row.id, false);
    if (!profile) continue;
    friends.push({
      user: profile,
      remark: row.remark ?? null,
      groupId: row.group_id ?? null,
      inVoice: Boolean(profile.inVoice),
      status: profile.status ?? "offline",
      since: row.since,
    });
  }

  const incomingRows = await env.DB.prepare(
    `SELECT id, from_user_id, to_user_id, status, created_at, responded_at
       FROM friend_requests WHERE to_user_id = ? AND status = 'pending'
      ORDER BY created_at DESC`,
  )
    .bind(me)
    .all<FriendRequestRow>();
  const incoming: Array<Record<string, unknown>> = [];
  for (const row of incomingRows.results ?? []) {
    const profile = await publicProfile(env, row.from_user_id, true);
    if (!profile) continue;
    incoming.push({
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      profile,
    });
  }

  const outgoingRows = await env.DB.prepare(
    `SELECT id, from_user_id, to_user_id, status, created_at, responded_at
       FROM friend_requests
      WHERE from_user_id = ? AND status IN ('pending', 'rejected')
      ORDER BY created_at DESC`,
  )
    .bind(me)
    .all<FriendRequestRow>();
  const outgoing: Array<Record<string, unknown>> = [];
  const seenOutgoing = new Set<string>();
  for (const row of outgoingRows.results ?? []) {
    if (seenOutgoing.has(row.to_user_id)) continue;
    seenOutgoing.add(row.to_user_id);
    const profile = await publicProfile(env, row.to_user_id, false);
    if (!profile) continue;
    outgoing.push({
      id: row.id,
      status: row.status,
      createdAt: row.created_at,
      respondedAt: row.responded_at,
      profile,
    });
  }

  const rejectedRows = await env.DB.prepare(
    `SELECT id, from_user_id, created_at, responded_at
       FROM friend_requests
      WHERE to_user_id = ? AND status = 'rejected'
      ORDER BY created_at DESC`,
  )
    .bind(me)
    .all<{ id: string; from_user_id: string; created_at: number; responded_at: number | null }>();
  const rejectedForMe: Array<Record<string, unknown>> = [];
  const seenRejected = new Set<string>();
  for (const row of rejectedRows.results ?? []) {
    if (seenRejected.has(row.from_user_id)) continue;
    seenRejected.add(row.from_user_id);
    const profile = await publicProfile(env, row.from_user_id, true);
    if (!profile) continue;
    rejectedForMe.push({
      requestId: row.id,
      profile,
      rejectedAt: row.responded_at ?? row.created_at,
    });
  }

  return json({
    friends,
    groups: (groupsResult.results ?? []).map((group) => ({
      id: group.id,
      name: group.name,
      createdAt: group.created_at,
    })),
    incoming,
    outgoing,
    rejectedForMe,
  });
}

async function handleCreateFriendRequest(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const targetId = requireString(body, "userId", "用户", { min: 1, max: 64 });
  if (targetId === auth.user.id) {
    throw new HttpError(400, "invalid_target", "不能添加自己为好友");
  }
  const target = await env.DB.prepare(
    "SELECT id, friend_request_policy FROM users WHERE id = ?",
  )
    .bind(targetId)
    .first<{ id: string; friend_request_policy: FriendRequestPolicy }>();
  if (!target) {
    throw new HttpError(404, "user_not_found", "用户不存在");
  }
  if (await areFriends(env, auth.user.id, targetId)) {
    throw new HttpError(409, "already_friends", "你们已经是好友");
  }
  const pending = await env.DB.prepare(
    `SELECT from_user_id FROM friend_requests
      WHERE status = 'pending'
        AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(auth.user.id, targetId, targetId, auth.user.id)
    .first<{ from_user_id: string }>();
  if (pending) {
    throw new HttpError(
      409,
      "request_pending",
      pending.from_user_id === targetId ? "对方已向你发送好友申请，请处理" : "好友申请已发送，等待对方处理",
    );
  }
  const rejected = await env.DB.prepare(
    `SELECT responded_at FROM friend_requests
      WHERE from_user_id = ? AND to_user_id = ? AND status = 'rejected'
      ORDER BY created_at DESC LIMIT 1`,
  )
    .bind(auth.user.id, targetId)
    .first<{ responded_at: number | null }>();
  if (rejected?.responded_at) {
    const policy = target.friend_request_policy ?? "1d";
    const cooldownMs = policy === "never" ? null : (policy === "7d" ? 7 : 1) * DAY_MS;
    if (cooldownMs === null || Date.now() < rejected.responded_at + cooldownMs) {
      throw new HttpError(403, "friend_request_blocked", "对方暂时无法接收好友申请");
    }
  }
  const now = Date.now();
  const requestId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO friend_requests (id, from_user_id, to_user_id, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`,
  )
    .bind(requestId, auth.user.id, targetId, now)
    .run();
  const profile = await publicProfile(env, targetId, false);
  return json(
    {
      request: {
        id: requestId,
        status: "pending",
        createdAt: now,
        profile,
      },
    },
    201,
  );
}

async function loadPendingRequest(
  env: Env,
  requestId: string,
  userId: string,
): Promise<FriendRequestRow> {
  const row = await env.DB.prepare(
    `SELECT id, from_user_id, to_user_id, status, created_at, responded_at
       FROM friend_requests WHERE id = ?`,
  )
    .bind(requestId)
    .first<FriendRequestRow>();
  if (!row || row.to_user_id !== userId || row.status !== "pending") {
    throw new HttpError(404, "request_not_found", "好友申请不存在或已处理");
  }
  return row;
}

async function handleAcceptFriendRequest(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const row = await loadPendingRequest(env, requestId, auth.user.id);
  const otherId = row.from_user_id;
  if (otherId === auth.user.id) {
    throw new HttpError(400, "invalid_target", "无效的好友申请");
  }
  const [low, high] = orderedUserPair(auth.user.id, otherId);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO friendships (user_low_id, user_high_id, created_at) VALUES (?, ?, ?)",
    ).bind(low, high, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO friend_meta (user_id, friend_user_id, created_at) VALUES (?, ?, ?)",
    ).bind(auth.user.id, otherId, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO friend_meta (user_id, friend_user_id, created_at) VALUES (?, ?, ?)",
    ).bind(otherId, auth.user.id, now),
    env.DB.prepare(
      "UPDATE friend_requests SET status = 'accepted', responded_at = ? WHERE id = ?",
    ).bind(now, requestId),
    env.DB.prepare(
      `UPDATE friend_requests SET status = 'cancelled', responded_at = ?
        WHERE status = 'pending' AND from_user_id = ? AND to_user_id = ?`,
    ).bind(now, auth.user.id, otherId),
    env.DB.prepare(
      `DELETE FROM friend_requests WHERE status = 'rejected'
        AND ((from_user_id = ? AND to_user_id = ?) OR (from_user_id = ? AND to_user_id = ?))`,
    ).bind(auth.user.id, otherId, otherId, auth.user.id),
  ]);
  return json({ ok: true });
}

async function handleRejectFriendRequest(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await loadPendingRequest(env, requestId, auth.user.id);
  await env.DB.prepare(
    "UPDATE friend_requests SET status = 'rejected', responded_at = ? WHERE id = ?",
  )
    .bind(Date.now(), requestId)
    .run();
  return json({ ok: true });
}

async function handleCancelFriendRequest(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const row = await env.DB.prepare(
    `SELECT id, from_user_id, to_user_id, status FROM friend_requests WHERE id = ?`,
  )
    .bind(requestId)
    .first<FriendRequestRow>();
  if (!row || row.from_user_id !== auth.user.id || row.status !== "pending") {
    throw new HttpError(404, "request_not_found", "好友申请不存在或已处理");
  }
  await env.DB.prepare(
    "UPDATE friend_requests SET status = 'cancelled', responded_at = ? WHERE id = ?",
  )
    .bind(Date.now(), requestId)
    .run();
  return json({ ok: true });
}

async function handleDeleteFriend(
  request: Request,
  env: Env,
  friendId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!(await areFriends(env, auth.user.id, friendId))) {
    throw new HttpError(404, "friend_not_found", "对方不是你的好友");
  }
  const [low, high] = orderedUserPair(auth.user.id, friendId);
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM friendships WHERE user_low_id = ? AND user_high_id = ?",
    ).bind(low, high),
    env.DB.prepare(
      `DELETE FROM friend_meta
        WHERE (user_id = ? AND friend_user_id = ?) OR (user_id = ? AND friend_user_id = ?)`,
    ).bind(auth.user.id, friendId, friendId, auth.user.id),
  ]);
  return json({ ok: true });
}

async function handleUpdateFriend(
  request: Request,
  env: Env,
  friendId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  if (!(await areFriends(env, auth.user.id, friendId))) {
    throw new HttpError(404, "friend_not_found", "对方不是你的好友");
  }
  const body = await readJson(request);
  const existing = await env.DB.prepare(
    "SELECT remark, group_id FROM friend_meta WHERE user_id = ? AND friend_user_id = ?",
  )
    .bind(auth.user.id, friendId)
    .first<{ remark: string | null; group_id: string | null }>();
  let remark = existing?.remark ?? null;
  if (body.remark !== undefined) {
    if (body.remark === null) {
      remark = null;
    } else if (typeof body.remark !== "string") {
      throw new HttpError(400, "validation_error", "好友备注格式无效");
    } else {
      const trimmed = body.remark.trim();
      if (trimmed.length > 32) {
        throw new HttpError(400, "validation_error", "好友备注长度不能超过 32 个字符");
      }
      remark = trimmed || null;
    }
  }
  let groupId = existing?.group_id ?? null;
  if (body.groupId !== undefined) {
    if (body.groupId === null || body.groupId === "") {
      groupId = null;
    } else if (typeof body.groupId !== "string") {
      throw new HttpError(400, "validation_error", "好友分组格式无效");
    } else {
      const group = await env.DB.prepare(
        "SELECT id FROM friend_groups WHERE id = ? AND user_id = ?",
      )
        .bind(body.groupId, auth.user.id)
        .first<{ id: string }>();
      if (!group) {
        throw new HttpError(400, "validation_error", "好友分组不存在");
      }
      groupId = body.groupId;
    }
  }
  await env.DB.prepare(
    `INSERT INTO friend_meta (user_id, friend_user_id, remark, group_id, created_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, friend_user_id) DO UPDATE SET
       remark = excluded.remark, group_id = excluded.group_id`,
  )
    .bind(auth.user.id, friendId, remark, groupId, Date.now())
    .run();
  return json({ ok: true, remark, groupId });
}

async function handleDeleteRejection(
  request: Request,
  env: Env,
  applicantId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await env.DB.prepare(
    `DELETE FROM friend_requests
      WHERE from_user_id = ? AND to_user_id = ? AND status = 'rejected'`,
  )
    .bind(applicantId, auth.user.id)
    .run();
  return json({ ok: true });
}

async function handleCreateFriendGroup(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const name = requireString(body, "name", "分组名称", { min: 1, max: 24 });
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM friend_groups WHERE user_id = ?",
  )
    .bind(auth.user.id)
    .first<{ count: number }>();
  if ((count?.count ?? 0) >= FRIEND_GROUP_MAX) {
    throw new HttpError(409, "friend_group_limit", `好友分组数量已达上限（${FRIEND_GROUP_MAX} 个）`);
  }
  const now = Date.now();
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      "INSERT INTO friend_groups (id, user_id, name, created_at) VALUES (?, ?, ?, ?)",
    )
      .bind(id, auth.user.id, name, now)
      .run();
  } catch (error) {
    if (String(error).includes("UNIQUE")) {
      throw new HttpError(409, "friend_group_exists", "已存在同名好友分组");
    }
    throw error;
  }
  return json({ group: { id, name, createdAt: now } }, 201);
}

async function handleUpdateFriendGroup(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const body = await readJson(request);
  const name = requireString(body, "name", "分组名称", { min: 1, max: 24 });
  const group = await env.DB.prepare(
    "SELECT id FROM friend_groups WHERE id = ? AND user_id = ?",
  )
    .bind(groupId, auth.user.id)
    .first<{ id: string }>();
  if (!group) {
    throw new HttpError(404, "friend_group_not_found", "好友分组不存在");
  }
  try {
    await env.DB.prepare("UPDATE friend_groups SET name = ? WHERE id = ? AND user_id = ?")
      .bind(name, groupId, auth.user.id)
      .run();
  } catch (error) {
    if (String(error).includes("UNIQUE")) {
      throw new HttpError(409, "friend_group_exists", "已存在同名好友分组");
    }
    throw error;
  }
  return json({ ok: true, name });
}

async function handleDeleteFriendGroup(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const group = await env.DB.prepare(
    "SELECT id FROM friend_groups WHERE id = ? AND user_id = ?",
  )
    .bind(groupId, auth.user.id)
    .first<{ id: string }>();
  if (!group) {
    throw new HttpError(404, "friend_group_not_found", "好友分组不存在");
  }
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE friend_meta SET group_id = NULL WHERE user_id = ? AND group_id = ?",
    ).bind(auth.user.id, groupId),
    env.DB.prepare("DELETE FROM friend_groups WHERE id = ? AND user_id = ?").bind(
      groupId,
      auth.user.id,
    ),
  ]);
  return json({ ok: true });
}

async function findDmThread(
  env: Env,
  a: string,
  b: string,
): Promise<DmThreadRow | null> {
  const [low, high] = orderedUserPair(a, b);
  const row = await env.DB.prepare(
    "SELECT id, user_low_id, user_high_id, created_at FROM dm_threads WHERE user_low_id = ? AND user_high_id = ?",
  )
    .bind(low, high)
    .first<DmThreadRow>();
  return row ?? null;
}

async function ensureDmThread(
  env: Env,
  a: string,
  b: string,
): Promise<DmThreadRow> {
  const existing = await findDmThread(env, a, b);
  if (existing) return existing;
  const [low, high] = orderedUserPair(a, b);
  const now = Date.now();
  const threadId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO dm_threads (id, user_low_id, user_high_id, created_at) VALUES (?, ?, ?, ?)",
    ).bind(threadId, low, high, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO dm_thread_participants (thread_id, user_id, joined_at) VALUES (?, ?, ?)",
    ).bind(threadId, low, now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO dm_thread_participants (thread_id, user_id, joined_at) VALUES (?, ?, ?)",
    ).bind(threadId, high, now),
  ]);
  const row = await findDmThread(env, a, b);
  if (!row) {
    throw new HttpError(500, "internal_error", "无法创建私聊会话");
  }
  return row;
}

async function dmBlockState(
  env: Env,
  me: string,
  peerId: string,
): Promise<{ blockedByMe: boolean; blockedMe: boolean }> {
  const rows = await env.DB.prepare(
    `SELECT blocker_id FROM dm_blocks
      WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)`,
  )
    .bind(me, peerId, peerId, me)
    .all<{ blocker_id: string }>();
  let blockedByMe = false;
  let blockedMe = false;
  for (const row of rows.results ?? []) {
    if (row.blocker_id === me) blockedByMe = true;
    if (row.blocker_id === peerId) blockedMe = true;
  }
  return { blockedByMe, blockedMe };
}

async function unreadDmNotices(env: Env, userId: string): Promise<Array<Record<string, unknown>>> {
  const rows = await env.DB.prepare(
    `SELECT id, kind, content, created_at FROM dm_user_notices
      WHERE user_id = ? AND read_at IS NULL
      ORDER BY created_at ASC, rowid ASC LIMIT 20`,
  )
    .bind(userId)
    .all<{ id: string; kind: string; content: string; created_at: number }>();
  return (rows.results ?? []).map((row) => ({
    id: row.id,
    kind: row.kind,
    content: row.content,
    createdAt: row.created_at,
  }));
}

async function requireAdmin(auth: AuthContext): Promise<void> {
  if (!auth.user.isAdmin) {
    throw new HttpError(403, "forbidden", "该操作需要管理员权限");
  }
}

async function handleListDms(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  const threads = await env.DB.prepare(
    "SELECT id, user_low_id, user_high_id, created_at FROM dm_threads WHERE user_low_id = ? OR user_high_id = ?",
  )
    .bind(me, me)
    .all<DmThreadRow>();
  const out: Array<Record<string, unknown> & { lastMessageAt: number }> = [];
  for (const thread of threads.results ?? []) {
    const peerId = thread.user_low_id === me ? thread.user_high_id : thread.user_low_id;
    const last = await env.DB.prepare(
      `SELECT id, sender_id, content, created_at FROM dm_messages
        WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
      .bind(thread.id)
      .first<{ id: string; sender_id: string; content: string; created_at: number }>();
    if (!last) continue;
    const myRead = await env.DB.prepare(
      "SELECT last_read_at FROM dm_reads WHERE thread_id = ? AND user_id = ?",
    )
      .bind(thread.id, me)
      .first<{ last_read_at: number }>();
    const peerRead = await env.DB.prepare(
      "SELECT last_read_at FROM dm_reads WHERE thread_id = ? AND user_id = ?",
    )
      .bind(thread.id, peerId)
      .first<{ last_read_at: number }>();
    const unread = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM dm_messages WHERE thread_id = ? AND sender_id <> ? AND created_at > ?",
    )
      .bind(thread.id, me, myRead?.last_read_at ?? 0)
      .first<{ count: number }>();
    const isFriend = await areFriends(env, me, peerId);
    const meta = await env.DB.prepare(
      "SELECT remark FROM friend_meta WHERE user_id = ? AND friend_user_id = ?",
    )
      .bind(me, peerId)
      .first<{ remark: string | null }>();
    const peer = await publicProfile(env, peerId, false);
    if (!peer) continue;
    const block = await dmBlockState(env, me, peerId);
    const blocked = block.blockedByMe || block.blockedMe;
    out.push({
      id: thread.id,
      peer,
      isFriend,
      remark: meta?.remark ?? null,
      stranger: !isFriend,
      lastMessage: {
        id: last.id,
        senderId: last.sender_id,
        content: last.content,
        createdAt: last.created_at,
      },
      lastMessageAt: last.created_at,
      unreadCount: blocked ? 0 : (unread?.count ?? 0),
      peerReadAt: isFriend ? (peerRead?.last_read_at ?? null) : null,
      blockedByMe: block.blockedByMe,
      blockedMe: block.blockedMe,
    });
  }
  out.sort((a, b) => b.lastMessageAt - a.lastMessageAt);
  return json({ threads: out });
}

async function handleListDmMessages(
  request: Request,
  env: Env,
  peerId: string,
  url: URL,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  if (peerId === me) {
    throw new HttpError(400, "invalid_target", "不能与自己私聊");
  }
  const peer = await publicProfile(env, peerId, false);
  if (!peer) {
    throw new HttpError(404, "user_not_found", "用户不存在");
  }
  const isFriend = await areFriends(env, me, peerId);
  const thread = await findDmThread(env, me, peerId);
  const now = Date.now();
  const block = await dmBlockState(env, me, peerId);
  const myRestrictedUntil =
    auth.user.dmRestrictedUntil > now ? auth.user.dmRestrictedUntil : 0;
  if (!thread) {
    return json({
      messages: [],
      nextCursor: null,
      hasMore: false,
      peer,
      isFriend,
      stranger: !isFriend,
      peerReadAt: null,
      blockedByMe: block.blockedByMe,
      blockedMe: block.blockedMe,
      myRestrictedUntil,
    });
  }
  const limitRaw = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
  const limit = Number.isFinite(limitRaw)
    ? Math.min(Math.max(limitRaw, 1), MESSAGE_PAGE_MAX)
    : MESSAGE_PAGE_DEFAULT;
  const before = url.searchParams.get("before");
  const after = url.searchParams.get("after");
  if (before && after) {
    throw new HttpError(400, "validation_error", "before 与 after 不能同时使用");
  }

  const where: string[] = ["thread_id = ?"];
  const binds: unknown[] = [thread.id];
  const cursorId = before ?? after;
  let cursorRow: { created_at: number; rid: number } | null = null;
  if (cursorId) {
    cursorRow =
      (await env.DB.prepare(
        "SELECT created_at, rowid AS rid FROM dm_messages WHERE id = ? AND thread_id = ?",
      )
        .bind(cursorId, thread.id)
        .first<{ created_at: number; rid: number }>()) ?? null;
    if (!cursorRow) {
      throw new HttpError(400, "invalid_cursor", "分页游标无效");
    }
  }
  let orderSql: string;
  if (after && cursorRow) {
    where.push("(created_at > ? OR (created_at = ? AND rowid > ?))");
    binds.push(cursorRow.created_at, cursorRow.created_at, cursorRow.rid);
    orderSql = "ORDER BY created_at ASC, rowid ASC";
  } else if (before && cursorRow) {
    where.push("(created_at < ? OR (created_at = ? AND rowid < ?))");
    binds.push(cursorRow.created_at, cursorRow.created_at, cursorRow.rid);
    orderSql = "ORDER BY created_at DESC, rowid DESC";
  } else {
    orderSql = "ORDER BY created_at DESC, rowid DESC";
  }
  const rows = await env.DB.prepare(
    `SELECT id, sender_id, content, created_at FROM dm_messages
      WHERE ${where.join(" AND ")} ${orderSql} LIMIT ?`,
  )
    .bind(...binds, limit + 1)
    .all<{ id: string; sender_id: string; content: string; created_at: number }>();
  const raw = rows.results ?? [];
  const hasMore = raw.length > limit;
  let page = raw.slice(0, limit);
  let nextCursor: string | null = null;
  if (!after) {
    page = page.reverse();
    if (hasMore && page.length > 0) nextCursor = page[0].id;
  }
  const peerRead = isFriend
    ? await env.DB.prepare(
        "SELECT last_read_at FROM dm_reads WHERE thread_id = ? AND user_id = ?",
      )
        .bind(thread.id, peerId)
        .first<{ last_read_at: number }>()
    : null;
  return json({
    messages: page.map((row) => ({
      id: row.id,
      senderId: row.sender_id,
      content: row.content,
      createdAt: row.created_at,
    })),
    nextCursor,
    hasMore,
    peer,
    isFriend,
    stranger: !isFriend,
    peerReadAt: isFriend ? (peerRead?.last_read_at ?? null) : null,
    blockedByMe: block.blockedByMe,
    blockedMe: block.blockedMe,
    myRestrictedUntil,
  });
}

async function handleSendDmMessage(
  request: Request,
  env: Env,
  peerId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  if (peerId === me) {
    throw new HttpError(400, "invalid_target", "不能与自己私聊");
  }
  const peer = await env.DB.prepare(
    "SELECT id, allow_stranger_dm FROM users WHERE id = ?",
  )
    .bind(peerId)
    .first<{ id: string; allow_stranger_dm: number }>();
  if (!peer) {
    throw new HttpError(404, "user_not_found", "用户不存在");
  }
  const now = Date.now();
  if (auth.user.dmRestrictedUntil > now) {
    throw new HttpError(403, "dm_restricted", "你的私聊功能已被管理员暂停，暂时无法发送消息", {
      restrictedUntil: auth.user.dmRestrictedUntil,
    });
  }
  const block = await dmBlockState(env, me, peerId);
  if (block.blockedByMe || block.blockedMe) {
    throw new HttpError(
      403,
      "dm_blocked",
      block.blockedByMe ? "你已拉黑对方，解除拉黑后才能发送消息" : "对方已将你拉黑，无法发送消息",
      block,
    );
  }
  const body = await readJson(request);
  const content = requireString(body, "content", "消息内容", {
    min: 1,
    max: MESSAGE_MAX_CHARS,
  });
  let thread = await findDmThread(env, me, peerId);
  if (!thread) {
    const isFriend = await areFriends(env, me, peerId);
    if (!isFriend && !peer.allow_stranger_dm) {
      throw new HttpError(403, "dm_not_allowed", "对方暂不接受陌生人私聊");
    }
    thread = await ensureDmThread(env, me, peerId);
  }
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO dm_messages (id, thread_id, sender_id, content, created_at) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(id, thread.id, me, content, now)
    .run();
  return json(
    {
      message: { id, senderId: me, content, createdAt: now },
      threadId: thread.id,
    },
    201,
  );
}

async function handleMarkDmRead(
  request: Request,
  env: Env,
  peerId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  if (peerId === auth.user.id) {
    throw new HttpError(400, "invalid_target", "不能与自己私聊");
  }
  const thread = await findDmThread(env, auth.user.id, peerId);
  if (!thread) {
    return json({ ok: true, lastReadAt: null });
  }
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO dm_reads (thread_id, user_id, last_read_at) VALUES (?, ?, ?)
     ON CONFLICT (thread_id, user_id) DO UPDATE SET
       last_read_at = MAX(dm_reads.last_read_at, excluded.last_read_at)`,
  )
    .bind(thread.id, auth.user.id, now)
    .run();
  return json({ ok: true, lastReadAt: now });
}

const DM_REPORT_CATEGORIES = ["spam", "abuse", "harassment", "other"];
const DM_REPORT_NOTE_MAX = 500;
const DM_REPORT_FLAG_THRESHOLD = 3;
const DM_RESTRICT_DURATIONS = new Set([3600, 86400, 604800]);

function dmRestrictDurationLabel(seconds: number): string {
  if (seconds === 3600) return "1 小时";
  if (seconds === 86400) return "24 小时";
  if (seconds === 604800) return "7 天";
  return `${seconds} 秒`;
}

async function ensureDmPeerExists(env: Env, me: string, peerId: string): Promise<void> {
  if (peerId === me) {
    throw new HttpError(400, "invalid_target", "不能对自己执行该操作");
  }
  const peer = await env.DB.prepare("SELECT id FROM users WHERE id = ?")
    .bind(peerId)
    .first<{ id: string }>();
  if (!peer) {
    throw new HttpError(404, "user_not_found", "用户不存在");
  }
}

async function handleBlockDmUser(
  request: Request,
  env: Env,
  peerId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  await ensureDmPeerExists(env, me, peerId);
  const now = Date.now();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO dm_blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)",
  )
    .bind(me, peerId, now)
    .run();
  const row = await env.DB.prepare(
    "SELECT created_at FROM dm_blocks WHERE blocker_id = ? AND blocked_id = ?",
  )
    .bind(me, peerId)
    .first<{ created_at: number }>();
  return json({ blocked: true, blockedAt: row?.created_at ?? now });
}

async function handleUnblockDmUser(
  request: Request,
  env: Env,
  peerId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  await ensureDmPeerExists(env, me, peerId);
  await env.DB.prepare("DELETE FROM dm_blocks WHERE blocker_id = ? AND blocked_id = ?")
    .bind(me, peerId)
    .run();
  return json({ blocked: false });
}

async function handleCreateDmReport(
  request: Request,
  env: Env,
  peerId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  await ensureDmPeerExists(env, me, peerId);
  const body = await readJson(request);
  const category = typeof body.category === "string" ? body.category : "";
  if (!DM_REPORT_CATEGORIES.includes(category)) {
    throw new HttpError(400, "validation_error", "举报分类无效");
  }
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (!note) {
    throw new HttpError(400, "validation_error", "请填写举报说明");
  }
  if (note.length > DM_REPORT_NOTE_MAX) {
    throw new HttpError(400, "validation_error", `举报说明不能超过 ${DM_REPORT_NOTE_MAX} 个字符`);
  }
  const messageId =
    body.messageId === undefined || body.messageId === null || body.messageId === ""
      ? null
      : requireString(body, "messageId", "消息", { min: 1, max: 64 });
  const thread = await ensureDmThread(env, me, peerId);
  if (messageId) {
    const message = await env.DB.prepare(
      "SELECT id, sender_id FROM dm_messages WHERE id = ? AND thread_id = ?",
    )
      .bind(messageId, thread.id)
      .first<{ id: string; sender_id: string }>();
    if (!message || message.sender_id !== peerId) {
      throw new HttpError(400, "invalid_message", "被举报的消息不存在或不属于对方");
    }
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO dm_reports
       (id, thread_id, reporter_id, reported_id, message_id, category, note, created_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')`,
  )
    .bind(id, thread.id, me, peerId, messageId, category, note, now)
    .run();
  // 举报提交后不返回进度信息；举报人不会收到任何后续处理进度通知。
  return json({ id, createdAt: now }, 201);
}

interface DmReportRow {
  id: string;
  thread_id: string;
  reporter_id: string;
  reported_id: string;
  message_id: string | null;
  category: string;
  note: string;
  created_at: number;
  status: string;
  resolved_at: number | null;
  resolved_by: string | null;
  resolution: string | null;
  resolution_note: string;
}

async function adminDmReportJson(
  env: Env,
  row: DmReportRow,
  cache: Map<string, Record<string, unknown> | null>,
  restrictedCache: Map<string, number>,
): Promise<Record<string, unknown>> {
  const loadProfile = async (id: string) => {
    if (!cache.has(id)) cache.set(id, await publicProfile(env, id, false));
    return cache.get(id) ?? null;
  };
  let restrictedUntil = restrictedCache.get(row.reported_id);
  if (restrictedUntil === undefined) {
    const user = await env.DB.prepare("SELECT dm_restricted_until FROM users WHERE id = ?")
      .bind(row.reported_id)
      .first<{ dm_restricted_until: number }>();
    restrictedUntil = user?.dm_restricted_until ?? 0;
    restrictedCache.set(row.reported_id, restrictedUntil);
  }
  return {
    id: row.id,
    threadId: row.thread_id,
    reporterId: row.reporter_id,
    reportedId: row.reported_id,
    reporter: await loadProfile(row.reporter_id),
    reported: await loadProfile(row.reported_id),
    messageId: row.message_id,
    category: row.category,
    note: row.note,
    createdAt: row.created_at,
    status: row.status,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
    resolution: row.resolution,
    resolutionNote: row.resolution_note,
    reportedRestrictedUntil: restrictedUntil,
  };
}

async function handleAdminDmReports(
  request: Request,
  env: Env,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await requireAdmin(auth);
  const rows = await env.DB.prepare(
    `SELECT id, thread_id, reporter_id, reported_id, message_id, category, note,
            created_at, status, resolved_at, resolved_by, resolution, resolution_note
       FROM dm_reports
      ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END, created_at DESC
      LIMIT 100`,
  ).all<DmReportRow>();
  const cache = new Map<string, Record<string, unknown> | null>();
  const restrictedCache = new Map<string, number>();
  const reports: Array<Record<string, unknown>> = [];
  for (const row of rows.results ?? []) {
    reports.push(await adminDmReportJson(env, row, cache, restrictedCache));
  }
  const counts = await env.DB.prepare(
    "SELECT status, COUNT(*) AS count FROM dm_reports GROUP BY status",
  ).all<{ status: string; count: number }>();
  let openReports = 0;
  let resolvedReports = 0;
  for (const row of counts.results ?? []) {
    if (row.status === "open") openReports = row.count;
    if (row.status === "resolved") resolvedReports = row.count;
  }
  const flaggedRows = await env.DB.prepare(
    `SELECT r.reported_id AS user_id, COUNT(*) AS open_count, MAX(r.created_at) AS latest_at,
            u.dm_restricted_until AS restricted_until
       FROM dm_reports r JOIN users u ON u.id = r.reported_id
      WHERE r.status = 'open'
      GROUP BY r.reported_id
     HAVING COUNT(*) >= ?
      ORDER BY open_count DESC, latest_at DESC`,
  )
    .bind(DM_REPORT_FLAG_THRESHOLD)
    .all<{
      user_id: string;
      open_count: number;
      latest_at: number;
      restricted_until: number;
    }>();
  const flaggedUsers: Array<Record<string, unknown>> = [];
  for (const row of flaggedRows.results ?? []) {
    const profile = await publicProfile(env, row.user_id, false);
    if (!profile) continue;
    flaggedUsers.push({
      user: profile,
      openCount: row.open_count,
      latestReportAt: row.latest_at,
      restrictedUntil: row.restricted_until,
    });
  }
  return json({
    summary: {
      openReports,
      resolvedReports,
      threshold: DM_REPORT_FLAG_THRESHOLD,
      flaggedUsers,
    },
    reports,
  });
}

async function handleResolveDmReport(
  request: Request,
  env: Env,
  reportId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await requireAdmin(auth);
  const body = await readJson(request);
  const decision = typeof body.decision === "string" ? body.decision : "";
  if (!["warning", "restrict_dm", "dismiss"].includes(decision)) {
    throw new HttpError(400, "validation_error", "处理决定无效");
  }
  let durationSeconds = 0;
  if (decision === "restrict_dm") {
    const raw = Number(body.durationSeconds);
    if (!DM_RESTRICT_DURATIONS.has(raw)) {
      throw new HttpError(400, "validation_error", "私聊限制时长只能是 1 小时、24 小时或 7 天");
    }
    durationSeconds = raw;
  }
  const note = typeof body.note === "string" ? body.note.trim() : "";
  if (note.length > DM_REPORT_NOTE_MAX) {
    throw new HttpError(400, "validation_error", `处理说明不能超过 ${DM_REPORT_NOTE_MAX} 个字符`);
  }
  const report = await env.DB.prepare(
    `SELECT id, thread_id, reporter_id, reported_id, message_id, category, note,
            created_at, status, resolved_at, resolved_by, resolution, resolution_note
       FROM dm_reports WHERE id = ?`,
  )
    .bind(reportId)
    .first<DmReportRow>();
  if (!report) {
    throw new HttpError(404, "report_not_found", "举报记录不存在");
  }
  if (report.status !== "open") {
    throw new HttpError(409, "report_already_resolved", "该举报已处理");
  }
  const now = Date.now();
  let noticeContent: string | null = null;
  let restrictedUntil: number | null = null;
  const statements: D1PreparedStatement[] = [];
  if (decision === "warning") {
    noticeContent = "管理员已就你收到的举报作出处理：警告。请遵守私聊行为规范。";
  } else if (decision === "restrict_dm") {
    const target = await env.DB.prepare("SELECT dm_restricted_until FROM users WHERE id = ?")
      .bind(report.reported_id)
      .first<{ dm_restricted_until: number }>();
    const base = Math.max(now, target?.dm_restricted_until ?? 0);
    restrictedUntil = base + durationSeconds * 1000;
    noticeContent = `管理员已就你收到的举报作出处理：暂停私聊功能 ${dmRestrictDurationLabel(durationSeconds)}。`;
    statements.push(
      env.DB.prepare("UPDATE users SET dm_restricted_until = ? WHERE id = ?").bind(
        restrictedUntil,
        report.reported_id,
      ),
    );
  }
  if (noticeContent) {
    const noticeId = crypto.randomUUID();
    statements.push(
      env.DB.prepare(
        "INSERT INTO dm_user_notices (id, user_id, kind, report_id, content, created_at) VALUES (?, ?, 'report_result', ?, ?, ?)",
      ).bind(noticeId, report.reported_id, report.id, noticeContent, now),
    );
  }
  statements.push(
    env.DB.prepare(
      `UPDATE dm_reports
          SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = ?, resolution_note = ?
        WHERE id = ? AND status = 'open'`,
    ).bind(now, auth.user.id, decision, note, report.id),
  );
  await env.DB.batch(statements);
  return json({ ok: true, resolution: decision, restrictedUntil });
}

async function handleListDmNotices(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const rows = await env.DB.prepare(
    `SELECT id, kind, content, created_at, read_at FROM dm_user_notices
      WHERE user_id = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 50`,
  )
    .bind(auth.user.id)
    .all<{ id: string; kind: string; content: string; created_at: number; read_at: number | null }>();
  return json({
    notices: (rows.results ?? []).map((row) => ({
      id: row.id,
      kind: row.kind,
      content: row.content,
      createdAt: row.created_at,
      readAt: row.read_at,
    })),
  });
}

async function handleReadDmNotice(
  request: Request,
  env: Env,
  noticeId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE dm_user_notices SET read_at = ? WHERE id = ? AND user_id = ? AND read_at IS NULL",
  )
    .bind(now, noticeId, auth.user.id)
    .run();
  return json({ ok: true });
}

interface ChannelActivityRow {
  id: string;
  group_id: string;
  channel_id: string;
  author_id: string;
  content: string;
  created_at: number;
  group_name: string;
  channel_name: string;
  author_name: string;
  attachment_count: number;
}

interface ChannelLatestRow {
  channel_id: string;
  latest_author_id: string;
  latest_at: number;
}

interface VoiceInviteRow {
  id: string;
  group_id: string;
  channel_id: string;
  from_user_id: string;
  to_user_id: string;
  accepted_at: number | null;
  created_at: number;
  expires_at: number;
  group_name: string;
  channel_name: string;
  from_user_name: string;
}

const VOICE_INVITE_TTL_MS = 10 * 60 * 1000;

async function handleCreateVoiceInvite(
  request: Request,
  env: Env,
  friendId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  if (friendId === me) {
    throw new HttpError(400, "invalid_target", "不能邀请自己加入语音");
  }
  const body = await readJson(request);
  const channelId = requireString(body, "channelId", "频道", { min: 1, max: 64 });
  if (!(await areFriends(env, me, friendId))) {
    throw new HttpError(403, "not_friends", "只能邀请好友加入语音频道");
  }
  const channel = await env.DB.prepare(
    "SELECT id, group_id, name FROM channels WHERE id = ?",
  )
    .bind(channelId)
    .first<{ id: string; group_id: string; name: string }>();
  if (!channel) {
    throw new HttpError(404, "channel_not_found", "频道不存在或你没有访问权限");
  }
  await requireMember(env, channel.group_id, me);
  const targetMembership = await getMembership(env, channel.group_id, friendId);
  if (!targetMembership) {
    throw new HttpError(
      409,
      "friend_not_member",
      "对方不在该群组中，无法加入该语音频道",
    );
  }
  const now = Date.now();
  const active = await env.DB.prepare(
    `SELECT 1 AS x FROM voice_sessions
      WHERE channel_id = ? AND user_id = ? AND expires_at > ?`,
  )
    .bind(channel.id, me, Math.floor(now / 1000))
    .first<{ x: number }>();
  if (!active) {
    throw new HttpError(409, "inviter_not_in_voice", "你当前不在该语音频道，无法发出邀请");
  }
  const group = await env.DB.prepare("SELECT name FROM groups WHERE id = ?")
    .bind(channel.group_id)
    .first<{ name: string }>();
  if (!group) {
    throw new HttpError(404, "group_not_found", "群组不存在或你没有访问权限");
  }
  const id = crypto.randomUUID();
  const expiresAt = now + VOICE_INVITE_TTL_MS;
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM voice_invites
        WHERE from_user_id = ? AND to_user_id = ? AND channel_id = ? AND accepted_at IS NULL`,
    ).bind(me, friendId, channel.id),
    env.DB.prepare(
      `INSERT INTO voice_invites
         (id, group_id, channel_id, from_user_id, to_user_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).bind(id, channel.group_id, channel.id, me, friendId, now, expiresAt),
  ]);
  const inviter = await publicProfile(env, me, false);
  return json(
    {
      invite: {
        id,
        groupId: channel.group_id,
        groupName: group.name,
        channelId: channel.id,
        channelName: channel.name,
        fromUserId: me,
        fromUserName: auth.user.displayName,
        toUserId: friendId,
        createdAt: now,
        expiresAt,
        fromUser: inviter,
      },
    },
    201,
  );
}

async function handleAcceptVoiceInvite(
  request: Request,
  env: Env,
  inviteId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  const now = Date.now();
  const invite = await env.DB.prepare(
    `SELECT vi.id, vi.group_id, vi.channel_id, vi.from_user_id, vi.to_user_id,
            vi.accepted_at, vi.created_at, vi.expires_at,
            g.name AS group_name, c.name AS channel_name
       FROM voice_invites vi
       JOIN groups g ON g.id = vi.group_id
       JOIN channels c ON c.id = vi.channel_id
      WHERE vi.id = ? AND vi.to_user_id = ?`,
  )
    .bind(inviteId, me)
    .first<VoiceInviteRow>();
  if (!invite) {
    throw new HttpError(404, "invite_not_found", "语音邀请不存在或已失效");
  }
  if (invite.accepted_at !== null) {
    throw new HttpError(409, "invite_handled", "语音邀请已处理");
  }
  if (invite.expires_at <= now) {
    throw new HttpError(410, "invite_expired", "语音邀请已过期");
  }
  if (!(await areFriends(env, invite.from_user_id, me))) {
    throw new HttpError(403, "not_friends", "对方已不是你的好友");
  }
  const membership = await requireMember(env, invite.group_id, me);
  throwIfMuted(membership);
  const active = await env.DB.prepare(
    `SELECT 1 AS x FROM voice_sessions
      WHERE channel_id = ? AND user_id = ? AND expires_at > ?`,
  )
    .bind(invite.channel_id, invite.from_user_id, Math.floor(now / 1000))
    .first<{ x: number }>();
  if (!active) {
    throw new HttpError(409, "inviter_not_in_voice", "对方已不在该语音频道");
  }
  await env.DB.prepare(
    "UPDATE voice_invites SET accepted_at = ? WHERE id = ? AND accepted_at IS NULL",
  )
    .bind(now, inviteId)
    .run();
  return json({
    groupId: invite.group_id,
    groupName: invite.group_name,
    channelId: invite.channel_id,
    channelName: invite.channel_name,
  });
}

async function handleDeclineVoiceInvite(
  request: Request,
  env: Env,
  inviteId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  await env.DB.prepare("DELETE FROM voice_invites WHERE id = ? AND to_user_id = ?")
    .bind(inviteId, auth.user.id)
    .run();
  return json({ ok: true });
}

// 跨群组的新消息通知源：只返回当前用户所在群组的其他成员消息，客户端按本地游标轮询。
async function handleChannelActivity(
  request: Request,
  env: Env,
  url: URL,
): Promise<Response> {
  const auth = await authenticate(request, env);
  const me = auth.user.id;
  const now = Date.now();
  const dmNotices = await unreadDmNotices(env, me);
  const channelRows = await env.DB.prepare(
    `SELECT c.id AS channel_id, m.author_id AS latest_author_id, m.created_at AS latest_at
       FROM channels c
       JOIN groups g ON g.id = c.group_id
       JOIN group_members gm ON gm.group_id = c.group_id AND gm.user_id = ?
       JOIN messages m ON m.id = (
         SELECT m2.id FROM messages m2
          WHERE m2.channel_id = c.id AND m2.kind = 'user' AND m2.expired_at IS NULL
          ORDER BY m2.created_at DESC, m2.rowid DESC LIMIT 1
       )
      WHERE (g.dissolve_at IS NULL OR g.dissolve_at > ?)`,
  )
    .bind(me, now)
    .all<ChannelLatestRow>();
  const channels = (channelRows.results ?? []).map((row) => ({
    channelId: row.channel_id,
    latestAt: row.latest_at,
    latestAuthorId: row.latest_author_id,
  }));
  const voiceInviteRows = await env.DB.prepare(
    `SELECT vi.id, vi.group_id, vi.channel_id, vi.from_user_id, vi.to_user_id,
            vi.accepted_at, vi.created_at, vi.expires_at,
            g.name AS group_name, c.name AS channel_name, u.display_name AS from_user_name
       FROM voice_invites vi
       JOIN groups g ON g.id = vi.group_id
       JOIN channels c ON c.id = vi.channel_id
       JOIN users u ON u.id = vi.from_user_id
       JOIN group_members gm ON gm.group_id = vi.group_id AND gm.user_id = vi.to_user_id
       JOIN voice_sessions vs
         ON vs.channel_id = vi.channel_id AND vs.user_id = vi.from_user_id AND vs.expires_at > ?
       JOIN friendships f ON
         (f.user_low_id = vi.from_user_id AND f.user_high_id = vi.to_user_id)
         OR (f.user_high_id = vi.from_user_id AND f.user_low_id = vi.to_user_id)
      WHERE vi.to_user_id = ? AND vi.accepted_at IS NULL AND vi.expires_at > ?
        AND (g.dissolve_at IS NULL OR g.dissolve_at > ?)
      ORDER BY vi.created_at DESC
      LIMIT 20`,
  )
    .bind(Math.floor(now / 1000), me, now, now)
    .all<VoiceInviteRow>();
  const voiceInvites = (voiceInviteRows.results ?? []).map((row) => ({
    id: row.id,
    groupId: row.group_id,
    groupName: row.group_name,
    channelId: row.channel_id,
    channelName: row.channel_name,
    fromUserId: row.from_user_id,
    fromUserName: row.from_user_name,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  }));
  const rawSince = url.searchParams.get("since");
  if (rawSince === null) {
    return json({ cursor: now, messages: [], channels, voiceInvites, dmNotices });
  }
  const since = Number(rawSince);
  if (!Number.isFinite(since) || since < 0) {
    throw new HttpError(400, "invalid_since", "无效的消息通知游标");
  }
  const effectiveSince = Math.max(since, now - 10 * 60 * 1000);
  const limit = 100;
  const rows = await env.DB.prepare(
    `SELECT m.id, m.group_id, m.channel_id, m.author_id, m.content, m.created_at,
            g.name AS group_name, c.name AS channel_name, u.display_name AS author_name,
            (SELECT COUNT(*) FROM attachments a WHERE a.message_id = m.id) AS attachment_count
       FROM messages m
       JOIN groups g ON g.id = m.group_id
       JOIN channels c ON c.id = m.channel_id
       JOIN group_members gm ON gm.group_id = m.group_id AND gm.user_id = ?
       JOIN users u ON u.id = m.author_id
      WHERE m.kind = 'user' AND m.author_id <> ?
        AND m.created_at >= ? AND m.created_at <= ?
        AND m.expired_at IS NULL
        AND (g.dissolve_at IS NULL OR g.dissolve_at > ?)
      ORDER BY m.created_at ASC, m.rowid ASC
      LIMIT ?`,
  )
    .bind(me, me, effectiveSince, now, now, limit)
    .all<ChannelActivityRow>();
  const list = rows.results ?? [];
  const truncated = list.length >= limit;
  const last = list[list.length - 1];
  return json({
    cursor: truncated && last ? last.created_at : now,
    channels,
    voiceInvites,
    dmNotices,
    messages: list.map((row) => ({
      id: row.id,
      groupId: row.group_id,
      groupName: row.group_name,
      channelId: row.channel_id,
      channelName: row.channel_name,
      authorId: row.author_id,
      authorName: row.author_name,
      content: row.content.length > 160 ? `${row.content.slice(0, 160)}…` : row.content,
      hasAttachment: (row.attachment_count ?? 0) > 0,
      createdAt: row.created_at,
    })),
  });
}

// ---------------------------------------------------------------------------
// 路由入口
// ---------------------------------------------------------------------------

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const method = request.method.toUpperCase();
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const segments = path.split("/").filter(Boolean).map((part) => decodeURIComponent(part));

  if (method === "GET" && path === "/api/health") {
    return json({ ok: true, service: "lume-api", time: Date.now() });
  }

  if (method === "GET" && path === "/api/config") {
    return handleGetConfig(env);
  }

  if (segments[0] !== "api") {
    throw new HttpError(404, "not_found", "接口不存在");
  }

  if (segments[1] === "auth") {
    const action = segments[2];
    if (method === "POST" && action === "register" && segments.length === 3) {
      return handleRegister(request, env);
    }
    if (method === "POST" && action === "login" && segments.length === 3) {
      return handleLogin(request, env);
    }
    if (method === "POST" && action === "logout" && segments.length === 3) {
      return handleLogout(request, env);
    }
    if (method === "GET" && action === "me" && segments.length === 3) {
      return handleMe(request, env);
    }
    if (method === "PATCH" && action === "me" && segments.length === 3) {
      return handleUpdateMe(request, env);
    }
    if (method === "DELETE" && action === "me" && segments.length === 3) {
      return handleDeleteAccount(request, env);
    }
    if (action === "me" && segments.length === 4 && segments[3] === "avatar") {
      if (method === "POST") return handleUploadAvatar(request, env);
      if (method === "DELETE") return handleDeleteAvatar(request, env);
    }
    if (
      method === "PATCH" &&
      action === "me" &&
      segments.length === 4 &&
      segments[3] === "settings"
    ) {
      return handleUpdateSettings(request, env);
    }
    if (method === "GET" && action === "presence" && segments.length === 3) {
      return handleGetPresence(request, env);
    }
    if (method === "PUT" && action === "presence" && segments.length === 3) {
      return handleUpdatePresence(request, env);
    }
  }

  if (segments[1] === "users") {
    if (segments.length === 4 && segments[3] === "avatar" && method === "GET") {
      return handleGetUserAvatar(request, env, segments[2]);
    }
    if (segments.length === 3 && segments[2] === "search" && method === "GET") {
      return handleSearchUsers(request, env, url);
    }
    if (segments.length === 3 && method === "GET") {
      return handleGetUser(request, env, segments[2]);
    }
  }

  if (segments[1] === "friends") {
    if (segments.length === 2 && method === "GET") {
      return handleListFriends(request, env);
    }
    if (segments.length === 3 && segments[2] === "requests" && method === "POST") {
      return handleCreateFriendRequest(request, env);
    }
    if (segments.length === 3 && method === "DELETE") {
      return handleDeleteFriend(request, env, segments[2]);
    }
    if (segments.length === 3 && method === "PATCH") {
      return handleUpdateFriend(request, env, segments[2]);
    }
    if (
      segments.length === 4 &&
      segments[3] === "voice-invite" &&
      method === "POST"
    ) {
      return handleCreateVoiceInvite(request, env, segments[2]);
    }
    if (segments.length === 4 && segments[2] === "requests" && method === "DELETE") {
      return handleCancelFriendRequest(request, env, segments[3]);
    }
    if (
      segments.length === 5 &&
      segments[2] === "requests" &&
      segments[4] === "accept" &&
      method === "POST"
    ) {
      return handleAcceptFriendRequest(request, env, segments[3]);
    }
    if (
      segments.length === 5 &&
      segments[2] === "requests" &&
      segments[4] === "reject" &&
      method === "POST"
    ) {
      return handleRejectFriendRequest(request, env, segments[3]);
    }
    if (segments.length === 4 && segments[2] === "rejections" && method === "DELETE") {
      return handleDeleteRejection(request, env, segments[3]);
    }
  }

  if (segments[1] === "friend-groups") {
    if (segments.length === 2 && method === "POST") {
      return handleCreateFriendGroup(request, env);
    }
    if (segments.length === 3 && method === "PATCH") {
      return handleUpdateFriendGroup(request, env, segments[2]);
    }
    if (segments.length === 3 && method === "DELETE") {
      return handleDeleteFriendGroup(request, env, segments[2]);
    }
  }

  if (segments[1] === "dms") {
    if (segments.length === 2 && method === "GET") {
      return handleListDms(request, env);
    }
    if (segments.length === 4 && segments[3] === "messages") {
      if (method === "GET") return handleListDmMessages(request, env, segments[2], url);
      if (method === "POST") return handleSendDmMessage(request, env, segments[2]);
    }
    if (segments.length === 4 && segments[3] === "read" && method === "POST") {
      return handleMarkDmRead(request, env, segments[2]);
    }
    if (segments.length === 4 && segments[3] === "block") {
      if (method === "POST") return handleBlockDmUser(request, env, segments[2]);
      if (method === "DELETE") return handleUnblockDmUser(request, env, segments[2]);
    }
    if (segments.length === 4 && segments[3] === "reports" && method === "POST") {
      return handleCreateDmReport(request, env, segments[2]);
    }
  }

  if (segments[1] === "dm" && segments[2] === "notices") {
    if (segments.length === 3 && method === "GET") {
      return handleListDmNotices(request, env);
    }
    if (segments.length === 5 && segments[4] === "read" && method === "POST") {
      return handleReadDmNotice(request, env, segments[3]);
    }
  }

  if (segments[1] === "admin" && segments[2] === "dm-reports") {
    if (segments.length === 3 && method === "GET") {
      return handleAdminDmReports(request, env);
    }
    if (segments.length === 5 && segments[4] === "resolve" && method === "POST") {
      return handleResolveDmReport(request, env, segments[3]);
    }
  }

  if (segments[1] === "invites" && method === "POST" && segments.length === 4 && segments[3] === "redeem") {
    return handleRedeemInvite(request, env, segments[2]);
  }

  if (segments[1] === "channels" && segments.length === 3 && segments[2] === "activity") {
    if (method === "GET") return handleChannelActivity(request, env, url);
  }

  if (
    segments[1] === "voice-invites" &&
    segments.length === 4 &&
    segments[3] === "accept" &&
    method === "POST"
  ) {
    return handleAcceptVoiceInvite(request, env, segments[2]);
  }

  if (segments[1] === "voice-invites" && segments.length === 3 && method === "DELETE") {
    return handleDeclineVoiceInvite(request, env, segments[2]);
  }

  if (
    segments[1] === "channels" &&
    method === "POST" &&
    segments.length === 4 &&
    segments[3] === "token"
  ) {
    return handleCreateRtcToken(request, env, segments[2]);
  }

  if (segments[1] === "channels" && segments.length === 4 && segments[3] === "messages") {
    if (method === "GET") return handleListMessages(request, env, segments[2], url);
    if (method === "POST") return handleSendMessage(request, env, segments[2]);
  }

  if (segments[1] === "attachments" && method === "GET" && segments.length === 3) {
    return handleDownloadAttachment(request, env, segments[2]);
  }

  if (
    segments[1] === "channels" &&
    segments.length === 5 &&
    segments[3] === "voice"
  ) {
    if (method === "GET" && segments[4] === "state") {
      return handleVoiceState(request, env, segments[2], url);
    }
    if (method === "POST" && segments[4] === "leave") {
      return handleVoiceLeave(request, env, segments[2]);
    }
  }

  if (segments[1] === "groups") {
    if (segments.length === 2) {
      if (method === "GET") return handleListGroups(request, env);
      if (method === "POST") return handleCreateGroup(request, env);
    }
    if (segments.length === 3 && segments[2] === "search" && method === "GET") {
      return handleSearchGroups(request, env, url);
    }
    if (segments.length === 3 && method === "GET") {
      return handleGetGroup(request, env, segments[2]);
    }
    if (segments.length === 4) {
      const groupId = segments[2];
      const action = segments[3];
      if (action === "icon") {
        if (method === "GET") return handleGetGroupIcon(request, env, groupId);
        if (method === "POST") return handleUploadGroupIcon(request, env, groupId);
        if (method === "DELETE") return handleDeleteGroupIcon(request, env, groupId);
      }
      if (method === "POST" && action === "channels") {
        return handleCreateChannel(request, env, groupId);
      }
      if (method === "POST" && action === "invites") {
        return handleCreateInvite(request, env, groupId);
      }
      if (method === "POST" && action === "join") {
        return handleJoinPublic(request, env, groupId);
      }
      if (method === "POST" && action === "leave") {
        return handleLeaveGroup(request, env, groupId);
      }
      if (method === "POST" && action === "transfer") {
        return handleTransferOwnership(request, env, groupId);
      }
      if (method === "POST" && action === "retention") {
        return handleSetRetention(request, env, groupId);
      }
      if (method === "POST" && action === "reports") {
        return handleCreateReport(request, env, groupId);
      }
      if (method === "GET" && action === "moderation") {
        return handleGetModeration(request, env, groupId);
      }
      if (method === "POST" && action === "moderation-notes") {
        return handleAddModerationNote(request, env, groupId);
      }
      if (method === "POST" && action === "dissolve") {
        return handleScheduleDissolution(request, env, groupId);
      }
      if (method === "GET" && action === "archive") {
        return handleExportArchive(request, env, groupId);
      }
    }
    if (
      segments.length === 5 &&
      segments[3] === "dissolve" &&
      segments[4] === "cancel" &&
      method === "POST"
    ) {
      return handleCancelDissolution(request, env, segments[2]);
    }
    if (segments.length === 5 && segments[3] === "members" && method === "DELETE") {
      return handleRemoveMember(request, env, segments[2], segments[4]);
    }
    if (
      segments.length === 6 &&
      segments[3] === "members" &&
      segments[5] === "role" &&
      method === "POST"
    ) {
      return handleSetMemberRole(request, env, segments[2], segments[4]);
    }
    if (segments.length === 6 && segments[3] === "members" && segments[5] === "mute") {
      if (method === "POST") {
        return handleMuteMember(request, env, segments[2], segments[4]);
      }
      if (method === "DELETE") {
        return handleUnmuteMember(request, env, segments[2], segments[4]);
      }
    }
    if (
      segments.length === 6 &&
      segments[3] === "reports" &&
      segments[5] === "resolve" &&
      method === "POST"
    ) {
      return handleResolveReport(request, env, segments[2], segments[4]);
    }
  }

  throw new HttpError(404, "not_found", "接口不存在");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const response = await route(request, env);
      response.headers.set("x-content-type-options", "nosniff");
      return response;
    } catch (error) {
      if (error instanceof HttpError) {
        return errorResponse(error);
      }
      console.error("Unhandled error:", error);
      return errorResponse(new HttpError(500, "internal_error", "服务器内部错误"));
    }
  },
  async scheduled(_controller, env, ctx) {
    await purgeDueGroups(env);
    await env.DB.prepare("DELETE FROM voice_invites WHERE expires_at <= ?")
      .bind(Date.now())
      .run();
    const rows = await env.DB.prepare(
      "SELECT id, retention_days FROM groups WHERE retention_days IS NOT NULL",
    ).all<{ id: string; retention_days: number }>();
    for (const row of rows.results ?? []) {
      ctx.waitUntil(cleanupGroupMessages(env, row.id, row.retention_days));
    }
  },
} satisfies ExportedHandler<Env>;
