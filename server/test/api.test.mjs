// Lume API 集成测试：针对本地 wrangler dev (http://127.0.0.1:8787) 的真实 Worker + D1。
// 运行：node test/api.test.mjs （先启动 wrangler dev 并执行迁移）

import assert from "node:assert/strict";

const BASE = process.env.LUME_API_BASE ?? "http://127.0.0.1:8787";
const runId = Date.now().toString(36);

async function api(method, path, { token, body, form } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  let payload;
  if (form !== undefined) {
    payload = form;
  } else if (body !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: payload,
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: response.status, data };
}

let passed = 0;
async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    console.error(`FAIL  ${name}`);
    console.error(error);
    process.exitCode = 1;
    throw error;
  }
}

const shortName = (prefix) => `${prefix}_${runId}`.slice(0, 20);
const aliceName = shortName("alice");
const bobName = shortName("bob");
const carolName = shortName("carol");

const alice = { username: aliceName, password: "alice-pass-123", displayName: "Alice" };
const bob = { username: bobName, password: "bob-pass-123", displayName: "Bob" };
const carol = { username: carolName, password: "carol-pass-123", displayName: "Carol" };

const state = {};

async function main() {
  await step("健康检查", async () => {
    const r = await api("GET", "/api/health");
    assert.equal(r.status, 200);
    assert.equal(r.data.ok, true);
  });

  await step("注册校验与三个账号注册", async () => {
    let r = await api("POST", "/api/auth/register", {
      body: { username: "ab", password: "12345678" },
    });
    assert.equal(r.status, 400);
    r = await api("POST", "/api/auth/register", {
      body: { username: "valid_name", password: "short" },
    });
    assert.equal(r.status, 400);
    r = await api("POST", "/api/auth/register", { body: alice });
    assert.equal(r.status, 201);
    assert.equal(r.data.user.username, aliceName);
    assert.equal(r.data.user.displayName, "Alice");
    assert.equal(typeof r.data.token, "string");
    state.aliceToken = r.data.token;
    state.aliceId = r.data.user.id;

    r = await api("POST", "/api/auth/register", { body: alice });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "username_taken");

    r = await api("POST", "/api/auth/register", { body: bob });
    assert.equal(r.status, 201);
    state.bobToken = r.data.token;
    state.bobId = r.data.user.id;

    r = await api("POST", "/api/auth/register", { body: carol });
    assert.equal(r.status, 201);
    state.carolToken = r.data.token;
    state.carolId = r.data.user.id;
  });

  await step("登录 / me / 错误密码 / 令牌失效", async () => {
    let r = await api("POST", "/api/auth/login", {
      body: { username: aliceName, password: "wrong-password" },
    });
    assert.equal(r.status, 401);
    assert.equal(r.data.error.code, "invalid_credentials");

    r = await api("POST", "/api/auth/login", {
      body: { username: aliceName.toUpperCase(), password: alice.password },
    });
    assert.equal(r.status, 200);
    state.tempToken = r.data.token;

    r = await api("GET", "/api/auth/me", { token: state.tempToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.id, state.aliceId);

    r = await api("GET", "/api/groups");
    assert.equal(r.status, 401);
    r = await api("GET", "/api/groups", { token: "invalid-token" });
    assert.equal(r.status, 401);

    r = await api("POST", "/api/auth/logout", { token: state.tempToken });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/auth/me", { token: state.tempToken });
    assert.equal(r.status, 401);
    r = await api("GET", "/api/auth/me", { token: state.aliceToken });
    assert.equal(r.status, 200);
  });

  await step("创建群组（默认私密）并自动创建默认频道", async () => {
    let r = await api("GET", "/api/groups", { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.groups, []);

    r = await api("POST", "/api/groups", {
      token: state.aliceToken,
      body: { name: "测试开黑群", description: "一起开黑" },
    });
    assert.equal(r.status, 201);
    assert.equal(r.data.group.visibility, "private");
    assert.equal(r.data.group.role, "owner");
    assert.equal(r.data.group.memberCount, 1);
    assert.equal(r.data.group.channelCount, 1);
    state.privateGroupId = r.data.group.id;

    r = await api("POST", "/api/groups", {
      token: state.aliceToken,
      body: { name: "" },
    });
    assert.equal(r.status, 400);
  });

  await step("群组详情与频道创建权限", async () => {
    let r = await api("GET", `/api/groups/${state.privateGroupId}`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.channels.length, 1);
    assert.equal(r.data.channels[0].name, "大厅");
    assert.equal(r.data.members.length, 1);
    assert.equal(r.data.members[0].role, "owner");

    r = await api("POST", `/api/groups/${state.privateGroupId}/channels`, {
      token: state.aliceToken,
      body: { name: "开黑" },
    });
    assert.equal(r.status, 201);
    r = await api("POST", `/api/groups/${state.privateGroupId}/channels`, {
      token: state.aliceToken,
      body: { name: "开黑" },
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "channel_name_taken");

    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.bobToken });
    assert.equal(r.status, 404);
    r = await api("POST", `/api/groups/${state.privateGroupId}/channels`, {
      token: state.bobToken,
      body: { name: "越权频道" },
    });
    assert.equal(r.status, 404);
    r = await api("POST", `/api/groups/${state.privateGroupId}/invites`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 404);
  });

  await step("一次性入群链接：成员生成、Bob 使用、重复使用被拒", async () => {
    let r = await api("POST", `/api/groups/${state.privateGroupId}/invites`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 201);
    const code1 = r.data.invite.code;
    assert.ok(code1.length >= 16);
    assert.equal(r.data.invite.url, `lume://invite/${code1}`);

    r = await api("POST", `/api/invites/${code1}/redeem`, { token: state.bobToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.alreadyMember, false);
    assert.equal(r.data.group.role, "member");
    assert.equal(r.data.group.memberCount, 2);

    r = await api("POST", `/api/invites/${code1}/redeem`, { token: state.carolToken });
    assert.equal(r.status, 410);
    assert.equal(r.data.error.code, "invite_used");

    r = await api("POST", `/api/invites/${code1}/redeem`, { token: state.bobToken });
    assert.equal(r.status, 410);

    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.bobToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.members.length, 2);
    assert.equal(r.data.events.length, 1);
    const event = JSON.parse(r.data.events[0].content);
    assert.equal(event.type, "invite_joined");
    assert.equal(event.actorId, state.bobId);
    assert.equal(r.data.channels.length, 2);
  });

  await step("普通成员不能建频道；成员可再生成链接并邀请 Carol", async () => {
    let r = await api("POST", `/api/groups/${state.privateGroupId}/channels`, {
      token: state.bobToken,
      body: { name: "Bob频道" },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "forbidden");

    r = await api("POST", `/api/groups/${state.privateGroupId}/invites`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 201);
    const code2 = r.data.invite.code;
    r = await api("POST", `/api/invites/${code2}/redeem`, { token: state.carolToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.group.memberCount, 3);
    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.carolToken });
    assert.equal(r.data.members.filter((m) => m.role === "member").length, 2);
    assert.equal(r.data.events.length, 2);
  });

  await step("角色权限：普通成员不能移除/调角色；移除后进入黑名单不可见不可再入", async () => {
    let r = await api("DELETE", `/api/groups/${state.privateGroupId}/members/${state.bobId}`, {
      token: state.carolToken,
    });
    assert.equal(r.status, 403);
    r = await api("POST", `/api/groups/${state.privateGroupId}/members/${state.carolId}/role`, {
      token: state.aliceToken,
      body: { role: "admin" },
    });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.carolToken });
    assert.equal(r.data.group.role, "admin");

    // 管理员可以移除普通成员 Bob
    r = await api("DELETE", `/api/groups/${state.privateGroupId}/members/${state.bobId}`, {
      token: state.carolToken,
    });
    assert.equal(r.status, 200);

    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.bobToken });
    assert.equal(r.status, 404);
    r = await api("GET", "/api/groups", { token: state.bobToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.groups.some((g) => g.id === state.privateGroupId), false);

    // 黑名单用户无法通过新的一次性链接重新加入，且链接不被消耗
    r = await api("POST", `/api/groups/${state.privateGroupId}/invites`, {
      token: state.aliceToken,
    });
    const code3 = r.data.invite.code;
    r = await api("POST", `/api/invites/${code3}/redeem`, { token: state.bobToken });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "banned_from_group");
    r = await api("POST", `/api/invites/${code3}/redeem`, { token: state.carolToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.alreadyMember, true);

    // 管理员不能移除群主
    r = await api("DELETE", `/api/groups/${state.privateGroupId}/members/${state.aliceId}`, {
      token: state.carolToken,
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "cannot_remove_owner");
  });

  await step("群组所有权转让与群主退出限制", async () => {
    let r = await api("POST", `/api/groups/${state.privateGroupId}/transfer`, {
      token: state.aliceToken,
      body: { userId: state.carolId },
    });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.aliceToken });
    assert.equal(r.data.group.role, "admin");
    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.carolToken });
    assert.equal(r.data.group.role, "owner");

    r = await api("POST", `/api/groups/${state.privateGroupId}/leave`, {
      token: state.carolToken,
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "owner_must_transfer");

    r = await api("POST", `/api/groups/${state.privateGroupId}/leave`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/groups/${state.privateGroupId}`, { token: state.aliceToken });
    assert.equal(r.status, 404);
  });

  await step("公开群组：搜索字段、直接加入、私密群不可被搜索", async () => {
    let r = await api("POST", "/api/groups", {
      token: state.carolToken,
      body: { name: "周末开黑小队", description: "周五晚开黑", visibility: "public" },
    });
    assert.equal(r.status, 201);
    const publicGroupId = r.data.group.id;
    state.publicGroupId = publicGroupId;
    assert.equal(r.data.group.visibility, "public");

    r = await api("GET", `/api/groups/search?q=${encodeURIComponent("周末开黑")}`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200);
    const hit = r.data.groups.find((g) => g.id === publicGroupId);
    assert.ok(hit);
    assert.equal(hit.name, "周末开黑小队");
    assert.equal(hit.description, "周五晚开黑");
    assert.equal(hit.memberCount, 1);
    assert.equal(hit.joined, false);
    assert.deepEqual(Object.keys(hit).sort(), [
      "description",
      "iconUpdatedAt",
      "id",
      "joined",
      "memberCount",
      "name",
    ]);

    // 私密群不出现
    r = await api("GET", `/api/groups/search?q=${encodeURIComponent("测试开黑群")}`, {
      token: state.aliceToken,
    });
    assert.equal(r.data.groups.some((g) => g.id === state.privateGroupId), false);

    // 公开群可直接加入（无需链接）
    r = await api("POST", `/api/groups/${publicGroupId}/join`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.alreadyMember, false);
    r = await api("POST", `/api/groups/${publicGroupId}/join`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.alreadyMember, true);
    r = await api("GET", `/api/groups/${publicGroupId}`, { token: state.aliceToken });
    assert.equal(r.data.members.length, 2);
    // 私密群不能直接 join
    r = await api("POST", `/api/groups/${state.privateGroupId}/join`, {
      token: state.carolToken,
    });
    assert.equal(r.status, 404);
  });

  await step("管理员角色边界：管理员之间不可互删，群主可调整角色", async () => {
    // publicGroup 现在有 carol(owner) 和 alice(member)
    let r = await api("POST", `/api/groups/${state.publicGroupId}/members/${state.aliceId}/role`, {
      token: state.carolToken,
      body: { role: "admin" },
    });
    assert.equal(r.status, 200);

    // alice 作为管理员可以创建频道
    r = await api("POST", `/api/groups/${state.publicGroupId}/channels`, {
      token: state.aliceToken,
      body: { name: "管理频道" },
    });
    assert.equal(r.status, 201);

    // 加入 bob（Bob 目前不在公开群），并设为管理员
    r = await api("POST", `/api/groups/${state.publicGroupId}/join`, { token: state.bobToken });
    assert.equal(r.status, 200);
    r = await api("POST", `/api/groups/${state.publicGroupId}/members/${state.bobId}/role`, {
      token: state.carolToken,
      body: { role: "admin" },
    });
    assert.equal(r.status, 200);

    // bob 管理员不能移除 alice 管理员
    r = await api("DELETE", `/api/groups/${state.publicGroupId}/members/${state.aliceId}`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 403);

    // 群主把 bob 降为普通成员后，bob 不能移除成员/建频道
    r = await api("POST", `/api/groups/${state.publicGroupId}/members/${state.bobId}/role`, {
      token: state.carolToken,
      body: { role: "member" },
    });
    assert.equal(r.status, 200);
    r = await api("DELETE", `/api/groups/${state.publicGroupId}/members/${state.aliceId}`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 403);
    r = await api("POST", `/api/groups/${state.publicGroupId}/channels`, {
      token: state.bobToken,
      body: { name: "越权频道2" },
    });
    assert.equal(r.status, 403);
  });

  await step("每用户入群上限 100：超出返回最不活跃群组列表", async () => {
    const limitUser = {
      username: shortName("limit"),
      password: "limit-pass-123",
      displayName: "Limit",
    };
    let r = await api("POST", "/api/auth/register", { body: limitUser });
    assert.equal(r.status, 201);
    const token = r.data.token;
    for (let i = 0; i < 100; i += 1) {
      r = await api("POST", "/api/groups", {
        token,
        body: { name: `限额群组 ${i}` },
      });
      assert.equal(r.status, 201, `create group ${i} failed: ${JSON.stringify(r.data)}`);
    }
    r = await api("POST", "/api/groups", { token, body: { name: "第 101 个群组" } });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "group_limit_reached");
    assert.equal(r.data.error.leastActiveGroups.length, 5);
    for (const g of r.data.error.leastActiveGroups) {
      assert.equal(typeof g.id, "string");
      assert.equal(typeof g.name, "string");
      assert.equal(typeof g.lastActiveAt, "number");
    }
  });

  await step("语音会话租约：设备绑定、换设备替换、权限撤销与登出失效", async () => {
    const owner = {
      username: shortName("voiceown"),
      password: "{{SECRET_vq7x2mra}}",
      displayName: "Voice Owner",
    };
    const helper = {
      username: shortName("voiceh"),
      password: "{{SECRET_h4k9szwp}}",
      displayName: "Voice Helper",
    };
    let r = await api("POST", "/api/auth/register", { body: owner });
    assert.equal(r.status, 201);
    const tokenA = r.data.token;
    state.voiceOwnerId = r.data.user.id;
    r = await api("POST", "/api/auth/register", { body: helper });
    assert.equal(r.status, 201);
    const helperToken = r.data.token;
    const helperId = r.data.user.id;

    r = await api("POST", "/api/groups", {
      token: tokenA,
      body: { name: "语音租约测试群" },
    });
    assert.equal(r.status, 201);
    const groupId = r.data.group.id;
    r = await api("GET", `/api/groups/${groupId}`, { token: tokenA });
    assert.equal(r.status, 200);
    const channel1 = r.data.channels[0].id;
    r = await api("POST", `/api/groups/${groupId}/channels`, {
      token: tokenA,
      body: { name: "语音二号" },
    });
    assert.equal(r.status, 201);
    const channel2 = r.data.channel.id;

    // 第二台设备会话
    r = await api("POST", "/api/auth/login", {
      body: { username: owner.username, password: owner.password },
    });
    assert.equal(r.status, 200);
    const tokenB = r.data.token;

    // 设备 A 加入频道 1，拿到租约
    r = await api("POST", `/api/channels/${channel1}/token`, { token: tokenA });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const leaseA = r.data.rtc.leaseId;
    assert.equal(typeof leaseA, "string");
    assert.equal(r.data.rtc.replaced, false);
    assert.equal(r.data.rtc.leftChannelId, null);
    assert.equal(r.data.rtc.channelName, channel1);
    assert.equal(r.data.rtc.userAccount, state.voiceOwnerId);

    r = await api("GET", `/api/channels/${channel1}/voice/state?leaseId=${leaseA}`, { token: tokenA });
    assert.equal(r.status, 200);
    assert.equal(r.data.active, true);
    assert.equal(r.data.leaseId, leaseA);

    // 同一设备续签/重连：租约不变
    r = await api("POST", `/api/channels/${channel1}/token`, { token: tokenA });
    assert.equal(r.status, 200);
    assert.equal(r.data.rtc.leaseId, leaseA);
    assert.equal(r.data.rtc.replaced, false);

    // 缺少 leaseId 校验
    r = await api("GET", `/api/channels/${channel1}/voice/state`, { token: tokenA });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "validation_error");

    // 设备 B 加入同频道：替换设备 A
    r = await api("POST", `/api/channels/${channel1}/token`, { token: tokenB });
    assert.equal(r.status, 200);
    const leaseB = r.data.rtc.leaseId;
    assert.notEqual(leaseB, leaseA);
    assert.equal(r.data.rtc.replaced, true);
    assert.equal(r.data.rtc.leftChannelId, null);

    r = await api("GET", `/api/channels/${channel1}/voice/state?leaseId=${leaseA}`, { token: tokenA });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { active: false, reason: "replaced" });
    r = await api("GET", `/api/channels/${channel1}/voice/state?leaseId=${leaseB}`, { token: tokenB });
    assert.equal(r.status, 200);
    assert.equal(r.data.active, true);

    // 同账号切换频道：旧频道自动离开
    r = await api("POST", `/api/channels/${channel2}/token`, { token: tokenB });
    assert.equal(r.status, 200);
    const lease2 = r.data.rtc.leaseId;
    assert.equal(r.data.rtc.leftChannelId, channel1);
    r = await api("GET", `/api/channels/${channel1}/voice/state?leaseId=${leaseB}`, { token: tokenB });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { active: false, reason: "left" });

    // 主动离开：租约删除
    r = await api("POST", `/api/channels/${channel2}/voice/leave`, {
      token: tokenB,
      body: { leaseId: lease2 },
    });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/channels/${channel2}/voice/state?leaseId=${lease2}`, { token: tokenB });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { active: false, reason: "left" });

    // 重新加入并建立成员关系
    r = await api("POST", `/api/channels/${channel2}/token`, { token: tokenB });
    assert.equal(r.status, 200);
    const lease3 = r.data.rtc.leaseId;
    r = await api("POST", `/api/groups/${groupId}/invites`, { token: tokenA });
    assert.equal(r.status, 201);
    const inviteCode = r.data.invite.code;
    r = await api("POST", `/api/invites/${inviteCode}/redeem`, { token: helperToken });
    assert.equal(r.status, 200);
    r = await api("POST", `/api/groups/${groupId}/transfer`, {
      token: tokenA,
      body: { userId: helperId },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("POST", `/api/groups/${groupId}/leave`, { token: tokenA });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/channels/${channel2}/voice/state?leaseId=${lease3}`, { token: tokenB });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "voice_revoked");

    // 登出清除该会话绑定的语音租约
    r = await api("POST", `/api/channels/${channel2}/token`, { token: helperToken });
    assert.equal(r.status, 200);
    const leaseHelper = r.data.rtc.leaseId;
    r = await api("POST", "/api/auth/login", {
      body: { username: helper.username, password: helper.password },
    });
    assert.equal(r.status, 200);
    const helperToken2 = r.data.token;
    r = await api("POST", "/api/auth/logout", { token: helperToken });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/channels/${channel2}/voice/state?leaseId=${leaseHelper}`, { token: helperToken2 });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { active: false, reason: "left" });
  });

  await step("文字聊天：发送、引用、校验与非成员隔离", async () => {
    const chatOwner = {
      username: shortName("chatown"),
      password: "ChatOwner_2026!",
      displayName: "聊天群主",
    };
    const chatMember = {
      username: shortName("chatmem"),
      password: "ChatMember_2026!",
      displayName: "聊天成员",
    };
    const chatOutsider = {
      username: shortName("chatout"),
      password: "ChatOutsider_2026!",
      displayName: "局外人",
    };
    let r = await api("POST", "/api/auth/register", { body: chatOwner });
    assert.equal(r.status, 201);
    state.chatOwnerToken = r.data.token;
    state.chatOwnerId = r.data.user.id;
    r = await api("POST", "/api/auth/register", { body: chatMember });
    assert.equal(r.status, 201);
    state.chatMemberToken = r.data.token;
    state.chatMemberId = r.data.user.id;
    r = await api("POST", "/api/auth/register", { body: chatOutsider });
    assert.equal(r.status, 201);
    state.chatOutsiderToken = r.data.token;

    r = await api("GET", "/api/config");
    assert.equal(r.status, 200);
    assert.equal(r.data.messageMaxChars, 4000);
    assert.ok(r.data.messageMaxBytes >= 1024);
    assert.deepEqual(r.data.retentionOptions, [30, 90]);

    r = await api("POST", "/api/groups", {
      token: state.chatOwnerToken,
      body: { name: "聊天测试群", retentionDays: 30 },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.group.retentionDays, 30);
    state.chatGroupId = r.data.group.id;

    r = await api("POST", `/api/groups/${state.chatGroupId}/invites`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 201);
    r = await api("POST", `/api/invites/${r.data.invite.code}/redeem`, {
      token: state.chatMemberToken,
    });
    assert.equal(r.status, 200);

    r = await api("GET", `/api/groups/${state.chatGroupId}`, { token: state.chatOwnerToken });
    assert.equal(r.status, 200);
    state.chatChannelId = r.data.channels[0].id;
    const channelPath = `/api/channels/${state.chatChannelId}/messages`;

    r = await api("GET", channelPath);
    assert.equal(r.status, 401);
    r = await api("GET", channelPath, { token: state.chatOutsiderToken });
    assert.equal(r.status, 404);
    assert.equal(r.data.error.code, "channel_not_found");
    r = await api("POST", channelPath, {
      token: state.chatOutsiderToken,
      body: { content: "我不在群里" },
    });
    assert.equal(r.status, 404);

    r = await api("POST", channelPath, { token: state.chatOwnerToken, body: { content: "" } });
    assert.equal(r.status, 400);
    r = await api("POST", channelPath, {
      token: state.chatOwnerToken,
      body: { content: "x".repeat(4001) },
    });
    assert.equal(r.status, 400);

    r = await api("POST", channelPath, {
      token: state.chatOwnerToken,
      body: { content: "第一条消息" },
    });
    assert.equal(r.status, 201);
    const first = r.data.message;
    state.chatFirstMessageId = first.id;
    assert.equal(first.kind, "user");
    assert.equal(first.content, "第一条消息");
    assert.equal(first.author.id, state.chatOwnerId);
    assert.equal(first.author.displayName, "聊天群主");
    assert.equal(first.channelId, state.chatChannelId);
    assert.equal(first.groupId, state.chatGroupId);
    assert.equal(first.replyTo, null);
    assert.deepEqual(first.attachments, []);
    assert.equal(typeof first.createdAt, "number");

    r = await api("POST", channelPath, {
      token: state.chatMemberToken,
      body: { content: "收到，引用第一条", replyToId: first.id },
    });
    assert.equal(r.status, 201);
    const reply = r.data.message;
    state.chatReplyId = reply.id;
    assert.equal(reply.replyTo.id, first.id);
    assert.equal(reply.replyTo.expired, false);
    assert.equal(reply.replyTo.authorName, "聊天群主");
    assert.equal(reply.replyTo.preview, "第一条消息");
    assert.equal(reply.replyTo.createdAt, first.createdAt);

    r = await api("POST", channelPath, {
      token: state.chatMemberToken,
      body: { content: "引用不存在的消息", replyToId: "00000000-0000-0000-0000-000000000000" },
    });
    assert.equal(r.status, 404);
    assert.equal(r.data.error.code, "reply_not_found");
  });

  await step("聊天分页游标、搜索与发送者/时间筛选", async () => {
    const channelPath = `/api/channels/${state.chatChannelId}/messages`;
    const sent = [];
    for (let index = 3; index <= 7; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const token = index % 2 === 1 ? state.chatOwnerToken : state.chatMemberToken;
      const r = await api("POST", channelPath, {
        token,
        body: { content: `分页消息 ${index}` },
      });
      assert.equal(r.status, 201);
      sent.push(r.data.message);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    let r = await api("POST", channelPath, {
      token: state.chatOwnerToken,
      body: { content: "折扣 100% 到了" },
    });
    assert.equal(r.status, 201);
    const percentMessage = r.data.message;

    r = await api("GET", `${channelPath}?limit=2`, { token: state.chatOwnerToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.messages.length, 2);
    assert.deepEqual(
      r.data.messages.map((message) => message.content),
      ["分页消息 7", "折扣 100% 到了"],
    );
    assert.equal(r.data.hasMore, true);
    assert.equal(r.data.nextCursor, r.data.messages[0].id);
    const latestPage = r.data.messages;

    r = await api("GET", `${channelPath}?limit=2&before=${latestPage[0].id}`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.messages.length, 2);
    assert.equal(r.data.messages[0].content, "分页消息 5");
    assert.equal(r.data.messages[1].content, "分页消息 6");
    assert.equal(r.data.hasMore, true);
    assert.equal(r.data.nextCursor, r.data.messages[0].id);

    r = await api("GET", `${channelPath}?limit=2&after=${state.chatFirstMessageId}`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.data.messages.map((message) => message.content),
      ["收到，引用第一条", "分页消息 3"],
    );
    assert.equal(r.data.nextCursor, null);
    assert.equal(r.data.hasMore, true);

    r = await api("GET", `${channelPath}?limit=2&after=${sent[4].id}`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.data.messages.map((message) => message.content),
      ["折扣 100% 到了"],
    );
    assert.equal(r.data.hasMore, false);

    r = await api("GET", `${channelPath}?before=${state.chatFirstMessageId}&after=${state.chatFirstMessageId}`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 400);
    r = await api("GET", `${channelPath}?before=missing`, { token: state.chatOwnerToken });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "invalid_cursor");

    r = await api("GET", `${channelPath}?q=${encodeURIComponent("分页消息")}&limit=50`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.data.messages.map((message) => message.content),
      ["分页消息 3", "分页消息 4", "分页消息 5", "分页消息 6", "分页消息 7"],
    );

    r = await api(
      "GET",
      `${channelPath}?q=${encodeURIComponent("分页消息")}&authorId=${state.chatOwnerId}&limit=50`,
      { token: state.chatOwnerToken },
    );
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.data.messages.map((message) => message.content),
      ["分页消息 3", "分页消息 5", "分页消息 7"],
    );

    r = await api("GET", `${channelPath}?q=${encodeURIComponent("%")}&limit=50`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.data.messages.map((message) => message.id),
      [percentMessage.id],
    );

    r = await api(
      "GET",
      `${channelPath}?from=${sent[1].createdAt}&to=${sent[3].createdAt}&limit=50`,
      { token: state.chatOwnerToken },
    );
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.data.messages.map((message) => message.content),
      ["分页消息 4", "分页消息 5", "分页消息 6"],
    );
  });

  await step("附件：multipart 上传、引用预览、组成员下载与越权拒绝", async () => {
    const channelPath = `/api/channels/${state.chatChannelId}/messages`;
    const blob = new Blob(["hello lume 附件"], { type: "text/plain" });
    const form = new FormData();
    form.append("content", "看看这个文件");
    form.append("replyToId", state.chatFirstMessageId);
    form.append("files", blob, "测试 文件.txt");
    let r = await api("POST", channelPath, {
      token: state.chatMemberToken,
      form,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const fileMessage = r.data.message;
    state.chatFileMessageId = fileMessage.id;
    assert.equal(fileMessage.content, "看看这个文件");
    assert.equal(fileMessage.attachments.length, 1);
    const attachment = fileMessage.attachments[0];
    state.chatAttachmentId = attachment.id;
    assert.equal(attachment.fileName, "测试 文件.txt");
    assert.equal(attachment.contentType, "text/plain");
    assert.equal(attachment.sizeBytes, blob.size);
    assert.equal(fileMessage.replyTo.id, state.chatFirstMessageId);
    assert.equal(fileMessage.replyTo.preview, "第一条消息");

    const download = await fetch(`${BASE}/api/attachments/${attachment.id}`, {
      headers: { authorization: `Bearer ${state.chatMemberToken}` },
    });
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "hello lume 附件");
    assert.match(download.headers.get("content-type") ?? "", /text\/plain/);
    assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.match(download.headers.get("content-disposition") ?? "", /filename\*=UTF-8''/);
    assert.equal(download.headers.get("cache-control"), "private, no-store");

    const denied = await fetch(`${BASE}/api/attachments/${attachment.id}`, {
      headers: { authorization: `Bearer ${state.chatOutsiderToken}` },
    });
    assert.equal(denied.status, 404);
    const anonymous = await fetch(`${BASE}/api/attachments/${attachment.id}`);
    assert.equal(anonymous.status, 401);

    const onlyFileForm = new FormData();
    onlyFileForm.append(
      "files",
      new Blob([new Uint8Array([1, 2, 3, 4])], { type: "application/octet-stream" }),
      "binary.bin",
    );
    r = await api("POST", channelPath, {
      token: state.chatOwnerToken,
      form: onlyFileForm,
    });
    assert.equal(r.status, 201);
    const onlyFileMessage = r.data.message;
    assert.equal(onlyFileMessage.content, "");
    assert.equal(onlyFileMessage.attachments.length, 1);
    assert.equal(onlyFileMessage.attachments[0].fileName, "binary.bin");

    r = await api("POST", channelPath, {
      token: state.chatOwnerToken,
      body: { content: "引用纯附件消息", replyToId: onlyFileMessage.id },
    });
    assert.equal(r.status, 201);
    assert.equal(r.data.message.replyTo.preview, "[附件]");

    const emptyForm = new FormData();
    emptyForm.append(
      "files",
      new Blob([new Uint8Array([])], { type: "text/plain" }),
      "empty.txt",
    );
    r = await api("POST", channelPath, { token: state.chatOwnerToken, form: emptyForm });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "validation_error");

    const emptyWithText = new FormData();
    emptyWithText.append("content", "有文字但附件为空");
    emptyWithText.append(
      "files",
      new Blob([new Uint8Array([])], { type: "text/plain" }),
      "empty2.txt",
    );
    r = await api("POST", channelPath, { token: state.chatOwnerToken, form: emptyWithText });
    assert.equal(r.status, 400);
  });

  await step("消息保留期限：权限、取值校验与立即清理已过期消息", async () => {
    const path = `/api/groups/${state.chatGroupId}/retention`;
    let r = await api("POST", path, {
      token: state.chatMemberToken,
      body: { retentionDays: 90 },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "forbidden");

    r = await api("POST", path, {
      token: state.chatOwnerToken,
      body: { retentionDays: 7 },
    });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "validation_error");

    r = await api("POST", path, { token: state.chatOwnerToken, body: {} });
    assert.equal(r.status, 400);

    r = await api("POST", path, {
      token: state.chatOwnerToken,
      body: { retentionDays: 90 },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.group.retentionDays, 90);

    r = await api("GET", `/api/groups/${state.chatGroupId}`, { token: state.chatOwnerToken });
    assert.equal(r.data.group.retentionDays, 90);

    r = await api("POST", path, {
      token: state.chatOwnerToken,
      body: { retentionDays: null },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.group.retentionDays, null);
  });

  await step("资料与隐私设置", async () => {
    let r = await api("PATCH", "/api/auth/me", {
      token: state.aliceToken,
      body: { bio: " 喜欢开黑 " },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.user.bio, "喜欢开黑");
    assert.equal(r.data.user.displayName, "Alice");

    r = await api("PATCH", "/api/auth/me", {
      token: state.aliceToken,
      body: { displayName: "" },
    });
    assert.equal(r.status, 400);

    r = await api("PATCH", "/api/auth/me/settings", {
      token: state.aliceToken,
      body: { allowStrangerDm: false, friendRequestPolicy: "7d" },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.settings, { allowStrangerDm: false, friendRequestPolicy: "7d" });

    r = await api("PATCH", "/api/auth/me/settings", {
      token: state.aliceToken,
      body: { friendRequestPolicy: "30d" },
    });
    assert.equal(r.status, 400);

    r = await api("GET", "/api/auth/me", { token: state.aliceToken });
    assert.equal(r.data.user.bio, "喜欢开黑");
    assert.deepEqual(r.data.settings, { allowStrangerDm: false, friendRequestPolicy: "7d" });
  });

  await step("好友申请：拒绝、限制、解除与接受", async () => {
    let r = await api("GET", `/api/users/search?q=${encodeURIComponent(bobName)}`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200);
    const found = r.data.users.find((user) => user.id === state.bobId);
    assert.ok(found);
    assert.equal(found.relation, "none");

    r = await api("GET", `/api/users/${state.bobId}`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.profile.relation, "none");
    assert.ok(Array.isArray(r.data.profile.publicGroups));
    assert.equal(r.data.profile.bio, "");

    r = await api("GET", `/api/users/${state.aliceId}`, { token: state.carolToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.profile.bio, "喜欢开黑");
    assert.ok(r.data.profile.publicGroups.length >= 1);
    for (const group of r.data.profile.publicGroups) {
      assert.equal(group.isPublic, undefined);
    }

    r = await api("POST", "/api/friends/requests", {
      token: state.aliceToken,
      body: { userId: state.aliceId },
    });
    assert.equal(r.status, 400);

    r = await api("POST", "/api/friends/requests", {
      token: state.aliceToken,
      body: { userId: state.bobId },
    });
    assert.equal(r.status, 201);
    assert.equal(r.data.request.status, "pending");
    const firstRequestId = r.data.request.id;

    r = await api("POST", "/api/friends/requests", {
      token: state.aliceToken,
      body: { userId: state.bobId },
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "request_pending");

    r = await api("GET", "/api/friends", { token: state.bobToken });
    assert.equal(r.status, 200);
    const incoming = r.data.incoming.find((item) => item.profile.id === state.aliceId);
    assert.ok(incoming);
    assert.equal(incoming.profile.bio, "喜欢开黑");
    assert.ok(incoming.profile.publicGroups.some((group) => group.id === state.publicGroupId));
    assert.equal(r.data.rejectedForMe.length, 0);

    r = await api("POST", `/api/friends/requests/${firstRequestId}/reject`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 200);

    r = await api("GET", "/api/friends", { token: state.aliceToken });
    const rejectedOutgoing = r.data.outgoing.find((item) => item.profile.id === state.bobId);
    assert.equal(rejectedOutgoing.status, "rejected");
    assert.equal(rejectedOutgoing.reason, undefined);

    r = await api("GET", `/api/users/${state.bobId}`, { token: state.aliceToken });
    assert.equal(r.data.profile.relation, "rejected");

    r = await api("POST", "/api/friends/requests", {
      token: state.aliceToken,
      body: { userId: state.bobId },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "friend_request_blocked");
    assert.equal(r.data.error.message, "对方暂时无法接收好友申请");

    r = await api("GET", "/api/friends", { token: state.bobToken });
    const rejectedForMe = r.data.rejectedForMe.find((item) => item.profile.id === state.aliceId);
    assert.ok(rejectedForMe);

    r = await api("DELETE", `/api/friends/rejections/${state.aliceId}`, {
      token: state.carolToken,
    });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/friends", { token: state.bobToken });
    assert.ok(r.data.rejectedForMe.some((item) => item.profile.id === state.aliceId));

    r = await api("DELETE", `/api/friends/rejections/${state.aliceId}`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/friends", { token: state.bobToken });
    assert.equal(r.data.rejectedForMe.some((item) => item.profile.id === state.aliceId), false);

    r = await api("POST", "/api/friends/requests", {
      token: state.aliceToken,
      body: { userId: state.bobId },
    });
    assert.equal(r.status, 201);
    const secondRequestId = r.data.request.id;

    r = await api("POST", `/api/friends/requests/${secondRequestId}/accept`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 404);
    assert.equal(r.data.error.code, "request_not_found");

    r = await api("POST", `/api/friends/requests/${secondRequestId}/accept`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 200);

    r = await api("GET", "/api/friends", { token: state.aliceToken });
    const aliceFriend = r.data.friends.find((item) => item.user.id === state.bobId);
    assert.ok(aliceFriend);
    assert.equal(aliceFriend.remark, null);
    assert.equal(typeof aliceFriend.inVoice, "boolean");
    r = await api("GET", "/api/friends", { token: state.bobToken });
    assert.ok(r.data.friends.some((item) => item.user.id === state.aliceId));
    r = await api("GET", `/api/users/${state.bobId}`, { token: state.aliceToken });
    assert.equal(r.data.profile.relation, "friend");
  });

  await step("在线状态、隐身与语音可见性", async () => {
    let r = await api("GET", "/api/auth/presence", { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.presence, { status: "online", voiceVisible: true });

    r = await api("PUT", "/api/auth/presence", {
      token: state.bobToken,
      body: { status: "dnd", voiceVisible: false },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.presence, { status: "dnd", voiceVisible: false });

    r = await api("PUT", "/api/auth/presence", {
      token: state.aliceToken,
      body: { status: "busy" },
    });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "validation_error");

    r = await api("GET", "/api/friends", { token: state.aliceToken });
    let bobEntry = r.data.friends.find((item) => item.user.id === state.bobId);
    assert.equal(bobEntry.status, "dnd");
    assert.equal(bobEntry.user.status, "dnd");
    assert.equal(bobEntry.inVoice, false);

    r = await api("PUT", "/api/auth/presence", {
      token: state.bobToken,
      body: { status: "invisible" },
    });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/friends", { token: state.aliceToken });
    bobEntry = r.data.friends.find((item) => item.user.id === state.bobId);
    assert.equal(bobEntry.status, "offline");
    assert.equal(bobEntry.user.status, "offline");
    assert.equal(bobEntry.user.inVoice, false);

    r = await api("GET", "/api/auth/me", { token: state.bobToken });
    assert.deepEqual(r.data.presence, { status: "invisible", voiceVisible: false });

    r = await api("PUT", "/api/auth/presence", {
      token: state.bobToken,
      body: { status: "online", voiceVisible: true, heartbeat: true },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.presence, { status: "online", voiceVisible: true });
    r = await api("GET", "/api/friends", { token: state.aliceToken });
    bobEntry = r.data.friends.find((item) => item.user.id === state.bobId);
    assert.equal(bobEntry.status, "online");
  });

  await step("好友备注、分组与私聊已读", async () => {
    let r = await api("POST", "/api/friend-groups", {
      token: state.aliceToken,
      body: { name: "战友" },
    });
    assert.equal(r.status, 201);
    const groupId = r.data.group.id;
    r = await api("POST", "/api/friend-groups", {
      token: state.aliceToken,
      body: { name: "战友" },
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "friend_group_exists");

    r = await api("PATCH", `/api/friends/${state.bobId}`, {
      token: state.aliceToken,
      body: { remark: " 鲍勃 ", groupId },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.remark, "鲍勃");
    assert.equal(r.data.groupId, groupId);

    r = await api("GET", "/api/friends", { token: state.aliceToken });
    const aliceFriend = r.data.friends.find((item) => item.user.id === state.bobId);
    assert.equal(aliceFriend.remark, "鲍勃");
    assert.equal(aliceFriend.groupId, groupId);
    assert.ok(r.data.groups.some((group) => group.id === groupId));
    r = await api("GET", "/api/friends", { token: state.bobToken });
    const bobFriend = r.data.friends.find((item) => item.user.id === state.aliceId);
    assert.equal(bobFriend.remark, null);
    assert.equal(bobFriend.groupId, null);

    r = await api("PATCH", `/api/friends/${state.bobId}`, {
      token: state.aliceToken,
      body: { groupId: "00000000-0000-0000-0000-000000000000" },
    });
    assert.equal(r.status, 400);

    r = await api("POST", `/api/dms/${state.bobId}/messages`, {
      token: state.aliceToken,
      body: { content: "你好 Bob" },
    });
    assert.equal(r.status, 201);
    const dmMessage = r.data.message;
    assert.equal(dmMessage.senderId, state.aliceId);
    assert.equal(dmMessage.content, "你好 Bob");
    assert.ok(r.data.threadId);

    r = await api("GET", "/api/dms", { token: state.bobToken });
    let bobThread = r.data.threads.find((thread) => thread.peer.id === state.aliceId);
    assert.ok(bobThread);
    assert.equal(bobThread.stranger, false);
    assert.equal(bobThread.isFriend, true);
    assert.equal(bobThread.unreadCount, 1);
    assert.equal(bobThread.lastMessage.content, "你好 Bob");
    assert.equal(bobThread.peer.bio, "喜欢开黑");

    r = await api("POST", `/api/dms/${state.aliceId}/read`, { token: state.bobToken });
    assert.equal(r.status, 200);
    assert.equal(typeof r.data.lastReadAt, "number");

    r = await api("GET", `/api/dms/${state.bobId}/messages`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.isFriend, true);
    assert.equal(r.data.stranger, false);
    assert.ok(r.data.peerReadAt >= dmMessage.createdAt);
    assert.equal(r.data.messages.length, 1);

    r = await api("GET", "/api/dms", { token: state.bobToken });
    bobThread = r.data.threads.find((thread) => thread.peer.id === state.aliceId);
    assert.equal(bobThread.unreadCount, 0);

    r = await api("PATCH", "/api/auth/me/settings", {
      token: state.bobToken,
      body: { allowStrangerDm: false },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.settings, { allowStrangerDm: false, friendRequestPolicy: "1d" });

    r = await api("POST", `/api/dms/${state.bobId}/messages`, {
      token: state.carolToken,
      body: { content: "陌生人消息" },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "dm_not_allowed");

    r = await api("POST", `/api/dms/${state.aliceId}/messages`, {
      token: state.carolToken,
      body: { content: "陌生人消息" },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "dm_not_allowed");

    r = await api("PATCH", "/api/auth/me/settings", {
      token: state.aliceToken,
      body: { allowStrangerDm: true },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.settings.allowStrangerDm, true);
    assert.equal(r.data.settings.friendRequestPolicy, "7d");

    r = await api("POST", `/api/dms/${state.aliceId}/messages`, {
      token: state.carolToken,
      body: { content: "嗨，我是 Carol" },
    });
    assert.equal(r.status, 201);
    r = await api("GET", "/api/dms", { token: state.aliceToken });
    const carolThread = r.data.threads.find((thread) => thread.peer.id === state.carolId);
    assert.ok(carolThread);
    assert.equal(carolThread.stranger, true);
    assert.equal(carolThread.isFriend, false);
    assert.equal(carolThread.unreadCount, 1);
    assert.equal(carolThread.lastMessage.content, "嗨，我是 Carol");

    r = await api("GET", `/api/dms/${state.carolId}/messages`, { token: state.aliceToken });
    assert.equal(r.data.stranger, true);
    assert.equal(r.data.peerReadAt, null);
    assert.equal(r.data.messages[0].content, "嗨，我是 Carol");

    r = await api("POST", `/api/dms/${state.carolId}/read`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/dms/${state.aliceId}/messages`, { token: state.carolToken });
    assert.equal(r.data.peerReadAt, null);
    assert.equal(r.data.isFriend, false);

    r = await api("DELETE", `/api/friends/${state.bobId}`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/friends", { token: state.aliceToken });
    assert.equal(r.data.friends.some((item) => item.user.id === state.bobId), false);
    r = await api("GET", "/api/friends", { token: state.bobToken });
    assert.equal(r.data.friends.some((item) => item.user.id === state.aliceId), false);

    r = await api("GET", `/api/dms/${state.bobId}/messages`, { token: state.aliceToken });
    assert.equal(r.data.isFriend, false);
    assert.equal(r.data.stranger, true);
    assert.equal(r.data.peerReadAt, null);
    assert.equal(r.data.messages[0].content, "你好 Bob");

    r = await api("POST", `/api/dms/${state.bobId}/messages`, {
      token: state.aliceToken,
      body: { content: "删除好友后仍可私聊" },
    });
    assert.equal(r.status, 201);

    r = await api("DELETE", `/api/friend-groups/${groupId}`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/friends", { token: state.aliceToken });
    assert.equal(r.data.groups.some((group) => group.id === groupId), false);
  });

  await step("私聊分页、校验与列表", async () => {
    const base = `/api/dms/${state.aliceId}/messages`;
    const sentIds = [];
    for (const content of ["分页 1", "分页 2", "分页 3"]) {
      const r = await api("POST", base, {
        token: state.carolToken,
        body: { content },
      });
      assert.equal(r.status, 201);
      sentIds.push(r.data.message.id);
    }

    let r = await api("GET", `/api/dms/${state.carolId}/messages?limit=2`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.messages.length, 2);
    assert.equal(r.data.hasMore, true);
    assert.equal(r.data.messages[0].content, "分页 2");
    assert.equal(r.data.messages[1].content, "分页 3");
    assert.equal(r.data.nextCursor, sentIds[1]);

    r = await api("GET", `/api/dms/${state.carolId}/messages?limit=2&before=${sentIds[1]}`, {
      token: state.aliceToken,
    });
    assert.equal(r.data.messages.length, 2);
    assert.equal(r.data.messages[0].content, "嗨，我是 Carol");
    assert.equal(r.data.messages[1].content, "分页 1");
    assert.equal(r.data.hasMore, false);
    assert.equal(r.data.nextCursor, null);

    r = await api("POST", base, {
      token: state.carolToken,
      body: { content: "分页 4" },
    });
    assert.equal(r.status, 201);
    r = await api("GET", `/api/dms/${state.carolId}/messages?after=${sentIds[2]}`, {
      token: state.aliceToken,
    });
    assert.equal(r.data.messages.length, 1);
    assert.equal(r.data.messages[0].content, "分页 4");

    r = await api("POST", base, { token: state.carolToken, body: { content: "   " } });
    assert.equal(r.status, 400);
    r = await api("POST", base, {
      token: state.carolToken,
      body: { content: "x".repeat(4001) },
    });
    assert.equal(r.status, 400);
    r = await api("POST", `/api/dms/${state.carolId}/messages`, {
      token: state.carolToken,
      body: { content: "给自己" },
    });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "invalid_target");
    r = await api("POST", "/api/dms/00000000-0000-0000-0000-000000000000/messages", {
      token: state.aliceToken,
      body: { content: "给不存在的人" },
    });
    assert.equal(r.status, 404);
    r = await api("GET", `/api/dms/${state.carolId}/messages?before=a&after=b`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 400);

    r = await api("GET", "/api/dms", { token: state.aliceToken });
    const top = r.data.threads[0];
    assert.equal(top.peer.id, state.carolId);
    assert.equal(top.lastMessage.content, "分页 4");
    assert.ok(top.unreadCount >= 4);
    assert.equal(top.peerReadAt, null);
  });

  await step("群组禁言：权限、即时移出语音与消息/语音拦截", async () => {
    const groupId = state.chatGroupId;
    const channelId = state.chatChannelId;
    const memberPath = `/api/groups/${groupId}/members/${state.chatMemberId}/mute`;

    // 普通成员不能禁言
    let r = await api("POST", `/api/groups/${groupId}/members/${state.chatOwnerId}/mute`, {
      token: state.chatMemberToken,
      body: { durationSeconds: 3600 },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "forbidden");

    // 目标成员先进入语音
    r = await api("POST", `/api/channels/${channelId}/token`, {
      token: state.chatMemberToken,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const leaseId = r.data.rtc.leaseId;
    assert.ok(leaseId);

    // 非法时长
    for (const durationSeconds of [0, 3601, "3600"]) {
      r = await api("POST", memberPath, {
        token: state.chatOwnerToken,
        body: { durationSeconds },
      });
      assert.equal(r.status, 400);
      assert.equal(r.data.error.code, "validation_error");
    }

    // 群主禁言普通成员 1 小时
    const before = Date.now();
    r = await api("POST", memberPath, {
      token: state.chatOwnerToken,
      body: { durationSeconds: 3600 },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.mutedUntil >= before + 3600 * 1000 - 1000);
    assert.ok(r.data.mutedUntil <= Date.now() + 3600 * 1000 + 1000);
    const mutedUntil = r.data.mutedUntil;

    // 群详情展示禁言截止时间；已过期的空值不显示
    r = await api("GET", `/api/groups/${groupId}`, { token: state.chatOwnerToken });
    assert.equal(r.status, 200);
    const mutedMember = r.data.members.find((m) => m.id === state.chatMemberId);
    assert.equal(mutedMember.mutedUntil, mutedUntil);
    const ownerMember = r.data.members.find((m) => m.id === state.chatOwnerId);
    assert.equal(ownerMember.mutedUntil, null);

    // 禁言后不能发消息，也不可重新申请语音 Token
    r = await api("POST", `/api/channels/${channelId}/messages`, {
      token: state.chatMemberToken,
      body: { content: "禁言中发消息" },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "muted");
    assert.equal(r.data.error.mutedUntil, mutedUntil);
    r = await api("POST", `/api/channels/${channelId}/token`, {
      token: state.chatMemberToken,
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "muted");

    // 旧语音租约已立即失效
    r = await api(
      "GET",
      `/api/channels/${channelId}/voice/state?leaseId=${leaseId}`,
      { token: state.chatMemberToken },
    );
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "muted");

    // 群主不能被禁言，管理员不能禁言其他管理员
    r = await api("POST", `/api/groups/${groupId}/members/${state.chatOwnerId}/mute`, {
      token: state.chatOwnerToken,
      body: { durationSeconds: 3600 },
    });
    assert.equal(r.status, 400);
    r = await api("POST", `/api/groups/${groupId}/members/${state.chatMemberId}/role`, {
      token: state.chatOwnerToken,
      body: { role: "admin" },
    });
    assert.equal(r.status, 200);
    r = await api("POST", `/api/groups/${groupId}/members/${state.chatOwnerId}/mute`, {
      token: state.chatMemberToken,
      body: { durationSeconds: 3600 },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "cannot_mute_owner");

    // 解除禁言后可正常发消息与加入语音
    r = await api("DELETE", memberPath, { token: state.chatOwnerToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.mutedUntil, null);
    r = await api("GET", `/api/groups/${groupId}`, { token: state.chatOwnerToken });
    assert.equal(
      r.data.members.find((m) => m.id === state.chatMemberId).mutedUntil,
      null,
    );
    r = await api("POST", `/api/channels/${channelId}/messages`, {
      token: state.chatMemberToken,
      body: { content: "解除禁言后发言" },
    });
    assert.equal(r.status, 201);
    r = await api("POST", `/api/channels/${channelId}/token`, {
      token: state.chatMemberToken,
    });
    assert.equal(r.status, 200);
  });

  await step("群组举报与处理记录：权限、决定与清理", async () => {
    const groupId = state.chatGroupId;
    const memberId = state.chatMemberId;
    const ownerId = state.chatOwnerId;
    const moderationPath = `/api/groups/${groupId}/moderation`;
    const reportsPath = `/api/groups/${groupId}/reports`;
    const notesPath = `/api/groups/${groupId}/moderation-notes`;

    // 禁言步骤末尾把普通成员设为了管理员，这里恢复为普通成员
    let r = await api("POST", `/api/groups/${groupId}/members/${memberId}/role`, {
      token: state.chatOwnerToken,
      body: { role: "member" },
    });
    assert.equal(r.status, 200);

    // 普通成员看不到处理记录
    r = await api("GET", moderationPath, { token: state.chatMemberToken });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "forbidden");

    // 校验：不能举报自己、非法分类、非成员、消息不属于被举报人
    r = await api("POST", reportsPath, {
      token: state.chatMemberToken,
      body: { targetUserId: memberId, category: "spam" },
    });
    assert.equal(r.status, 400);
    r = await api("POST", reportsPath, {
      token: state.chatMemberToken,
      body: { targetUserId: ownerId, category: "bad" },
    });
    assert.equal(r.status, 400);
    r = await api("POST", reportsPath, {
      token: state.chatMemberToken,
      body: { targetUserId: "missing-user", category: "spam" },
    });
    assert.equal(r.status, 404);
    r = await api("POST", reportsPath, {
      token: state.chatMemberToken,
      body: { targetUserId: memberId, category: "spam", messageId: state.chatFirstMessageId },
    });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "validation_error");

    // 普通成员举报群主（附群主的一条消息）
    r = await api("POST", reportsPath, {
      token: state.chatMemberToken,
      body: {
        targetUserId: ownerId,
        category: "harassment",
        detail: "群主发言不当",
        messageId: state.chatFirstMessageId,
      },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const report1 = r.data.report;
    assert.equal(report1.status, "open");
    assert.equal(report1.messageId, state.chatFirstMessageId);

    // 群主看到举报人、被举报人与消息内容
    r = await api("GET", moderationPath, { token: state.chatOwnerToken });
    assert.equal(r.status, 200);
    const item = r.data.reports.find((x) => x.id === report1.id);
    assert.ok(item);
    assert.equal(item.reporter.id, memberId);
    assert.equal(item.target.id, ownerId);
    assert.equal(item.message.content, "第一条消息");
    assert.equal(item.detail, "群主发言不当");

    // 成员不能处理举报
    r = await api("POST", `${reportsPath}/${report1.id}/resolve`, {
      token: state.chatMemberToken,
      body: { decision: "warning", note: "x" },
    });
    assert.equal(r.status, 403);

    // 群主警告并附备注
    r = await api("POST", `${reportsPath}/${report1.id}/resolve`, {
      token: state.chatOwnerToken,
      body: { decision: "warning", note: "注意用语" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.report.status, "resolved");
    assert.equal(r.data.report.decision, "warning");
    // 重复处理冲突
    r = await api("POST", `${reportsPath}/${report1.id}/resolve`, {
      token: state.chatOwnerToken,
      body: { decision: "no_action" },
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "report_already_resolved");

    // 独立处理备注与记录写入
    r = await api("POST", notesPath, {
      token: state.chatOwnerToken,
      body: { targetUserId: memberId, note: "提醒成员遵守群规" },
    });
    assert.equal(r.status, 201);
    r = await api("GET", moderationPath, { token: state.chatOwnerToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.log.filter((x) => x.action === "warning").length, 1);
    assert.equal(r.data.log.find((x) => x.action === "note").note, "提醒成员遵守群规");
    assert.equal(r.data.reports.find((x) => x.id === report1.id).status, "resolved");

    // 禁言群主被拒绝；同一举报可改为无需处理
    r = await api("POST", reportsPath, {
      token: state.chatMemberToken,
      body: { targetUserId: ownerId, category: "spam", detail: "第二份举报" },
    });
    assert.equal(r.status, 201);
    const report2 = r.data.report;
    r = await api("POST", `${reportsPath}/${report2.id}/resolve`, {
      token: state.chatOwnerToken,
      body: { decision: "mute", durationSeconds: 3600 },
    });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "validation_error");
    r = await api("POST", `${reportsPath}/${report2.id}/resolve`, {
      token: state.chatOwnerToken,
      body: { decision: "no_action", note: "核查后无需处理" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.report.decision, "no_action");

    // 群主举报普通成员（附该成员消息），决定禁言并立即移出语音
    r = await api("POST", `/api/channels/${state.chatChannelId}/token`, {
      token: state.chatMemberToken,
    });
    assert.equal(r.status, 200);
    const leaseId = r.data.rtc.leaseId;
    r = await api("POST", reportsPath, {
      token: state.chatOwnerToken,
      body: {
        targetUserId: memberId,
        category: "spam",
        detail: "刷屏",
        messageId: state.chatFileMessageId,
      },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const report3 = r.data.report;
    r = await api("POST", `${reportsPath}/${report3.id}/resolve`, {
      token: state.chatOwnerToken,
      body: { decision: "mute", durationSeconds: 3600, note: "禁言处理" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.mutedUntil > Date.now());
    r = await api("POST", `/api/channels/${state.chatChannelId}/token`, {
      token: state.chatMemberToken,
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "muted");
    r = await api(
      "GET",
      `/api/channels/${state.chatChannelId}/voice/state?leaseId=${leaseId}`,
      { token: state.chatMemberToken },
    );
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "muted");
    // 解除禁言写入处理记录
    r = await api("DELETE", `/api/groups/${groupId}/members/${memberId}/mute`, {
      token: state.chatOwnerToken,
    });
    assert.equal(r.status, 200);
    r = await api("GET", moderationPath, { token: state.chatOwnerToken });
    assert.ok(r.data.log.some((x) => x.action === "unmute" && x.target.id === memberId));

    // 移除：清理该成员其他未处理举报并加入黑名单
    r = await api("POST", reportsPath, {
      token: state.chatOwnerToken,
      body: { targetUserId: memberId, category: "abuse", detail: "仍需处理" },
    });
    assert.equal(r.status, 201);
    const openReport = r.data.report;
    r = await api("POST", reportsPath, {
      token: state.chatOwnerToken,
      body: { targetUserId: memberId, category: "abuse", detail: "决定移除" },
    });
    assert.equal(r.status, 201);
    const removeReport = r.data.report;
    r = await api("POST", `${reportsPath}/${removeReport.id}/resolve`, {
      token: state.chatOwnerToken,
      body: { decision: "remove", note: "多次违规" },
    });
    assert.equal(r.status, 200);
    r = await api("GET", moderationPath, { token: state.chatOwnerToken });
    assert.ok(!r.data.reports.some((x) => x.id === openReport.id));
    assert.ok(r.data.log.some((x) => x.action === "remove" && x.target.id === memberId));
    r = await api("GET", `/api/groups/${groupId}`, { token: state.chatOwnerToken });
    assert.ok(!r.data.members.some((m) => m.id === memberId));
    r = await api("GET", `/api/groups/${groupId}`, { token: state.chatMemberToken });
    assert.equal(r.status, 404);
    r = await api("POST", `/api/channels/${state.chatChannelId}/token`, {
      token: state.chatMemberToken,
    });
    assert.equal(r.status, 404);
  });

  await step("群组解散预告、撤销、完整归档导出与成员退出", async () => {
    let r = await api("POST", "/api/groups", {
      token: state.aliceToken,
      body: { name: `解散测试_${runId}`.slice(0, 20), visibility: "private" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const groupId = r.data.group.id;
    assert.equal(r.data.group.dissolveAt, null);
    r = await api("POST", `/api/groups/${groupId}/invites`, { token: state.aliceToken });
    const code = r.data.invite.code;
    r = await api("POST", `/api/groups/${groupId}/invites`, { token: state.aliceToken });
    const pendingInviteCode = r.data.invite.code;
    r = await api("POST", `/api/invites/${code}/redeem`, { token: state.carolToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("GET", `/api/groups/${groupId}`, { token: state.aliceToken });
    const channelId = r.data.channels[0].id;
    const carolId = r.data.members.find((m) => m.username === carolName).id;

    const form = new FormData();
    form.append("content", "归档消息");
    form.append("files", new Blob(["归档附件内容"], { type: "text/plain" }), "归档.txt");
    r = await api("POST", `/api/channels/${channelId}/messages`, {
      token: state.aliceToken,
      form,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const attachmentId = r.data.message.attachments[0].id;

    r = await api("POST", `/api/groups/${groupId}/members/${carolId}/role`, {
      token: state.aliceToken,
      body: { role: "admin" },
    });
    assert.equal(r.status, 200);

    r = await api("POST", `/api/channels/${channelId}/token`, { token: state.carolToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const leaseId = r.data.rtc.leaseId;
    r = await api("POST", `/api/channels/${channelId}/voice/leave`, {
      token: state.carolToken,
      body: { leaseId },
    });
    assert.equal(r.status, 200);

    r = await api("POST", `/api/groups/${groupId}/dissolve`, {
      token: state.carolToken,
      body: { durationSeconds: 3600 },
    });
    assert.equal(r.status, 403);
    r = await api("POST", `/api/groups/${groupId}/dissolve`, {
      token: state.aliceToken,
      body: { durationSeconds: 123 },
    });
    assert.equal(r.status, 400);
    r = await api("POST", `/api/groups/${groupId}/dissolve`, {
      token: state.aliceToken,
      body: { durationSeconds: 3600 },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.dissolveAt > Date.now() + 3500 * 1000);
    r = await api("POST", `/api/groups/${groupId}/dissolve`, {
      token: state.aliceToken,
      body: { durationSeconds: 86400 },
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "dissolve_already_scheduled");
    r = await api("POST", `/api/groups/${groupId}/invites`, { token: state.aliceToken });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "group_dissolving");
    r = await api("POST", `/api/invites/${pendingInviteCode}/redeem`, { token: state.bobToken });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "group_dissolving");
    r = await api("POST", "/api/groups", {
      token: state.aliceToken,
      body: { name: `公开解散_${runId}`.slice(0, 20), visibility: "public" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const publicDissolveGroupId = r.data.group.id;
    r = await api("POST", `/api/groups/${publicDissolveGroupId}/dissolve`, {
      token: state.aliceToken,
      body: { durationSeconds: 3600 },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("POST", `/api/groups/${publicDissolveGroupId}/join`, { token: state.bobToken });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "group_dissolving");

    r = await api("GET", `/api/groups/${groupId}`, { token: state.carolToken });
    assert.equal(r.status, 200);
    assert.ok(r.data.group.dissolveAt > Date.now());
    assert.equal(r.data.group.canRevokeDissolve, true);

    r = await api("POST", `/api/groups/${groupId}/dissolve/cancel`, { token: state.carolToken });
    assert.equal(r.status, 403);
    r = await api("POST", `/api/groups/${groupId}/dissolve/cancel`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    r = await api("POST", `/api/groups/${groupId}/dissolve/cancel`, { token: state.aliceToken });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "no_dissolve_scheduled");

    r = await api("POST", `/api/groups/${groupId}/dissolve`, {
      token: state.aliceToken,
      body: { durationSeconds: 86400 },
    });
    assert.equal(r.status, 200);
    r = await api("POST", `/api/groups/${groupId}/dissolve/cancel`, { token: state.aliceToken });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "dissolve_revoke_exhausted");

    r = await api("GET", `/api/groups/${groupId}/archive`, { token: state.carolToken });
    assert.equal(r.status, 403);
    r = await api("GET", `/api/groups/${groupId}/archive`, { token: state.aliceToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const archive = r.data;
    assert.equal(archive.formatVersion, 1);
    assert.equal(archive.group.id, groupId);
    assert.ok(archive.group.dissolveAt > Date.now());
    assert.ok(archive.channels.some((c) => c.id === channelId));
    assert.ok(archive.members.some((m) => m.id === carolId && m.role === "admin"));
    assert.ok(
      archive.messages.some(
        (m) =>
          m.content === "归档消息" &&
          m.attachments.length === 1 &&
          m.attachments[0].id === attachmentId,
      ),
    );
    assert.ok(archive.systemEvents.some((e) => e.type === "dissolve_scheduled"));
    assert.ok(archive.systemEvents.some((e) => e.type === "dissolve_revoked"));
    assert.ok(
      archive.roleHistory.some(
        (e) => e.type === "member_role" && e.targetId === carolId && e.role === "admin",
      ),
    );
    assert.ok(archive.voice.history.some((e) => e.action === "joined" && e.userId === carolId));
    assert.ok(archive.voice.history.some((e) => e.action === "left" && e.userId === carolId));

    r = await api("POST", `/api/groups/${groupId}/leave`, { token: state.carolToken });
    assert.equal(r.status, 200);
    r = await api("GET", `/api/groups/${groupId}`, { token: state.carolToken });
    assert.equal(r.status, 404);
    r = await api("GET", `/api/groups/${groupId}/archive`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.ok(!r.data.members.some((m) => m.id === carolId));
  });

  await step("注销账号：密码确认、群主前置校验与关联数据清理", async () => {
    const dave = {
      username: shortName("dave"),
      password: "dave-delete-pass-1",
      displayName: "Dave",
    };
    let r = await api("POST", "/api/auth/register", { body: dave });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const daveToken = r.data.token;
    const daveId = r.data.user.id;

    r = await api("DELETE", "/api/auth/me", { token: daveToken, body: {} });
    assert.equal(r.status, 400);
    r = await api("DELETE", "/api/auth/me", {
      token: daveToken,
      body: { password: "wrong-password-1" },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "password_incorrect");

    r = await api("POST", "/api/groups", {
      token: daveToken,
      body: { name: `注销校验_${runId}`.slice(0, 20), visibility: "private" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const ownedGroupId = r.data.group.id;
    r = await api("DELETE", "/api/auth/me", {
      token: daveToken,
      body: { password: dave.password },
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "owned_groups_remain");
    assert.ok(r.data.error.ownedGroups.some((group) => group.id === ownedGroupId));

    r = await api("POST", `/api/groups/${ownedGroupId}/invites`, { token: daveToken });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await api("POST", `/api/invites/${r.data.invite.code}/redeem`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("POST", `/api/groups/${ownedGroupId}/transfer`, {
      token: daveToken,
      body: { userId: state.aliceId },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));

    r = await api("POST", "/api/groups", {
      token: state.aliceToken,
      body: { name: `注销主群_${runId}`.slice(0, 20), visibility: "private" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const groupId = r.data.group.id;
    r = await api("GET", `/api/groups/${groupId}`, { token: state.aliceToken });
    const channelId = r.data.channels[0].id;
    r = await api("POST", `/api/groups/${groupId}/invites`, { token: state.aliceToken });
    r = await api("POST", `/api/invites/${r.data.invite.code}/redeem`, { token: daveToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("POST", `/api/groups/${groupId}/members/${daveId}/role`, {
      token: state.aliceToken,
      body: { role: "admin" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("POST", `/api/groups/${groupId}/channels`, {
      token: daveToken,
      body: { name: "dave-channel" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const daveChannelId = r.data.channel.id;

    r = await api("POST", "/api/friends/requests", {
      token: daveToken,
      body: { userId: state.bobId },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await api("POST", `/api/friends/requests/${r.data.request.id}/accept`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("POST", `/api/dms/${state.bobId}/messages`, {
      token: daveToken,
      body: { content: "再见" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));

    const form = new FormData();
    form.append("content", "dave 的消息");
    form.append("files", new Blob(["dave 附件"], { type: "text/plain" }), "dave.txt");
    r = await api("POST", `/api/channels/${channelId}/messages`, {
      token: daveToken,
      form,
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const daveMessageId = r.data.message.id;
    const daveAttachmentId = r.data.message.attachments[0].id;
    r = await api("POST", `/api/channels/${channelId}/messages`, {
      token: state.aliceToken,
      body: { content: "回复 dave", replyToId: daveMessageId },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const aliceReplyId = r.data.message.id;
    r = await api("POST", `/api/channels/${channelId}/token`, { token: daveToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));

    r = await api("DELETE", "/api/auth/me", {
      token: daveToken,
      body: { password: dave.password },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.ok, true);

    r = await api("GET", "/api/auth/me", { token: daveToken });
    assert.equal(r.status, 401);
    r = await api("POST", "/api/auth/login", {
      body: { username: dave.username, password: dave.password },
    });
    assert.equal(r.status, 401);

    r = await api("GET", `/api/groups/${groupId}`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    assert.ok(!r.data.members.some((m) => m.id === daveId));
    assert.ok(r.data.channels.some((c) => c.id === daveChannelId));
    r = await api("GET", `/api/channels/${channelId}/messages`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200);
    assert.ok(!r.data.messages.some((m) => m.id === daveMessageId));
    const reply = r.data.messages.find((m) => m.id === aliceReplyId);
    assert.ok(reply);
    assert.equal(reply.replyTo, null);

    const download = await fetch(`${BASE}/api/attachments/${daveAttachmentId}`, {
      headers: { authorization: `Bearer ${state.aliceToken}` },
    });
    assert.equal(download.status, 404);
    r = await api("GET", "/api/friends", { token: state.bobToken });
    assert.equal(r.status, 200);
    assert.ok(!r.data.friends.some((item) => item.user.id === daveId));
    r = await api("GET", "/api/dms", { token: state.bobToken });
    assert.equal(r.status, 200);
    assert.ok(!r.data.threads.some((thread) => thread.peer.id === daveId));

    r = await api("POST", "/api/auth/register", { body: dave });
    assert.equal(r.status, 201, JSON.stringify(r.data));
  });

  await step("头像与群组图标：图片校验、权限、R2 存取与移除", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const pngForm = () => {
      const form = new FormData();
      form.append("file", new Blob([png], { type: "image/png" }), "pic.png");
      return form;
    };

    let r = await api("GET", `/api/users/${state.bobId}/avatar`, { token: state.aliceToken });
    assert.equal(r.status, 404);
    r = await api("GET", `/api/users/${state.bobId}/avatar`);
    assert.equal(r.status, 401);

    const badForm = new FormData();
    badForm.append("file", new Blob(["not an image"], { type: "image/png" }), "fake.png");
    r = await api("POST", "/api/auth/me/avatar", { token: state.bobToken, form: badForm });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "unsupported_media_type");

    r = await api("POST", "/api/auth/me/avatar", { token: state.bobToken, form: pngForm() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const firstAvatarVersion = r.data.user.avatarUpdatedAt;
    assert.ok(firstAvatarVersion > 0);

    let download = await fetch(`${BASE}/api/users/${state.bobId}/avatar`, {
      headers: { authorization: `Bearer ${state.aliceToken}` },
    });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);

    r = await api("POST", "/api/auth/me/avatar", { token: state.bobToken, form: pngForm() });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.user.avatarUpdatedAt >= firstAvatarVersion);

    r = await api("DELETE", "/api/auth/me/avatar", { token: state.bobToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.user.avatarUpdatedAt, 0);
    download = await fetch(`${BASE}/api/users/${state.bobId}/avatar`, {
      headers: { authorization: `Bearer ${state.aliceToken}` },
    });
    assert.equal(download.status, 404);

    // 群组图标：仅群主可改，成员/非成员被拒
    r = await api("POST", "/api/groups", {
      token: state.aliceToken,
      body: { name: "图标测试群" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const iconGroupId = r.data.group.id;
    r = await api("POST", `/api/groups/${iconGroupId}/icon`, {
      token: state.bobToken,
      form: pngForm(),
    });
    assert.equal(r.status, 404);

    r = await api("POST", `/api/groups/${iconGroupId}/icon`, {
      token: state.aliceToken,
      form: pngForm(),
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const firstIconVersion = r.data.group.iconUpdatedAt;
    assert.ok(firstIconVersion > 0);

    download = await fetch(`${BASE}/api/groups/${iconGroupId}/icon`, {
      headers: { authorization: `Bearer ${state.bobToken}` },
    });
    assert.equal(download.status, 200);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), png);

    r = await api("DELETE", `/api/groups/${iconGroupId}/icon`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.group.iconUpdatedAt, 0);
    download = await fetch(`${BASE}/api/groups/${iconGroupId}/icon`, {
      headers: { authorization: `Bearer ${state.aliceToken}` },
    });
    assert.equal(download.status, 404);
  });

  await step("跨群组消息通知：游标、成员隔离、本人消息排除与参数校验", async () => {
    let r = await api("POST", "/api/groups", {
      token: state.aliceToken,
      body: { name: `通知测试群_${runId}` },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    const notifyGroupId = r.data.group.id;
    r = await api("GET", `/api/groups/${notifyGroupId}`, { token: state.aliceToken });
    assert.equal(r.status, 200);
    const notifyChannelId = r.data.channels[0].id;
    r = await api("POST", `/api/groups/${notifyGroupId}/invites`, { token: state.aliceToken });
    assert.equal(r.status, 201);
    r = await api("POST", `/api/invites/${r.data.invite.code}/redeem`, {
      token: state.bobToken,
    });
    assert.equal(r.status, 200);

    r = await api("GET", "/api/channels/activity", { token: state.aliceToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.messages, []);
    assert.equal(typeof r.data.cursor, "number");
    const aliceCursor = r.data.cursor;
    r = await api("GET", "/api/channels/activity", { token: state.carolToken });
    assert.equal(r.status, 200);
    const carolCursor = r.data.cursor;

    r = await api("POST", `/api/channels/${notifyChannelId}/messages`, {
      token: state.aliceToken,
      body: { content: "Alice 自己的消息不通知" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await api("POST", `/api/channels/${notifyChannelId}/messages`, {
      token: state.bobToken,
      body: { content: "来自 Bob 的跨群组通知" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));

    r = await api("GET", `/api/channels/activity?since=${aliceCursor}`, {
      token: state.aliceToken,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.messages.length, 1, JSON.stringify(r.data));
    const activity = r.data.messages[0];
    assert.equal(activity.groupId, notifyGroupId);
    assert.equal(activity.groupName, `通知测试群_${runId}`);
    assert.equal(activity.channelId, notifyChannelId);
    assert.equal(activity.channelName, "大厅");
    assert.equal(activity.authorId, state.bobId);
    assert.equal(activity.authorName, "Bob");
    assert.equal(activity.content, "来自 Bob 的跨群组通知");
    assert.equal(activity.hasAttachment, false);
    assert.equal(typeof r.data.cursor, "number");
    const latestChannel = r.data.channels.find((item) => item.channelId === notifyChannelId);
    assert.ok(latestChannel, "频道最新消息摘要应包含该频道");
    assert.equal(latestChannel.latestAuthorId, state.bobId);
    assert.ok(latestChannel.latestAt >= activity.createdAt);

    r = await api("GET", `/api/channels/activity?since=${carolCursor}`, {
      token: state.carolToken,
    });
    assert.equal(r.status, 200);
    assert.equal(
      r.data.messages.some((item) => item.groupId === notifyGroupId),
      false,
      "非成员不能收到该群组消息",
    );

    r = await api("GET", "/api/channels/activity?since=abc", { token: state.aliceToken });
    assert.equal(r.status, 400);
    assert.equal(r.data.error.code, "invalid_since");
    r = await api("GET", "/api/channels/activity");
    assert.equal(r.status, 401);
  });

  await step("好友语音房邀请", async () => {
      let r = await api("POST", "/api/auth/register", {
        body: {
          username: `inviter_${runId}`.slice(0, 20),
          password: "InvitePass123!",
          displayName: "Inviter",
        },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const inviterToken = r.data.token;
      const inviterId = r.data.user.id;
      r = await api("POST", "/api/auth/register", {
        body: {
          username: `invitee_${runId}`.slice(0, 20),
          password: "{{SECRET_hz6r45sg}}",
          displayName: "Invitee",
        },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const inviteeToken = r.data.token;
      const inviteeId = r.data.user.id;
      r = await api("POST", "/api/friends/requests", {
        token: inviterToken,
        body: { userId: inviteeId },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      r = await api("POST", `/api/friends/requests/${r.data.request.id}/accept`, {
        token: inviteeToken,
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));

      r = await api("POST", "/api/groups", {
        token: inviterToken,
        body: { name: `语音邀请群_${runId}` },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const inviteGroupId = r.data.group.id;
      const inviteGroupName = `语音邀请群_${runId}`;
      r = await api("GET", `/api/groups/${inviteGroupId}`, { token: inviterToken });
      assert.equal(r.status, 200);
      const inviteChannelId = r.data.channels[0].id;
      r = await api("POST", `/api/groups/${inviteGroupId}/invites`, {
        token: inviterToken,
      });
      assert.equal(r.status, 201);
      r = await api("POST", `/api/invites/${r.data.invite.code}/redeem`, {
        token: inviteeToken,
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));

      r = await api("POST", `/api/channels/${inviteChannelId}/token`, {
        token: inviterToken,
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const inviterLease = r.data.rtc.leaseId;
      r = await api("GET", "/api/friends", { token: inviteeToken });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const inviterEntry = r.data.friends.find((item) => item.user.id === inviterId);
      assert.ok(inviterEntry);
      assert.equal(inviterEntry.inVoice, true, "好友在语音中应正确显示");

      r = await api("POST", `/api/friends/${inviteeId}/voice-invite`, {
        token: inviterToken,
        body: { channelId: inviteChannelId },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const invite = r.data.invite;
      assert.equal(invite.groupId, inviteGroupId);
      assert.equal(invite.groupName, inviteGroupName);
      assert.equal(invite.channelId, inviteChannelId);
      assert.equal(invite.channelName, "大厅");
      assert.equal(invite.fromUserId, inviterId);
      assert.equal(invite.fromUserName, "Inviter");
      assert.equal(invite.toUserId, inviteeId);

      r = await api("GET", "/api/channels/activity?since=1", { token: inviteeToken });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const received = r.data.voiceInvites.find((item) => item.id === invite.id);
      assert.ok(received, "被邀请人应收到语音邀请");
      assert.equal(received.groupId, inviteGroupId);
      assert.equal(received.channelName, "大厅");
      assert.equal(received.fromUserName, "Inviter");

      r = await api("GET", "/api/channels/activity", { token: state.bobToken });
      assert.equal(r.status, 200);
      assert.equal(
        r.data.voiceInvites.some((item) => item.id === invite.id),
        false,
        "非被邀请人不能收到语音邀请",
      );

      r = await api("POST", `/api/voice-invites/${invite.id}/accept`, {
        token: state.bobToken,
      });
      assert.equal(r.status, 404);
      r = await api("POST", `/api/voice-invites/${invite.id}/accept`, {
        token: inviteeToken,
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.equal(r.data.groupId, inviteGroupId);
      assert.equal(r.data.channelId, inviteChannelId);
      assert.equal(r.data.channelName, "大厅");

      r = await api("POST", `/api/voice-invites/${invite.id}/accept`, {
        token: inviteeToken,
      });
      assert.equal(r.status, 409);
      assert.equal(r.data.error.code, "invite_handled");
      r = await api("GET", "/api/channels/activity", { token: inviteeToken });
      assert.equal(r.status, 200);
      assert.equal(
        r.data.voiceInvites.some((item) => item.id === invite.id),
        false,
        "已接受的邀请不应重复出现",
      );

      r = await api("POST", `/api/friends/${inviteeId}/voice-invite`, {
        token: inviterToken,
        body: { channelId: inviteChannelId },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      const secondInviteId = r.data.invite.id;
      r = await api("DELETE", `/api/voice-invites/${secondInviteId}`, {
        token: state.bobToken,
      });
      assert.equal(r.status, 200);
      r = await api("GET", "/api/channels/activity", { token: inviteeToken });
      assert.equal(r.status, 200);
      assert.ok(
        r.data.voiceInvites.some((item) => item.id === secondInviteId),
        "其他人不能忽略不属于自己的邀请",
      );
      r = await api("DELETE", `/api/voice-invites/${secondInviteId}`, {
        token: inviteeToken,
      });
      assert.equal(r.status, 200);
      r = await api("GET", "/api/channels/activity", { token: inviteeToken });
      assert.equal(r.status, 200);
      assert.equal(
        r.data.voiceInvites.some((item) => item.id === secondInviteId),
        false,
        "忽略后的邀请不应再出现",
      );

      r = await api("POST", `/api/channels/${inviteChannelId}/voice/leave`, {
        token: inviterToken,
        body: { leaseId: inviterLease },
      });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      r = await api("POST", `/api/friends/${inviteeId}/voice-invite`, {
        token: inviterToken,
        body: { channelId: inviteChannelId },
      });
      assert.equal(r.status, 409, JSON.stringify(r.data));
      assert.equal(r.data.error.code, "inviter_not_in_voice");
      r = await api("POST", `/api/friends/${inviteeId}/voice-invite`, {
        body: { channelId: inviteChannelId },
      });
      assert.equal(r.status, 401);
  });

  await step("私聊安全：拉黑、举报与管理员处理", async () => {
    const register = async (prefix, displayName) => {
      const r = await api("POST", "/api/auth/register", {
        body: {
          username: `${prefix}_${runId}`.slice(0, 20),
          password: "dm-guard-pass-123",
          displayName,
        },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return { token: r.data.token, id: r.data.user.id };
    };
    const guardA = await register("dga", "GuardA");
    const guardB = await register("dgb", "GuardB");

    let r = await api("POST", `/api/dms/${guardA.id}/messages`, {
      token: guardB.token,
      body: { content: "在吗" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    r = await api("GET", "/api/dms", { token: guardA.token });
    let thread = r.data.threads.find((item) => item.peer.id === guardB.id);
    assert.ok(thread);
    assert.equal(thread.unreadCount, 1);
    assert.equal(thread.blockedByMe, false);
    assert.equal(thread.blockedMe, false);

    r = await api("POST", `/api/dms/${guardB.id}/reports`, {
      token: guardA.token,
      body: { category: "spam", note: "   " },
    });
    assert.equal(r.status, 400, JSON.stringify(r.data));
    assert.equal(r.data.error.code, "validation_error");

    r = await api("POST", `/api/dms/${guardB.id}/block`, { token: guardA.token });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.blocked, true);
    r = await api("GET", "/api/dms", { token: guardA.token });
    thread = r.data.threads.find((item) => item.peer.id === guardB.id);
    assert.equal(thread.blockedByMe, true);
    assert.equal(thread.unreadCount, 0);
    r = await api("GET", `/api/dms/${guardB.id}/messages`, { token: guardA.token });
    assert.equal(r.data.blockedByMe, true);
    assert.equal(r.data.blockedMe, false);
    r = await api("POST", `/api/dms/${guardA.id}/messages`, {
      token: guardB.token,
      body: { content: "被拉黑后发送" },
    });
    assert.equal(r.status, 403, JSON.stringify(r.data));
    assert.equal(r.data.error.code, "dm_blocked");
    assert.equal(r.data.error.blockedMe, true);
    r = await api("GET", `/api/dms/${guardA.id}/messages`, { token: guardB.token });
    assert.equal(r.data.blockedMe, true);

    r = await api("DELETE", `/api/dms/${guardB.id}/block`, { token: guardA.token });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.blocked, false);
    r = await api("POST", `/api/dms/${guardA.id}/messages`, {
      token: guardB.token,
      body: { content: "解除拉黑后发送" },
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));

    const reports = [];
    for (const note of ["发送垃圾广告", "重复发广告", "再次骚扰"]) {
      r = await api("POST", `/api/dms/${guardB.id}/reports`, {
        token: guardA.token,
        body: { category: "spam", note },
      });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      reports.push(r.data.id);
    }
    r = await api("GET", "/api/dm/notices", { token: guardA.token });
    assert.equal(r.status, 200);
    assert.ok(Array.isArray(r.data.notices));

    r = await api("GET", "/api/admin/dm-reports", { token: guardA.token });
    assert.equal(r.status, 403, JSON.stringify(r.data));
    assert.equal(r.data.error.code, "forbidden");
    r = await api("POST", `/api/admin/dm-reports/${reports[0]}/resolve`, {
      token: guardA.token,
      body: { decision: "warning", note: "越权处理" },
    });
    assert.equal(r.status, 403);
    assert.equal(r.data.error.code, "forbidden");

    const adminUsername = process.env.LUME_TEST_ADMIN_USERNAME;
    const adminPassword = process.env.LUME_TEST_ADMIN_PASSWORD;
    if (!adminUsername || !adminPassword) {
      console.log("  (跳过管理员处理正向检查：未设置 LUME_TEST_ADMIN_USERNAME / LUME_TEST_ADMIN_PASSWORD)");
      return;
    }
    r = await api("POST", "/api/auth/login", {
      body: { username: adminUsername, password: adminPassword },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.user.isAdmin, true);
    const adminToken = r.data.token;

    r = await api("GET", "/api/admin/dm-reports", { token: adminToken });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.summary.openReports >= 3);
    assert.ok(
      r.data.summary.flaggedUsers.some(
        (item) => item.user.id === guardB.id && item.openCount >= 3,
      ),
      "三次待处理举报应在风险关注列表",
    );
    const listed = r.data.reports.filter((item) => reports.includes(item.id));
    assert.equal(listed.length, 3);
    assert.ok(listed.every((item) => item.reporterId === guardA.id && item.reportedId === guardB.id));

    r = await api("POST", `/api/admin/dm-reports/${reports[0]}/resolve`, {
      token: adminToken,
      body: { decision: "restrict_dm", durationSeconds: 3600, note: "限制私聊 1 小时" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.resolution, "restrict_dm");
    assert.ok(r.data.restrictedUntil > Date.now());

    r = await api("POST", `/api/dms/${guardA.id}/messages`, {
      token: guardB.token,
      body: { content: "被限制后发送" },
    });
    assert.equal(r.status, 403, JSON.stringify(r.data));
    assert.equal(r.data.error.code, "dm_restricted");
    assert.ok(r.data.error.restrictedUntil > Date.now());
    r = await api("GET", `/api/dms/${guardA.id}/messages`, { token: guardB.token });
    assert.equal(r.status, 200);
    assert.ok(r.data.myRestrictedUntil > Date.now());

    r = await api("GET", "/api/channels/activity", { token: guardB.token });
    assert.equal(r.status, 200);
    const notice = r.data.dmNotices.find((item) => item.content.includes("暂停私聊功能"));
    assert.ok(notice, "限制后应产生未读处理通知");
    r = await api("POST", `/api/dm/notices/${notice.id}/read`, { token: guardB.token });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/channels/activity", { token: guardB.token });
    assert.equal(r.data.dmNotices.some((item) => item.id === notice.id), false);

    r = await api("POST", `/api/admin/dm-reports/${reports[0]}/resolve`, {
      token: adminToken,
      body: { decision: "dismiss", note: "重复处理" },
    });
    assert.equal(r.status, 409);
    assert.equal(r.data.error.code, "report_already_resolved");
    r = await api("POST", `/api/admin/dm-reports/${reports[1]}/resolve`, {
      token: adminToken,
      body: { decision: "warning", note: "警告一次" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("POST", `/api/admin/dm-reports/${reports[2]}/resolve`, {
      token: adminToken,
      body: { decision: "dismiss", note: "证据不足" },
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    r = await api("GET", "/api/admin/dm-reports", { token: adminToken });
    assert.equal(r.status, 200);
    assert.equal(r.data.reports.filter((item) => reports.includes(item.id) && item.status === "open").length, 0);
  });

  await step("退出登录后令牌失效", async () => {
    let r = await api("POST", "/api/auth/logout", { token: state.bobToken });
    assert.equal(r.status, 200);
    r = await api("GET", "/api/auth/me", { token: state.bobToken });
    assert.equal(r.status, 401);
  });

  console.log(`\nALL PASSED (${passed} steps)`);
}

main().catch(() => {
  process.exit(1);
});
