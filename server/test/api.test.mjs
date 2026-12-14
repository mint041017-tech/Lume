// Lume API 集成测试：针对本地 wrangler dev (http://127.0.0.1:8787) 的真实 Worker + D1。
// 运行：node test/api.test.mjs （先启动 wrangler dev 并执行迁移）

import assert from "node:assert/strict";

const BASE = process.env.LUME_API_BASE ?? "http://127.0.0.1:8787";
const runId = Date.now().toString(36);

async function api(method, path, { token, body } = {}) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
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
