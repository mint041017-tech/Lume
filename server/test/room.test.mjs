import assert from "node:assert/strict";
import { generateRoomCode, isValidRoomCode } from "../src/room_code.ts";

// 自定义房间码：中文、英文、数字任意组合，不限制长度（仅极端防护上限）。
assert.equal(isValidRoomCode("abcXYZ123"), true);
assert.equal(isValidRoomCode("开黑房间"), true);
assert.equal(isValidRoomCode("朋友123abc开黑"), true);
assert.equal(isValidRoomCode("a".repeat(200)), true);
assert.equal(isValidRoomCode(""), false);
assert.equal(isValidRoomCode("has space"), false);
assert.equal(isValidRoomCode("bad-code"), false);
assert.equal(isValidRoomCode("emoji😀"), false);
assert.equal(isValidRoomCode("a".repeat(201)), false);

// 留空随机六位字母数字。
for (let i = 0; i < 50; i++) {
  const code = generateRoomCode(6);
  assert.match(code, /^[A-Za-z0-9]{6}$/);
}
console.log("room.test.mjs passed");
