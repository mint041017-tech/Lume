// Agora AccessToken2（Token007）本地生成，纯 Web API 实现（crypto.subtle + CompressionStream）。
//
// 算法与 AgoraIO/Tools 官方 AccessToken2.js（npm agora-token 2.0.7）一致：
//   signing = HMAC-SHA256(key=uint32(issueTs), message=appCertificate)
//   signing = HMAC-SHA256(key=uint32(salt), message=signing)
//   signingInfo = string(appId) + uint32(issueTs) + uint32(expire) + uint32(salt) + uint16(serviceCount) + services
//   signature = HMAC-SHA256(signing, signingInfo)
//   token = "007" + base64(zlibDeflate(string(signature) + signingInfo))
//
// 所有整数均为小端序；安全边界：App Certificate 只在 Worker 环境变量中，绝不下发到客户端。

const VERSION = "007";
export const RTC_SERVICE_TYPE = 1;
export const RTC_PRIVILEGE_JOIN_CHANNEL = 1;
export const RTC_PRIVILEGE_PUBLISH_AUDIO = 2;
export const RTC_PRIVILEGE_PUBLISH_VIDEO = 3;
export const RTC_PRIVILEGE_PUBLISH_DATA = 4;

const textEncoder = new TextEncoder();

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

class ByteWriter {
  private readonly parts: Uint8Array[] = [];

  putUint16(value: number): this {
    this.parts.push(new Uint8Array([value & 0xff, (value >>> 8) & 0xff]));
    return this;
  }

  putUint32(value: number): this {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
    this.parts.push(bytes);
    return this;
  }

  putBytes(bytes: Uint8Array): this {
    if (bytes.length > 0xffff) throw new Error("Token 字段过长");
    this.putUint16(bytes.length);
    this.parts.push(bytes);
    return this;
  }

  putString(value: string): this {
    return this.putBytes(textEncoder.encode(value));
  }

  putTreeMapUInt32(map: Record<number, number>): this {
    const keys = Object.keys(map)
      .map(Number)
      .sort((a, b) => a - b);
    this.putUint16(keys.length);
    for (const key of keys) {
      this.putUint16(key);
      this.putUint32(map[key]);
    }
    return this;
  }

  pack(): Uint8Array {
    return concatBytes(this.parts);
  }
}

async function hmacSha256(key: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, message));
}

async function deflateZlib(data: Uint8Array): Promise<Uint8Array> {
  const stream = new CompressionStream("deflate");
  const writer = stream.writable.getWriter();
  void writer.write(data);
  void writer.close();
  const buffer = await new Response(stream.readable).arrayBuffer();
  return new Uint8Array(buffer);
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function isUuid(value: string): boolean {
  return /^[0-9a-fA-F]{32}$/.test(value);
}

export interface RtcTokenOptions {
  appId: string;
  appCertificate: string;
  channelName: string;
  userAccount: string;
  /** Token 与全部权限的有效期（秒）。 */
  ttlSeconds: number;
  /** 仅测试用：固定签发时间（Unix 秒）。 */
  issueTs?: number;
  /** 仅测试用：固定盐值。 */
  salt?: number;
  /** 仅测试用：自定义权限表（默认发布音频/视频/数据 + 加入频道）。 */
  privileges?: Record<number, number>;
}

export interface RtcTokenResult {
  token: string;
  issuedAt: number;
  expiresAt: number;
}

export function validateAgoraCredentials(appId: string, appCertificate: string): void {
  if (!isUuid(appId) || !isUuid(appCertificate)) {
    throw new Error("Agora App ID 或 App Certificate 格式无效（需为 32 位十六进制字符串）");
  }
}

function validateChannelAndAccount(channelName: string, userAccount: string): void {
  const channelBytes = textEncoder.encode(channelName).length;
  if (channelBytes === 0 || channelBytes > 64) {
    throw new Error("Agora 频道名长度需在 1..64 字节之间");
  }
  if (userAccount.length === 0 || userAccount.length > 255) {
    throw new Error("Agora 用户账号长度需在 1..255 字符之间");
  }
}

export async function buildRtcToken(options: RtcTokenOptions): Promise<RtcTokenResult> {
  const { appId, appCertificate, channelName, userAccount, ttlSeconds } = options;
  validateAgoraCredentials(appId, appCertificate);
  validateChannelAndAccount(channelName, userAccount);
  if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 24 * 60 * 60) {
    throw new Error("Agora Token 有效期必须在 1..86400 秒之间");
  }

  const issueTs = options.issueTs ?? Math.floor(Date.now() / 1000);
  let salt = options.salt;
  if (salt === undefined) {
    const random = new Uint32Array(1);
    crypto.getRandomValues(random);
    salt = (random[0] % 99_999_999) + 1;
  }
  if (!Number.isInteger(issueTs) || !Number.isInteger(salt) || salt <= 0) {
    throw new Error("Token 签发参数无效");
  }

  const privileges: Record<number, number> = options.privileges ?? {
    [RTC_PRIVILEGE_JOIN_CHANNEL]: ttlSeconds,
    [RTC_PRIVILEGE_PUBLISH_AUDIO]: ttlSeconds,
    [RTC_PRIVILEGE_PUBLISH_VIDEO]: ttlSeconds,
    [RTC_PRIVILEGE_PUBLISH_DATA]: ttlSeconds,
  };

  let signing = await hmacSha256(
    new ByteWriter().putUint32(issueTs).pack(),
    textEncoder.encode(appCertificate),
  );
  signing = await hmacSha256(new ByteWriter().putUint32(salt).pack(), signing);

  const service = new ByteWriter()
    .putUint16(RTC_SERVICE_TYPE)
    .putTreeMapUInt32(privileges)
    .putString(channelName)
    .putString(userAccount)
    .pack();

  const signingInfo = new ByteWriter()
    .putString(appId)
    .putUint32(issueTs)
    .putUint32(ttlSeconds)
    .putUint32(salt)
    .putUint16(1)
    .pack();

  const signingInfoAll = concatBytes([signingInfo, service]);
  const signature = await hmacSha256(signing, signingInfoAll);
  const content = concatBytes([new ByteWriter().putBytes(signature).pack(), signingInfoAll]);
  const compressed = await deflateZlib(content);
  const token = `${VERSION}${bytesToBase64(compressed)}`;

  return { token, issuedAt: issueTs, expiresAt: issueTs + ttlSeconds };
}
