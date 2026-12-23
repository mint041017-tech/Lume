// 房间码规则：中文、英文、数字任意组合，不限长度（仅保留极端防护上限）。
export const ROOM_CODE_RE = /^[\p{Script=Han}A-Za-z0-9]+$/u;
const RANDOM_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export const MAX_ROOM_CODE_LENGTH = 200;

export function isValidRoomCode(code: string): boolean {
  if (typeof code !== "string") return false;
  if (code.length === 0 || code.length > MAX_ROOM_CODE_LENGTH) return false;
  return ROOM_CODE_RE.test(code);
}

export function generateRoomCode(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += RANDOM_ALPHABET[bytes[i] % RANDOM_ALPHABET.length];
  }
  return out;
}
