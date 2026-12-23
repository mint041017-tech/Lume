export interface Peer {
  userId: string;
  name: string;
  role: "app" | "viewer";
  joinedAt: number;
}

export interface ShareState {
  active: boolean;
  shareId?: string;
  sharerId: string | null;
  sharerName: string | null;
  mode: "p2p" | "agora";
  sourceName?: string;
  agoraUid?: number | null;
  paused?: boolean;
  updatedAt: number;
}

export interface RoomInfo {
  ok: true;
  code: string;
  createdAt: number;
  peers: Peer[];
  shares?: ShareState[];
}

export interface TokenTicket {
  ok: true;
  appId: string;
  credential: "primary" | "backup";
  token: string;
  channelName: string;
  userAccount: string;
  role: "app" | "viewer";
  issuedAt: number;
  expiresAt: number;
}

export interface ServerConfig {
  ok: true;
  product: string;
  stunServers: string[];
  agoraCredentials: Array<{ credential: string; appId: string }>;
}

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function parseResponse<T>(res: Response): Promise<T> {
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const err = data as { error?: string; message?: string } | null;
    throw new ApiError(res.status, err?.error ?? "http_error", err?.message ?? `请求失败（${res.status}）`);
  }
  return data as T;
}

export async function getRoom(code: string): Promise<RoomInfo> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(code)}`, { cache: "no-store" });
  return parseResponse<RoomInfo>(res);
}

export async function getToken(
  code: string,
  payload: { userId: string; role: "viewer" | "app"; credential?: "primary" | "backup" },
): Promise<TokenTicket> {
  const res = await fetch(`/api/rooms/${encodeURIComponent(code)}/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return parseResponse<TokenTicket>(res);
}

let configCache: ServerConfig | null = null;
export async function getConfig(): Promise<ServerConfig> {
  if (configCache) return configCache;
  const res = await fetch("/api/config", { cache: "no-store" });
  configCache = await parseResponse<ServerConfig>(res);
  return configCache;
}

/**
 * 信令 WebSocket 地址候选：同源优先；若站点前面有会丢弃 Upgrade 头的代理（如阿里云 ESA），
 * 回退到直连 Cloudflare 的等价域名。`watch.<apex>` → `cf-origin-watch.<apex>` / `cf-origin.<apex>`。
 */
export function roomWsUrls(code: string, userId: string, name: string, role: "viewer" | "app"): string[] {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const params = new URLSearchParams({ userId, name, role });
  const path = `/api/rooms/${encodeURIComponent(code)}/ws?${params.toString()}`;
  const hosts = [location.host];
  const add = (host: string) => {
    if (host && !hosts.includes(host)) hosts.push(host);
  };
  if (location.hostname.startsWith("watch.")) {
    const apex = location.hostname.slice("watch.".length);
    add(`cf-origin-watch.${apex}`);
    add(`cf-origin.${apex}`);
  }
  return hosts.map((host) => `${proto}//${host}${path}`);
}

export function roomWsUrl(code: string, userId: string, name: string, role: "viewer" | "app"): string {
  return roomWsUrls(code, userId, name, role)[0];
}

export function randomId(prefix: string): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}_${hex}`;
}

export function randomNickname(): string {
  const n = Math.floor(1000 + Math.random() * 9000);
  return `观众${n}`;
}
