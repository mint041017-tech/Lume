// Agora Token 生成单元测试：
// 1) 与官方 agora-token 的 AccessToken2 在相同参数（固定时间/盐值）下输出逐字节一致；
// 2) 生成的发布者 Token 可被官方库解析并通过签名校验。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { buildRtcToken } from "../src/agora_token.ts";

const require = createRequire(import.meta.url);
const { AccessToken2, ServiceRtc, kRtcServiceType } = require("agora-token/src/AccessToken2.js");

const APP_ID = "970CA35de60c44645bbae8a215061b33";
const APP_CERT = "5CFd2fd1755d40ecb72977518be15d3b";
const CHANNEL = "7d72365eb983485397e3e3f9d460bdda";
const UID = "2882341273";

// 相同参数下，与官方 AccessToken2 实现逐字节比较（固定盐值 1、签发时间 1111111）。
const official = new AccessToken2(APP_ID, APP_CERT, 1111111, 600);
official.salt = 1;
const officialService = new ServiceRtc(CHANNEL, UID);
officialService.add_privilege(ServiceRtc.kPrivilegeJoinChannel, 600);
official.add_service(officialService);
const officialToken = official.build();

const ours = await buildRtcToken({
  appId: APP_ID,
  appCertificate: APP_CERT,
  channelName: CHANNEL,
  userAccount: UID,
  ttlSeconds: 600,
  issueTs: 1111111,
  salt: 1,
  privileges: { 1: 600 },
});
assert.equal(ours.token, officialToken, "确定性 Token 应与官方实现一致");
assert.equal(ours.issuedAt, 1111111);
assert.equal(ours.expiresAt, 1111711);
assert.ok(ours.token.startsWith("007"));
console.log("PASS deterministic token matches official AccessToken2");

// 发布者 Token 默认包含加入/音频/视频/数据四类权限。
const publisher = await buildRtcToken({
  appId: APP_ID,
  appCertificate: APP_CERT,
  channelName: CHANNEL,
  userAccount: "u_test_account",
  ttlSeconds: 3600,
});
assert.ok(publisher.token.startsWith("007"));
assert.equal(publisher.expiresAt - publisher.issuedAt, 3600);

const parsed = new AccessToken2("", "", 0, 0);
assert.equal(parsed.from_string(publisher.token), true, "官方库应能解析 Token");
assert.equal(parsed.verifySignature(APP_CERT), true, "官方库应通过签名校验");
assert.equal(parsed.verifySignature("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), false);
assert.equal(parsed.appId.toString(), APP_ID);
assert.equal(parsed.expire, 3600);
const service = parsed.getServices(kRtcServiceType)[0];
assert.ok(service, "应包含 RTC Service");
assert.equal(service.__channel_name.toString(), CHANNEL);
assert.equal(service.__uid.toString(), "u_test_account");
assert.equal(service.__privileges[ServiceRtc.kPrivilegeJoinChannel], 3600);
assert.equal(service.__privileges[ServiceRtc.kPrivilegePublishAudioStream], 3600);
assert.equal(service.__privileges[ServiceRtc.kPrivilegePublishVideoStream], 3600);
assert.equal(service.__privileges[ServiceRtc.kPrivilegePublishDataStream], 3600);
console.log("PASS official library parses and verifies publisher token");

// 非法输入必须被拒绝。
await assert.rejects(
  buildRtcToken({
    appId: "not-a-uuid",
    appCertificate: APP_CERT,
    channelName: CHANNEL,
    userAccount: UID,
    ttlSeconds: 3600,
  }),
  /格式无效/,
);
await assert.rejects(
  buildRtcToken({
    appId: APP_ID,
    appCertificate: APP_CERT,
    channelName: "x".repeat(65),
    userAccount: UID,
    ttlSeconds: 3600,
  }),
  /频道名/,
);
await assert.rejects(
  buildRtcToken({
    appId: APP_ID,
    appCertificate: APP_CERT,
    channelName: CHANNEL,
    userAccount: "u",
    ttlSeconds: 0,
  }),
  /有效期/,
);
console.log("PASS invalid inputs rejected");
console.log("ALL AGORA TOKEN TESTS PASSED");
