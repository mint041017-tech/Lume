// 房间 Durable Object：保存房间元数据，负责房间内成员在线状态、
// 屏幕分享状态广播，以及 WebRTC 信令（offer/answer/ICE）的定向转发。
// 语音与屏幕分享兜底都走声网，不经过这里。

export interface PeerAttachment {
  userId: string;
  name: string;
  role: "app" | "viewer";
  joinedAt: number;
}

interface RoomMeta {
  code: string;
  createdAt: number;
  expiresAt?: number;
}

interface ShareState {
  active: boolean;
  shareId?: string;
  sharerId: string | null;
  sharerName: string | null;
  mode: "p2p" | "agora";
  sourceName?: string;
  /** 声网分享时发布端 Agora uid；P2P 分享为 null/缺省。观看端按它匹配远端视频轨。 */
  agoraUid?: number | null;
  paused?: boolean;
  updatedAt: number;
}

type ClientMessage =
  | { type: "ping" }
  | { type: "signal"; to: string; data: unknown }
  | {
      type: "share-start";
      shareId?: string;
      mode?: "p2p" | "agora";
      sourceName?: string;
      agoraUid?: number | null;
    }
  | { type: "share-stop"; shareId?: string }
  | { type: "share-pause"; shareId?: string; paused?: boolean }
  | { type: "rename"; name: string };

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function readAttachment(ws: WebSocket): PeerAttachment | null {
  const value = ws.deserializeAttachment() as PeerAttachment | null;
  if (!value || typeof value.userId !== "string") return null;
  return value;
}

export class RoomDO implements DurableObject {
  private readonly ctx: DurableObjectState;
  private readonly env: unknown;

  constructor(ctx: DurableObjectState, env: unknown) {
    this.ctx = ctx;
    this.env = env;
  }

  private async getMeta(): Promise<RoomMeta | null> {
    return (await this.ctx.storage.get<RoomMeta>("meta")) ?? null;
  }

  private async getShares(): Promise<ShareState[]> {
    const stored = await this.ctx.storage.get<ShareState[]>("shares");
    if (Array.isArray(stored)) return stored.filter((item) => item && item.active);
    return [];
  }

  private async setShares(shares: ShareState[]): Promise<void> {
    await this.ctx.storage.put("shares", shares);
  }

  private sharePayload(shares: ShareState[]) {
    return { shares };
  }

  private async broadcastShares(shares: ShareState[]): Promise<void> {
    this.broadcast({ type: "share-state", ...this.sharePayload(shares) });
  }

  private peers(): Array<PeerAttachment & { ws: WebSocket }> {
    const out: Array<PeerAttachment & { ws: WebSocket }> = [];
    for (const ws of this.ctx.getWebSockets()) {
      const attachment = readAttachment(ws);
      if (attachment) out.push({ ...attachment, ws });
    }
    return out;
  }

  private publicPeers() {
    return this.peers().map(({ userId, name, role, joinedAt }) => ({
      userId,
      name,
      role,
      joinedAt,
    }));
  }

  private send(ws: WebSocket, message: unknown): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // 连接已断开，等待 close 事件清理。
    }
  }

  private broadcast(message: unknown, exclude?: WebSocket): void {
    const raw = JSON.stringify(message);
    for (const peer of this.peers()) {
      if (peer.ws === exclude) continue;
      try {
        peer.ws.send(raw);
      } catch {
        // 忽略发送失败的连接。
      }
    }
  }

  private async roomStateMessage() {
    const shares = await this.getShares();
    return {
      type: "room-state",
      peers: this.publicPeers(),
      ...this.sharePayload(shares),
    };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === "/internal/create" && request.method === "POST") {
      const existing = await this.getMeta();
      // 只有仍有人在线时才占用房间码；已清空的旧房间（包括创建后从未使用、
      // 因无 alarm 残留的房间）允许重新创建，避免自定义房间码用一次就失效。
      if (existing && this.peers().length > 0) return json({ error: "room_exists" }, 409);
      const body = (await request.json().catch(() => ({}))) as { code?: string };
      const code = typeof body.code === "string" ? body.code : "";
      const meta: RoomMeta = { code, createdAt: Date.now() };
      await this.ctx.storage.put("meta", meta);
      await this.setShares([]);
      // 创建后一直没人进入的房间也需要过期，否则会永久占用自定义码。
      await this.ctx.storage.setAlarm(Date.now() + 10 * 60 * 1000);
      return json({ ok: true, meta });
    }

    if (path === "/internal/status" && request.method === "GET") {
      const meta = await this.getMeta();
      if (!meta) return json({ exists: false });
      const shares = await this.getShares();
      return json({
        exists: true,
        code: meta.code,
        createdAt: meta.createdAt,
        peers: this.publicPeers(),
        ...this.sharePayload(shares),
      });
    }

    if (path === "/ws") {
      const meta = await this.getMeta();
      if (!meta) return json({ error: "room_not_found" }, 404);
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return json({ error: "expected_websocket" }, 426);
      }
      const userId = (url.searchParams.get("userId") ?? "").trim();
      const name = (url.searchParams.get("name") ?? "").trim().slice(0, 64) || "访客";
      const role = url.searchParams.get("role") === "app" ? "app" : "viewer";
      if (!userId) return json({ error: "missing_user_id" }, 400);

      // 同一 userId 重连时关闭旧连接，避免幽灵成员。
      for (const peer of this.peers()) {
        if (peer.userId === userId) {
          try {
            peer.ws.close(4001, "replaced");
          } catch {
            // ignore
          }
        }
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const attachment: PeerAttachment = { userId, name, role, joinedAt: Date.now() };
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(attachment);

      await this.ctx.storage.deleteAlarm();

      this.send(server, {
        type: "welcome",
        self: attachment,
        room: { code: meta.code, createdAt: meta.createdAt },
      });
      this.send(server, await this.roomStateMessage());
      this.broadcast({ type: "peer-joined", peer: attachment }, server);
      return new Response(null, { status: 101, webSocket: client });
    }

    return json({ error: "not_found" }, 404);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const sender = readAttachment(ws);
    if (!sender) return;
    let message: ClientMessage;
    try {
      message = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw)) as ClientMessage;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;

    switch (message.type) {
      case "ping": {
        this.send(ws, { type: "pong", t: Date.now() });
        break;
      }
      case "signal": {
        if (typeof message.to !== "string" || message.to === sender.userId) return;
        const target = this.peers().find((peer) => peer.userId === message.to);
        if (!target) {
          this.send(ws, { type: "signal-error", to: message.to, reason: "peer_unavailable" });
          return;
        }
        this.send(target.ws, {
          type: "signal",
          from: sender.userId,
          fromName: sender.name,
          fromRole: sender.role,
          data: message.data,
        });
        break;
      }
      case "share-start": {
        if (sender.role !== "app") return;
        const shares = await this.getShares();
        if (shares.length >= 8) return;
        const now = Date.now();
        const shareId =
          typeof message.shareId === "string" && message.shareId.trim()
            ? message.shareId.trim().slice(0, 80)
            : `${sender.userId}-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
        const share: ShareState = {
          active: true,
          shareId,
          sharerId: sender.userId,
          sharerName: sender.name,
          mode: message.mode === "agora" ? "agora" : "p2p",
          sourceName: typeof message.sourceName === "string" ? message.sourceName.slice(0, 120) : undefined,
          agoraUid:
            message.mode === "agora" &&
            typeof message.agoraUid === "number" &&
            Number.isFinite(message.agoraUid) &&
            message.agoraUid > 0
              ? message.agoraUid
              : null,
          paused: false,
          updatedAt: now,
        };
        const next = [...shares.filter((item) => item.shareId !== shareId), share];
        await this.setShares(next);
        await this.broadcastShares(next);
        break;
      }
      case "share-stop": {
        const shares = await this.getShares();
        const targetId = typeof message.shareId === "string" ? message.shareId.trim() : "";
        const next = shares.filter(
          (item) =>
            item.sharerId !== sender.userId || (targetId ? item.shareId !== targetId : false),
        );
        if (next.length === shares.length) return;
        await this.setShares(next);
        await this.broadcastShares(next);
        break;
      }
      case "share-pause": {
        const shares = await this.getShares();
        const targetId = typeof message.shareId === "string" ? message.shareId.trim() : "";
        let changed = false;
        const next = shares.map((item) => {
          if (
            item.sharerId === sender.userId &&
            (targetId ? item.shareId === targetId : true)
          ) {
            changed = true;
            return { ...item, paused: Boolean(message.paused), updatedAt: Date.now() };
          }
          return item;
        });
        if (!changed) return;
        await this.setShares(next);
        await this.broadcastShares(next);
        break;
      }
      case "rename": {
        const nextName = typeof message.name === "string" ? message.name.trim().slice(0, 64) : "";
        if (!nextName) return;
        const next: PeerAttachment = { ...sender, name: nextName };
        ws.serializeAttachment(next);
        this.broadcast({ type: "peer-updated", peer: next });
        break;
      }
      default:
        break;
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    await this.handleDisconnect(ws, code, reason);
  }

  async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    console.error("room websocket error", error);
    await this.handleDisconnect(ws, 1011, "error");
  }

  private async handleDisconnect(ws: WebSocket, code: number, reason: string): Promise<void> {
    const peer = readAttachment(ws);
    try {
      ws.close(code === 1000 || code === 4001 ? code : 1000, reason);
    } catch {
      // 已关闭。
    }
    if (!peer) return;

    // 同一 userId 可能已有新连接，只有没有其它连接时才视为离开。
    const stillOnline = this.peers().some(
      (other) => other.ws !== ws && other.userId === peer.userId,
    );
    if (stillOnline) return;

    this.broadcast({ type: "peer-left", userId: peer.userId });

    const shares = await this.getShares();
    const remaining = shares.filter((item) => item.sharerId !== peer.userId);
    if (remaining.length !== shares.length) {
      await this.setShares(remaining);
      await this.broadcastShares(remaining);
    }

    // 房间空了以后保留 10 分钟，方便刷新/断线重连；之后自动销毁。
    if (this.peers().length === 0) {
      await this.ctx.storage.setAlarm(Date.now() + 10 * 60 * 1000);
    }
  }

  async alarm(): Promise<void> {
    if (this.peers().length > 0) return;
    const meta = await this.getMeta();
    if (!meta) return;
    await this.ctx.storage.deleteAll();
  }
}
