// Lume Cloudflare Worker API
//
// 只保留核心能力：创建/加入房间（房间码）、声网 Token（主/备双套凭据）、
// 房间内 WebSocket 信令（P2P 屏幕分享）、Web 观看端静态资源。
// 没有账号、登录、群组、好友、私信。

import { buildRtcToken, validateAgoraCredentials } from "./agora_token";
import { RoomDO } from "./room";
import { generateRoomCode, isValidRoomCode } from "./room_code";

export { RoomDO };
export { generateRoomCode, isValidRoomCode };

export interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS?: Fetcher;
  /** 主用声网凭据（新） */
  AGORA_APP_ID?: string;
  AGORA_APP_CERTIFICATE?: string;
  /** 备用声网凭据（旧） */
  AGORA_BACKUP_APP_ID?: string;
  AGORA_BACKUP_APP_CERTIFICATE?: string;
  AGORA_TOKEN_TTL_SECONDS?: string;
}

type CredentialKey = "primary" | "backup";

interface AppCredential {
  key: CredentialKey;
  appId: string;
  certificate: string;
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function error(status: number, code: string, message: string): Response {
  return json({ error: code, message }, status);
}

function configuredCredentials(env: Env): AppCredential[] {
  const list: AppCredential[] = [];
  if (env.AGORA_APP_ID?.trim() && env.AGORA_APP_CERTIFICATE?.trim()) {
    list.push({
      key: "primary",
      appId: env.AGORA_APP_ID.trim(),
      certificate: env.AGORA_APP_CERTIFICATE.trim(),
    });
  }
  if (env.AGORA_BACKUP_APP_ID?.trim() && env.AGORA_BACKUP_APP_CERTIFICATE?.trim()) {
    list.push({
      key: "backup",
      appId: env.AGORA_BACKUP_APP_ID.trim(),
      certificate: env.AGORA_BACKUP_APP_CERTIFICATE.trim(),
    });
  }
  for (const cred of list) validateAgoraCredentials(cred.appId, cred.certificate);
  return list;
}

function pickCredential(env: Env, requested: CredentialKey | undefined): AppCredential {
  const creds = configuredCredentials(env);
  if (creds.length === 0) throw new Error("服务端未配置声网凭据");
  if (requested) {
    const found = creds.find((cred) => cred.key === requested);
    if (found) return found;
  }
  // 默认优先主用；主用未配置时自动退回备用。
  return creds.find((cred) => cred.key === "primary") ?? creds[0];
}

async function channelNameForRoom(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`lume-room:${code}`));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  // 声网频道名限制 64 字节以内，固定 37 字节。
  return `lume_${hex.slice(0, 32)}`;
}

function roomStub(env: Env, code: string): DurableObjectStub {
  const id = env.ROOM.idFromName(`room:${code}`);
  return env.ROOM.get(id);
}

async function roomStatus(env: Env, code: string): Promise<Record<string, unknown>> {
  const stub = roomStub(env, code);
  const res = await stub.fetch("https://room.internal/internal/status");
  return (await res.json()) as Record<string, unknown>;
}

async function handleCreateRoom(request: Request, env: Env): Promise<Response> {
  const body = (await request.json().catch(() => ({}))) as { code?: unknown };
  let code = typeof body.code === "string" ? body.code.trim() : "";

  if (code === "") {
    // 随机六位字母数字，若碰撞则重试。
    let created = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      code = generateRoomCode(6);
      const res = await roomStub(env, code).fetch("https://room.internal/internal/create", {
        method: "POST",
        body: JSON.stringify({ code }),
        headers: { "content-type": "application/json" },
      });
      if (res.status !== 409) {
        created = true;
        break;
      }
    }
    if (!created) return error(500, "code_generation_failed", "生成房间码失败，请重试");
  } else {
    if (!isValidRoomCode(code)) {
      return error(
        400,
        "invalid_room_code",
        "房间码只能包含中文、英文和数字，且不能为空",
      );
    }
    const res = await roomStub(env, code).fetch("https://room.internal/internal/create", {
      method: "POST",
      body: JSON.stringify({ code }),
      headers: { "content-type": "application/json" },
    });
    if (res.status === 409) {
      return error(409, "room_exists", "该房间码正在使用中，请换一个或直接加入");
    }
    if (!res.ok) return error(500, "room_create_failed", "创建房间失败");
  }

  return json({ ok: true, code, createdAt: Date.now() }, 201);
}

async function handleJoinRoom(code: string, env: Env): Promise<Response> {
  if (!isValidRoomCode(code)) {
    return error(400, "invalid_room_code", "房间码格式不正确");
  }
  const status = await roomStatus(env, code);
  if (!status.exists) return error(404, "room_not_found", "房间不存在或已关闭");
  return json({
    ok: true,
    code: status.code,
    createdAt: status.createdAt,
    peers: status.peers,
    shares: status.shares ?? [],
  });
}

async function handleToken(request: Request, env: Env, code: string): Promise<Response> {
  if (!isValidRoomCode(code)) {
    return error(400, "invalid_room_code", "房间码格式不正确");
  }
  const status = await roomStatus(env, code);
  if (!status.exists) return error(404, "room_not_found", "房间不存在或已关闭");

  const body = (await request.json().catch(() => ({}))) as {
    userId?: unknown;
    credential?: unknown;
    role?: unknown;
  };
  const userId = typeof body.userId === "string" ? body.userId.trim() : "";
  if (userId.length === 0 || userId.length > 255) {
    return error(400, "invalid_user_id", "缺少有效的用户标识");
  }
  const role = body.role === "viewer" ? "viewer" : "app";
  const requested =
    body.credential === "backup" || body.credential === "primary"
      ? (body.credential as CredentialKey)
      : undefined;

  let credential: AppCredential;
  try {
    credential = pickCredential(env, requested);
  } catch (err) {
    return error(500, "agora_not_configured", err instanceof Error ? err.message : "声网未配置");
  }

  const ttlRaw = Number(env.AGORA_TOKEN_TTL_SECONDS ?? "3600");
  const ttlSeconds = Number.isInteger(ttlRaw) && ttlRaw > 0 && ttlRaw <= 86400 ? ttlRaw : 3600;
  const channelName = await channelNameForRoom(code);
  // 网页端现在也可以开麦说话（语音沟通），因此观看端 Token 需要音频发布权限；
  // 仍然不授予视频发布权限，网页端不能分享屏幕。
  const privileges: Record<number, number> =
    role === "viewer"
      ? { 1: ttlSeconds, 2: ttlSeconds }
      : { 1: ttlSeconds, 2: ttlSeconds, 3: ttlSeconds, 4: ttlSeconds };

  try {
    const ticket = await buildRtcToken({
      appId: credential.appId,
      appCertificate: credential.certificate,
      channelName,
      userAccount: userId,
      ttlSeconds,
      privileges,
    });
    return json({
      ok: true,
      appId: credential.appId,
      credential: credential.key,
      token: ticket.token,
      channelName,
      userAccount: userId,
      role,
      issuedAt: ticket.issuedAt,
      expiresAt: ticket.expiresAt,
    });
  } catch (err) {
    return error(500, "token_failed", err instanceof Error ? err.message : "Token 生成失败");
  }
}

async function handleWebSocket(request: Request, env: Env, code: string): Promise<Response> {
  if (!isValidRoomCode(code)) {
    return error(400, "invalid_room_code", "房间码格式不正确");
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return error(426, "expected_websocket", "需要 WebSocket 连接");
  }
  const url = new URL(request.url);
  const stub = roomStub(env, code);
  const target = new URL("https://room.internal/ws");
  target.search = url.search;
  return stub.fetch(new Request(target.toString(), request));
}

function apiPath(pathname: string): string {
  return pathname.replace(/\/+$/, "") || "/";
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const path = apiPath(url.pathname);

    // 静态 Web 观看端（watch.chimu-claw.xyz 或本地预览）。
    if (!path.startsWith("/api/") && path !== "/api" && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    try {
      if (method === "GET" && path === "/api/health") {
        return json({ ok: true, service: "lume-api", time: Date.now() });
      }

      if (method === "GET" && path === "/api/config") {
        const creds = configuredCredentials(env).map((c) => ({ credential: c.key, appId: c.appId }));
        return json({
          ok: true,
          product: "Lume",
          stunServers: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"],
          agoraCredentials: creds,
        });
      }

      if (method === "POST" && path === "/api/rooms") {
        return await handleCreateRoom(request, env);
      }

      const roomMatch = /^\/api\/rooms\/([^/]+)(?:\/(token|ws))?$/.exec(path);
      if (roomMatch) {
        let code: string;
        try {
          code = decodeURIComponent(roomMatch[1]);
        } catch {
          return error(400, "invalid_room_code", "房间码格式不正确");
        }
        const sub = roomMatch[2];
        if (!sub && method === "GET") return await handleJoinRoom(code, env);
        if (sub === "token" && method === "POST") return await handleToken(request, env, code);
        if (sub === "ws" && method === "GET") return await handleWebSocket(request, env, code);
      }

      if (path.startsWith("/api/")) return error(404, "not_found", "接口不存在");
      if (env.ASSETS) return env.ASSETS.fetch(request);
      return error(404, "not_found", "页面不存在");
    } catch (err) {
      console.error("lume-api error", err);
      return error(500, "internal_error", "服务器内部错误");
    }
  },
};
