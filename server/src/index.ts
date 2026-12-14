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
}

interface AuthContext {
  tokenHash: string;
  user: {
    id: string;
    username: string;
    displayName: string;
    createdAt: number;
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
    `SELECT s.token_hash, u.id, u.username, u.display_name, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?`,
  )
    .bind(tokenHash, now)
    .first<{
      token_hash: string;
      id: string;
      username: string;
      display_name: string;
      created_at: number;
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
      createdAt: row.created_at,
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
): Promise<{ role: Role } | null> {
  const row = await env.DB.prepare(
    "SELECT role FROM group_members WHERE group_id = ? AND user_id = ?",
  )
    .bind(groupId, userId)
    .first<{ role: Role }>();
  return row ?? null;
}

async function isBanned(env: Env, groupId: string, userId: string): Promise<boolean> {
  const row = await env.DB.prepare(
    "SELECT 1 AS x FROM group_bans WHERE group_id = ? AND user_id = ?",
  )
    .bind(groupId, userId)
    .first<{ x: number }>();
  return Boolean(row);
}

async function requireMember(
  env: Env,
  groupId: string,
  userId: string,
): Promise<{ role: Role; group: GroupRow }> {
  const group = await env.DB.prepare(
    "SELECT id, name, description, visibility, owner_id, created_at, retention_days FROM groups WHERE id = ?",
  )
    .bind(groupId)
    .first<GroupRow>();
  if (!group) {
    throw new HttpError(404, "group_not_found", "群组不存在或你没有访问权限");
  }
  const membership = await getMembership(env, groupId, userId);
  if (!membership) {
    // 非成员（包括被移除进入黑名单者）看不到群组存在
    throw new HttpError(404, "group_not_found", "群组不存在或你没有访问权限");
  }
  return { role: membership.role, group };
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
}

async function groupSummary(
  env: Env,
  groupId: string,
  userId: string,
): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare(
    `SELECT g.id, g.name, g.description, g.visibility, g.owner_id, g.created_at, g.retention_days,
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
): Promise<{ channel: ChannelRow; role: Role; group: GroupRow }> {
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
  const { channel } = await requireChannel(env, channelId, auth.user.id);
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
  try {
    await env.DB.prepare(
      "INSERT INTO users (id, username, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(userId, username, displayName, passwordHash, now)
      .run();
  } catch (error) {
    const message = String(error);
    if (message.includes("UNIQUE")) {
      throw new HttpError(409, "username_taken", "该账号已被注册");
    }
    throw error;
  }
  const token = await createSession(env, env.DB, userId);
  return json(
    {
      token,
      user: { id: userId, username, displayName, createdAt: now },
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
    "SELECT id, username, display_name, password_hash, created_at FROM users WHERE username = ?",
  )
    .bind(rawUsername)
    .first<UserRow>();
  if (!user || !(await verifyPassword(rawPassword, user.password_hash))) {
    throw new HttpError(401, "invalid_credentials", "账号或密码错误");
  }
  const token = await createSession(env, env.DB, user.id);
  return json({
    token,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      createdAt: user.created_at,
    },
  });
}

async function handleLogout(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(auth.tokenHash),
    env.DB.prepare("DELETE FROM voice_sessions WHERE session_hash = ?").bind(auth.tokenHash),
  ]);
  return json({ ok: true });
}

async function handleMe(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  return json({ user: auth.user });
}

async function handleListGroups(request: Request, env: Env): Promise<Response> {
  const auth = await authenticate(request, env);
  const rows = await env.DB.prepare(
    `SELECT g.id, g.name, g.description, g.visibility, g.owner_id, g.created_at,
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
  const q = (url.searchParams.get("q") ?? "").trim();
  if (q.length === 0) {
    return json({ groups: [] });
  }
  if (q.length > 48) {
    throw new HttpError(400, "validation_error", "搜索关键词过长");
  }
  const pattern = `%${escapeLike(q)}%`;
  const rows = await env.DB.prepare(
    `SELECT g.id, g.name, g.description,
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
    };
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      memberCount: row.member_count,
      joined: Boolean(row.joined),
    };
  });
  return json({ groups });
}

async function handleGetGroup(request: Request, env: Env, groupId: string): Promise<Response> {
  const auth = await authenticate(request, env);
  const { role, group } = await requireMember(env, groupId, auth.user.id);

  const [channelsResult, membersResult, eventsResult, countResult] = await Promise.all([
    env.DB.prepare(
      "SELECT id, name, created_at FROM channels WHERE group_id = ? ORDER BY created_at ASC, rowid ASC",
    )
      .bind(groupId)
      .all<{ id: string; name: string; created_at: number }>(),
    env.DB.prepare(
      `SELECT u.id, u.username, u.display_name, gm.role, gm.joined_at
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
      role: member.role,
      joinedAt: member.joined_at,
    })),
    events: (eventsResult.results ?? []).map((event) => ({
      id: event.id,
      channelId: event.channel_id,
      content: event.content,
      createdAt: event.created_at,
    })),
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
  await requireMember(env, channel.group_id, auth.user.id);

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
  if (existing && existing.channel_id === channel.id && existing.session_hash === auth.tokenHash) {
    leaseId = existing.lease_id;
  } else {
    leaseId = crypto.randomUUID();
    replaced = Boolean(existing && existing.channel_id === channel.id);
    leftChannelId = existing && existing.channel_id !== channel.id ? existing.channel_id : null;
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
  await env.DB.prepare(
    "DELETE FROM voice_sessions WHERE channel_id = ? AND user_id = ? AND lease_id = ?",
  )
    .bind(channelId, auth.user.id, leaseId)
    .run();
  return json({ ok: true });
}

async function handleCreateInvite(
  request: Request,
  env: Env,
  groupId: string,
): Promise<Response> {
  const auth = await authenticate(request, env);
  // 所有群组成员都可以创建一次性入群链接
  await requireMember(env, groupId, auth.user.id);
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
  const group = await env.DB.prepare("SELECT id, name FROM groups WHERE id = ?")
    .bind(invite.group_id)
    .first<{ id: string; name: string }>();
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
  const group = await env.DB.prepare(
    "SELECT id, name, visibility FROM groups WHERE id = ?",
  )
    .bind(groupId)
    .first<{ id: string; name: string; visibility: Visibility }>();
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
  return json({ ok: true, role: nextRole });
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
  }

  if (segments[1] === "invites" && method === "POST" && segments.length === 4 && segments[3] === "redeem") {
    return handleRedeemInvite(request, env, segments[2]);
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
    const rows = await env.DB.prepare(
      "SELECT id, retention_days FROM groups WHERE retention_days IS NOT NULL",
    ).all<{ id: string; retention_days: number }>();
    for (const row of rows.results ?? []) {
      ctx.waitUntil(cleanupGroupMessages(env, row.id, row.retention_days));
    }
  },
} satisfies ExportedHandler<Env>;
