# Lume 设计概览与实现交接

> 完整决策见 `docs/project-memory.md`。本文面向接手实现的 Agent，只给出总体结构、模块边界与阅读顺序。
> 当前状态：**实现阶段（2026-12-15）**。第 1 步工程骨架、第 2 步账号/群组闭环、在线状态（四种状态、隐身/勿扰、隐藏“语音中”）、账号注销（密码确认、群主前置校验、关联数据清理）、群组禁言（§2.4）、群组举报与处理记录（§2.4）、群组解散预告与本机完整归档（§2.4）、第 2.5 步好友与私聊（含桌面独立私聊窗口、拉黑/举报与管理员处理）、第 4 步语音会话租约（服务端 + 客户端）、第 7 步文字聊天与文件、头像与群组图标、群组消息提醒与未读红点（§2.6）、Android 后台系统通知（§2.6/§2.9）已完成并验证；第 3 步「Agora 语音闭环」进行中：Token 签发、Windows 与 Android 原生 Agora SDK 适配、Android 前台服务与 Discord 风格前端界面已落地，两端均通过测试向量端到端验证到 Agora 返回 110，真实双向通话等待真实 Agora 凭据。
>
> **UI 与交互基线（2026-12-15 用户确认）**：界面布局和操作逻辑尽可能对齐 Discord：最左群组图标栏、频道侧栏、主内容区、右侧成员列表，语音频道下展示语音成员与加入入口，底部语音状态条提供静音/离开等控制。

## 1. 产品一句话

Lume 是一个面向**游戏开黑与朋友日常语音**的桌面/移动端应用：以固定群组和长期语音频道为主入口，提供完整文字聊天、多人语音、Windows 屏幕分享与 Android 观看，并支持不注入游戏的置顶悬浮层。

## 2. 平台策略

| 平台 | 首版角色 |
|---|---|
| Windows | 主端：语音、屏幕分享、悬浮层 |
| Android | 语音 + 观看分享，前台服务保活与后台系统通知 |
| macOS / Linux / iOS | 后续跟进，协议与接口需跨平台 |

## 3. 系统结构

```text
Vue 3 (UI)
  └─ 房间/成员/聊天/分享/悬浮层/设置
         │ Tauri Commands & Events（只走状态，不走媒体数据）
Rust 客户端核心
  ├─ 账号会话、配置、日志
  ├─ 房间状态合并（Cloudflare 事件 + Agora 事件）
  ├─ Agora Token 续签、设备管理、回放确认
  └─ 原生媒体桥
         │ 窄 C ABI
C++ 补充模块（仅 Agora 覆盖不足处）
  └─ 指定窗口采集、系统/应用声音、音频前处理、诊断

Cloudflare 后端
  ├─ 账号、群组、频道、角色与权限
  ├─ 聊天消息、附件、搜索、保留期限清理
  ├─ 一次性入群链接、举报与处理记录
  └─ 本地生成 Agora Token（App Certificate 只存此处）

Agora RTC
  └─ 语音、屏幕分享流、订阅、连接质量
```

## 4. 职责边界（必须遵守）

- 实时音视频帧**不能**经过 Vue 或 Tauri IPC。
- **Agora 负责**真实媒体连接与流；**Cloudflare 负责**身份、权限、业务状态。
- **合并只能发生在 Rust 客户端**，Vue 只消费一份完整房间状态。
- 状态同步：首次或重连给全量快照，平时推增量事件。
- Token 由 Cloudflare 本地生成，1 小时有效、到期前自动续签；续签失败进入“连接异常”。
- C++ 只在验证确认 Agora 有缺口时介入，不重复实现 Agora 已有能力。

## 5. 建议从设计落到代码的模块拆分

- `docs/project-memory.md`：需求与决策的唯一来源，改动前先读。
- 客户端：房间状态机、语音会话、分享会话、聊天、好友/隐私、设备与音频设置、悬浮层、Android 前台服务。
- 服务端：账号与会话、群组与频道、权限与禁言、一次性链接、聊天与附件、搜索与清理、Token 签发。
- 当前工程目录：`src/`（Vue 3 + TS）、`src-tauri/`（Rust + Tauri 2）、`server/`（Cloudflare Worker + D1 后端）、`src-tauri/native/`（C++ 补充模块）、`src-tauri/gen/android/`（纳入版本控制的 Android 工程）、`branding/` 与 `scripts/branding/`（品牌资源与生成脚本）。命令与工具链说明见 `docs/project-memory.md` 第 1 节。

### 第 2 步已落地模块（2026-12-15）

- 前端：`src/App.vue`（会话恢复、群组工作台、语音事件与租约事件处理、Toast）；`src/components/AuthScreen.vue`、`GroupRail.vue`（最左群组图标栏）、`ChannelSidebar.vue`（频道列表、语音参与者、底部语音/用户面板）、`GroupPanel.vue`（主内容区、语音舞台、成员列表与邀请/建群/退出/转让/管理弹窗）、`CreateGroupDialog.vue`、`JoinGroupDialog.vue`、`Modal.vue`、`Icon.vue`；`src/discord.css`（Discord 风格视觉与移动端单列/成员抽屉布局）；`src/lib/api.ts`（全部 Tauri Command 封装、类型与错误归一化）、`src/lib/voice.ts`（语音命令封装）。旧 `GroupSidebar.vue`、`VoiceDock.vue` 已移除。
- 客户端核心：`src-tauri/src/api.rs`（reqwest API 客户端，按平台选择 `LUME_API_BASE`，Android 默认 `http://10.0.2.2:8787`）；`src-tauri/src/commands.rs`（会话持久化到 app data 的 `session.json`、全部命令与语音事件/续签）；`src-tauri/src/agora/{mod.rs,native.rs,android.rs}`（统一事件协议、Windows 与 Android 后端）、`src-tauri/native/{include/lume_agora.h,src/lume_agora.cpp}`（Agora Windows SDK 适配）；`src-tauri/src/lib.rs`（状态注入与命令注册）。
- 后端：`server/src/index.ts`（Worker 路由）、`server/migrations/0001_init.sql`（users/sessions/groups/group_members/channels/invite_links/group_events/bans 等表）、`server/migrations/0002_voice_sessions.sql`（voice_sessions 表）、`server/migrations/0003_chat.sql`（messages 扩展 reply_to_id/expired_at 与游标索引、attachments 表）、`server/migrations/0006_moderation.sql`（group_members.muted_until 与索引）、`server/migrations/0007_reports.sql`（group_reports 与 group_moderation_log 表）、`server/migrations/0008_dissolution.sql`（groups.dissolve_at/dissolve_requested_at/dissolve_revoked 与 voice_history 表）、`server/migrations/0009_media.sql`（users.avatar_key/avatar_updated_at 与 groups.icon_key/icon_updated_at）、`server/migrations/0010_voice_invites.sql`（voice_invites 表）、`server/migrations/0011_dm_safety.sql`（dm_blocks、dm_reports 表与 users.dm_restricted_until/dm_restricted_at）、`server/test/api.test.mjs`（当前 31 步集成测试，含语音会话租约、聊天与附件、保留期限、好友/私聊、在线状态、群组禁言、举报处理记录、解散归档、账号注销、头像/群组图标、跨群组消息通知、好友语音房邀请与私聊拉黑/举报/管理员处理）。
- 约定：API `/api` 前缀；错误体 `{ error: { code, message, ... } }`；群主不能直接退出，必须先转让；被移除成员进入黑名单；每用户最多加入 100 个群组，超限返回最不活跃群组列表；新建/加入群组弹窗中的 `GroupLimitList.vue` 会列出最不活跃的 5 个群组并提供直接「退出群组」按钮，群主需先转让或解散，退出后可重新操作；普通成员与管理员都可生成一次性入群链接。

### 第 2.5 步好友与私聊已落地部分（2026-12-15）

- 后端：`server/migrations/0004_friends_dm.sql`（好友分组、好友关系、好友申请、拒绝记录、私聊会话/消息/已读等表）；`server/src/index.ts` 增加 `/api/friends*`（列表、申请、接受/拒绝/取消、删除、备注名/分组、拒绝记录解除）、`/api/friend-groups`（单层分组 CRUD）、`/api/dms*`（会话列表、消息列表/发送、已读）、`/api/users/search` 与公开资料、账号设置中的好友申请策略/陌生人私聊开关；`server/test/api.test.mjs` 扩展至 22 步并全部通过。
- 客户端核心：`src-tauri/src/api.rs` 增加好友/私聊/用户搜索/公开资料/设置相关方法与类型；`src-tauri/src/commands.rs` 增加对应命令并注册到 `src-tauri/src/lib.rs`；桌面独立私聊窗口命令 `dm_window_open`（async，单例 `dm` 窗口，已存在时发送 `dm-peer-changed` 复用切换会话）、`dm_window_peer`、`dm_window_pin`、`dm_window_close`；`src-tauri/capabilities/default.json` 的 `windows` 增加 `dm` 以允许其 `event.listen`。窗口相关命令保持 `async fn`，避免同步命令在主线程创建 WebView 时死锁。
- 前端：`src/lib/api.ts` 增加好友/私聊/窗口命令封装；`App.vue` 接入好友/私聊视图与事件（好友列表、待处理、添加好友、群组成员“发消息”、移动端内联私聊）；`FriendsSidebar.vue`、`FriendsHome.vue`、`DmChat.vue`、`ProfileDialog.vue`、`CreateGroupDialog.vue`、`Icon.vue`、`discord.css` 新增对应界面；`DmWindow.vue` 为独立私聊窗口根组件，`main.ts` 按 `getCurrentWindow().label` 区分挂载 `App` 或 `DmWindow`，窗口标题“Lume · 私聊”，`DmChat.vue` 的 `windowMode` 提供置顶/关闭按钮并移除对方语音状态标签。桌面端好友列表与群组成员菜单的“发消息”打开独立窗口；移动端与窄屏仍使用主界面内联私聊。
- 验证：`pnpm build`、`cargo test`、服务端 22 步测试通过；Windows 桌面端经 CDP 实测单窗口复用切换会话（好友列表与群组成员入口）、置顶状态、关闭后重开、不显示对方语音状态；Android 端重新构建 debug APK 安装验证。
- 已知限制：悬浮层消息通知入口（含点击打开独立私聊窗口）属于后续步骤；好友语音房邀请已于 2026-12-15 实现（见下）；用户搜索结果与任意他人资料卡均提供「发消息」入口，非好友默认允许陌生人私聊（可在资料设置关闭）；私聊拉黑/举报与管理员处理后台已于 2026-12-15 实现（见下）。

### 私聊拉黑、举报与管理员处理（§2.5，2026-12-15）

- 服务端：`server/migrations/0011_dm_safety.sql` 新增 `dm_blocks`、`dm_reports` 与 `users.dm_restricted_until/dm_restricted_at`；接口 `POST/DELETE /api/dms/:userId/block`、`POST /api/dms/:userId/reports`（分类 `spam/abuse/harassment/other`，必须填写说明，可附带消息）、`GET /api/dm/notices`、`POST /api/dm/notices/:id/read`、`GET /api/admin/dm-reports`、`POST /api/admin/dm-reports/:reportId/resolve`，`GET /api/channels/activity` 增加 `dmNotices`。拉黑后发送返回 403 `dm_blocked`（`blockedByMe/blockedMe`），被管理员限制期间返回 403 `dm_restricted` 并带 `restrictedUntil`；处理动作支持 `warning`/`dismiss`/`restrict_dm`（1 小时/1 天/7 天）；`users.is_admin` 由首个注册用户自动获得；举报只对管理员可见举报人，处理结果通知被举报人。账号注销与私聊清理同步清理新表。
- 客户端：`src/lib/api.ts` 增加类型与接口；`src-tauri/src/api.rs`、`commands.rs`、`lib.rs` 新增拉黑/解除拉黑、举报、处理结果通知（列表/已读）、管理员举报列表/处理及动作标签等命令。`DmChat.vue` 增加安全菜单（拉黑/解除拉黑、举报弹窗、消息级举报、陌生人/拉黑/管理员限制提示、输入和发送禁用）；`AdminModerationDialog.vue` 提供管理员后台（风险关注用户、待处理/已处理举报、警告/限制私聊 1 小时/1 天/7 天/忽略、处理备注）；`ProfileDialog.vue` 在自己的资料设置中提供“打开私聊安全后台”入口；`App.vue` 轮询 `dmNotices` 并在顶部显示处理结果横幅（知道了/关闭），`discord.css` 增加对应样式。
- 验证：服务端集成测试 31 步全部通过；`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测举报提交、拉黑/解除拉黑、管理员后台“限制私聊 1 小时”处理、受限用户横幅与私聊输入禁用、API 403 `dm_restricted`；Android x86_64 模拟器实测受限提示与输入禁用、安全菜单与举报弹窗布局、系统返回键关闭弹窗并停留在私聊。
- 已知限制：Android 后台系统通知已于 2026-12-15 实现（见「Android 后台系统通知」）；管理员后台当前只取最近的待处理/已处理举报，无分页；处理结果横幅“知道了”仅将通知标记已读并隐藏横幅，不会解除管理员限制。

### 第 3 步已落地部分（2026-12-15，进行中）

- `server/src/agora_token.ts`：纯 Web API 的 Agora AccessToken2（Token007）签发，默认授予加入/发布音频/发布视频/发布数据四类权限，TTL 默认 3600 秒、上限 86400 秒；`validateAgoraCredentials` 校验 32 位十六进制 App ID / App Certificate。
- `server/test/agora-token.test.mjs`：与官方 `agora-token` 的 `AccessToken2` 在相同参数下逐字节比对，并用官方库解析、校验签名与权限；`pnpm test:unit`。
- `server/src/index.ts`：`POST /api/channels/:id/token`（需登录且为频道所属群组成员；返回 `{ rtc: { appId, channelName, userAccount, token, issuedAt, expiresAt, ttlSeconds, leaseId, replaced, leftChannelId } }`；未配置或凭据格式错误返回 503 `agora_not_configured`）。频道名直接使用频道 ID，`userAccount` 使用用户 ID。另新增 `GET /api/channels/:id/voice/state?leaseId=...` 与 `POST /api/channels/:id/voice/leave`（body `{ leaseId }`）：租约绑定频道 + 用户 + 当前登录设备会话（`session_hash`），同一设备续签复用 `leaseId`，新登录设备替换旧租约，同账号切换频道自动删除旧频道租约；权限被撤销（退出/被移出群组）后 `voice/state` 返回 403 `voice_revoked`，`expires_at` 过期返回 `{ active: false, reason: "expired" }`。
- Rust：`src-tauri/src/api.rs` 增加 `RtcToken` 与 `create_rtc_token`；`src-tauri/src/commands.rs` 增加 `channel_rtc_token` 并注册到 `src-tauri/src/lib.rs`；前端 `src/lib/api.ts` 增加 `RtcToken` 类型与 `api.channelRtcToken(channelId)`。
- 服务端配置：`AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`（仅存 Cloudflare / 本地 `.dev.vars`），可选 `AGORA_TOKEN_TTL_SECONDS`；`.dev.vars` 不应提交到仓库。当前本地环境没有真实凭据；Windows 侧 SDK 适配已落地（见下），真实凭据下的双向通话验证尚未进行。

### 第 3 步新增（2026-12-15，Windows 适配完成）

- 原生媒体：`scripts/setup-agora-windows.ps1` 下载官方 Agora Native SDK for Windows v4.4.0 并解压到 git 忽略的 `src-tauri/vendor/agora/windows-x64`，复制 `agora_rtc_sdk.dll` 等 5 个核心 DLL 到 `src-tauri/resources/agora/windows-x64`；`src-tauri/tauri.conf.json` 的 `bundle.resources` 将 DLL 随安装包发布。`src-tauri/native/include/lume_agora.h` 定义仅含 C 类型/函数指针的窄 ABI；`src-tauri/native/src/lume_agora.cpp` 动态加载 SDK（不参与链接期导入），创建/加入/离开/静音/续签/音量回调并转换成统一事件；`src-tauri/native/build.rs` 对 SDK 适配层放宽头文件警告（现有 `lume_native.cpp` 仍保持 `/WX`）。
- Rust：`src-tauri/src/agora/{mod.rs,native.rs,android.rs}`（`AgoraEngine`、统一事件类型与各平台后端）、`src-tauri/src/commands.rs`（`VoiceSession`（含 `lease_id` / `replaced` / `left_channel_id`）、`voice_join/voice_leave/voice_set_muted/voice_current`、`voice-event` 事件、后台事件监控线程、Token 到期前自动向 Worker 重新申请并 `renew_token`、后台语音租约监控 `spawn_voice_lease_monitor`（每 5 秒查询 `voice/state`，在 `replaced` / `expired` / `voice_revoked` / `unauthorized` 时清理本地状态并推送 `voiceLeaseEnded` 或 `unauthorized`））；`src-tauri/src/lib.rs` 启动监控线程并注册命令。
- 前端：`src/lib/voice.ts`（语音 command 封装与事件类型，含 `VoiceParticipantView`）、`ChannelSidebar.vue`（频道列表的加入语音/语音中标记、底部语音状态面板：静音/离开/断线提示与音量条，用户面板）、`GroupPanel.vue`（主内容区语音舞台、加入语音入口与成员列表）、`App.vue`（`voice-event` 监听、加入/离开/静音、失败清理与提示，新增 `voiceLeaseEnded` / `unauthorized` 事件处理）。
- 验证：`pnpm build` 通过；`cargo test` 6 项通过；`cargo build` 通过。Agora 冒烟工具 `agora_smoke` 与桌面端联调确认：Cloudflare 生成 Token → Rust 调用 DLL → Agora 返回错误 110（测试向量凭据无效）→ 前端提示“语音令牌失效，请重新加入语音”并清理语音状态；无 Agora 凭据的本地 8787 服务返回 503，界面提示“语音服务尚未配置，请联系管理员”；Discord 改版后的桌面端经 CDP 实测登录/登出、群组界面、邀请弹窗、加入语音失败提示均正常。测试向量凭据仅用于验证失败路径，不代表真实项目可用。
- 已知限制：真实 Agora 凭据缺失，Windows 双向通话、延迟/音质与重连未能验收。

### 第 3 步新增（2026-12-15，Android 适配完成）

- Android 原生：`src-tauri/gen/android/app/build.gradle.kts` 增加 `io.agora.rtc:voice-rtc-basic:4.6.4`；`src-tauri/gen/android/app/src/main/java/com/lume/client/AgoraVoice.kt` 创建 `RtcEngine`（`CHANNEL_PROFILE_LIVE_BROADCASTING`、`AUDIO_SCENARIO_GAME_STREAMING`、广播者角色、发布麦克风）并实现加入/离开/静音/扬声器/续签/事件队列；回调映射为与 Windows 相同的事件码（1 加入、2 重连、3 成员加入、4 成员离开、5 离开、6 错误、7 Token 将过期/请求、8 连接状态、9 本地音频、10 远程音频、11 音量、12 用户信息、13 发布状态）。
- Rust：`src-tauri/src/agora/android.rs` 用 `jni` 0.21 + `ndk-context` 0.1 轮询 Kotlin 事件 JSON 并推入统一队列；通过 `Application.getClassLoader().loadClass("com.lume.client.AgoraVoice")` 获取应用类（避免原生线程 `FindClass` 失败），并将挂起的 Java 异常转成可读错误；`src-tauri/Cargo.toml` 增加 Android 专属 `jni`/`ndk-context` 依赖，`src-tauri/src/bin/agora_smoke.rs` 仅在非 Android 构建；C++ 适配层在无 SDK 的 Android 构建下不执行 `delete handle`。
- 保活与权限：`LumeVoiceService.kt` 为 `microphone` 类型前台服务，语音期间常驻通知、离开时停止；`AgoraVoice.kt` 在 join 时启动、离开/失败时停止。`AndroidManifest.xml` 增加 `RECORD_AUDIO`（已有）、`FOREGROUND_SERVICE`、`FOREGROUND_SERVICE_MICROPHONE`、`POST_NOTIFICATIONS`、`MODIFY_AUDIO_SETTINGS` 等权限与 service 声明；`MainActivity.kt` 一次性请求麦克风与通知权限（Android 13+）。`AuthScreen.vue` 文案更新为“第 3 步 · 语音闭环”。
- 验证：`pnpm tauri android build --debug --apk -t x86_64` 通过（APK `src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk`）；`citro_test` x86_64 模拟器安装登录（测试账号）并点击“加入语音”：签发 Token → Agora Android SDK 初始化 → 返回错误 110 → 前端提示“语音令牌失效，请重新加入语音”，前台服务已停止；Discord 改版后的移动端验证了登录、频道单列切换、成员抽屉、返回按钮，并修复了 Android 三键导航栏覆盖底部区域的问题（`.dc-app`、弹窗底栏与 Toast 均加入底部安全区兜底 48px，已实机验证退出登录 Toast 位于导航栏上方）。Windows 桌面构建与 `cargo test` 6 项仍通过。真实 Agora 凭据缺失，双向通话/音质/延迟/重连与 Android 长时后台保活尚未验证。

### 第 7 步已落地部分（2026-12-15）

- 数据：`server/migrations/0003_chat.sql` 为 `messages` 增加 `reply_to_id`（`REFERENCES messages(id)`）、`expired_at` 与 `idx_messages_channel_cursor`、`idx_messages_reply`，新增 `attachments` 表；`server/wrangler.toml` 增加 R2 绑定 `FILES`（桶 `lume-files`）。
- 服务端 `server/src/index.ts`：`GET /api/config` 返回 `{ messageMaxBytes, messageMaxChars, retentionOptions }`（默认 25 MiB / 4000 字符 / `[30, 90]`，`MESSAGE_MAX_BYTES` 可覆盖）；`GET /api/channels/:id/messages` 支持 `before/after/limit` 游标分页、`q` 关键词（`content LIKE`）、`authorId`、`from/to` 时间范围与 `hasFile` 筛选，返回 `{ messages, hasMore }`（消息 DTO 含 `replyTo` 摘要，过期引用 `expired: true`，附件列表含 `id/fileName/contentType/sizeBytes/url`）；`POST /api/channels/:id/messages` 同时接受 JSON（`content`、`replyToId` 可选）与 `multipart/form-data`（`content` + 多个 `files`，消息与附件合计大小默认上限 25 MiB，0 字节文件拒绝，文本或附件至少一项），群内禁言/权限校验后写入 D1 与 R2；`GET /api/attachments/:id` 按群成员权限从 R2 返回附件；`POST /api/groups/:id/retention`（群主/管理员，body `{ retentionDays: number | null }`，仅允许 30/90/`null`）立即调用 `cleanupGroupMessages` 清理过期消息并写群事件 `retention_changed`；`scheduled` 定时任务遍历设置了保留期限的群组执行清理。`cleanupGroupMessages` 分批 200 条：删除 R2 对象与附件记录、将过期消息 `content` 置空并写 `expired_at`，保留行以支撑引用占位；过期消息不可再被回复（404 `reply_not_found`），`GET /api/groups/:id/events` 过滤过期消息事件。
- 客户端 Rust：`src-tauri/src/api.rs` 新增 `get_app_config`、`set_group_retention`、`list_messages`（`MessageQuery`：`before/after/limit/q/authorId/from/to`）、`send_message`（无附件 JSON，有附件 multipart，用 `MessageDraft` 描述待上传文件）、`download_attachment`；`src-tauri/src/commands.rs` 新增 `AppConfig`、`AttachmentDownload` 以及 `app_config`、`group_set_retention`、`chat_messages`、`chat_send_message`、`chat_download_attachment` 命令（下载经 Tauri 保存对话框写入用户选择路径），并注册到 `src-tauri/src/lib.rs`；`Cargo.toml` 为 reqwest 开启 `multipart`、新增 `base64`。
- 客户端 Vue：`src/components/ChatPanel.vue`（消息列表与按日期分隔、4 秒轮询同步（`after` 游标）、新消息悬浮提示与点击回底、加载更早消息保持滚动位置、搜索面板含关键词/发送者/日期、筛选提示条、回复预览与点击定位、附件待发送列表与上传进度/错误、附件下载、Enter 发送与 Shift+Enter 换行、`expose` 的 `reload`/`refresh`）；`src/components/GroupPanel.vue` 接入 `ChatPanel`（作为主内容滚动区的 `chat` 插槽）、群顶部保留期限入口与弹窗、`CreateGroupDialog.vue` 支持建群时选择保留期限（默认永久）、`src/lib/api.ts` 增加聊天/配置/保留期限命令封装与类型、`Icon.vue` 增加图标、`src/discord.css` 增加聊天与保留期限样式并改为引用 `src/assets/lume-icon.png` 作为群组栏 Logo；`src/discord.css` 移动端单列下聊天视图复用现有布局。
- 验证：`server/test/api.test.mjs` 扩展至 18 步并全部通过（含私聊/权限、回复、附件上传下载、搜索与保留期限、过期引用）；另有专项验证脚本（`.qa/chat-retention-check.mjs`，未入库）覆盖到期清理；`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端经 CDP 实测发送/回复/附件上传下载/搜索/轮询同步与未读提示/历史分页/保留期限切换，移动宽度（390×844）布局正常；Android x86_64 模拟器安装 APK 并实测登录、进入频道查看历史消息、输入并发送文本消息，修复了软键盘弹出时输入区被遮挡的问题（`MainActivity.kt` 在 `android.R.id.content` 上监听 `WindowInsetsCompat.Type.ime()`，按 `max(0, ime.bottom - navigationBars.bottom)` 设置底部 padding，WebView 随键盘缩小且输入区紧贴键盘上方；移动端隐藏“Enter 发送”提示）。
- 已知限制与待确认：单条消息大小上限暂定默认 25 MiB（`MESSAGE_MAX_BYTES` 可覆盖），保留期限默认永久、可选 30/90 天，大小上限数值待用户确认；聊天实时同步当前采用 4 秒轮询 `after` 游标而非 WebSocket；当前系统事件（邀请加入、公开加入、转让群主、角色调整、解散预告/撤销）均已在群组动态与聊天流展示。

### 在线状态（§2.2，2026-12-15）

- 服务端：`server/migrations/0005_presence.sql` 新增 `user_presence`（`status` 取值 `online/idle/dnd/invisible`、`voice_visible`、`last_seen_at`）；`server/src/index.ts` 新增 `GET/PUT /api/auth/presence`（`PUT` 仅接受合法 `status`/`voiceVisible`/`heartbeat`），登录、注册、me 与状态接口都会刷新 `last_seen_at`；`PRESENCE_ONLINE_WINDOW_MS = 5 * 60 * 1000`，超过 5 分钟无心跳对外显示离线；`visiblePresenceStatus` 将隐身映射为离线；群成员、好友列表/搜索与公开资料 DTO 返回 `status`，成员/好友 DTO 的 `inVoice` 仅在对方 `voice_visible` 开启时返回；不暴露所在群组/频道。
- 客户端 Rust：`api.rs` 增加 `PresenceSettings`/`PresenceStatus` 与 `get_presence`、`update_presence`、`presence_heartbeat`；`commands.rs` 新增同名 Tauri 命令并注册在 `lib.rs`；`MeResponse`/`PublicUser`/`Member` 类型携带 presence 与 `inVoice`。
- 前端：新增 `src/components/PresenceMenu.vue`（底部用户面板，弹出在线/空闲/勿扰/隐身与“向他人显示‘语音中’”开关）；`ChannelSidebar.vue`、`FriendsSidebar.vue` 底部用户面板接入；`App.vue` 维护 `presence` 状态、每 60 秒心跳、8 秒好友/当前群详情轮询，状态变更后刷新好友与群详情；`DmWindow.vue` 也维持心跳；`FriendsHome.vue`、`ProfileDialog.vue`、`DmChat.vue`、`GroupPanel.vue` 及侧栏私信行显示状态点与文本（`presenceDot`/`presenceLabel`）；`discord.css` 追加对应样式。
- 验证：`server/test/api.test.mjs` 扩展至 23 步通过；`pnpm build`、`cargo test`（6 项）、`cargo check` 通过；Windows 桌面端经 CDP 实测在线→空闲→隐身切换、语音可见性开关、好友列表显示对方“勿扰”、私聊窗口头部显示对方状态；Android x86_64 模拟器安装 debug APK 实测用户面板状态显示、状态菜单弹出与切换空闲正常。
- 已知限制：勿扰已用于屏蔽群组消息/私聊/好友申请的应用内提醒（见「群组消息提醒与未读红点」）；按设备本地关闭勿扰同步已于 2026-12-15 落地（`PresenceMenu.vue` 的「在此设备关闭勿扰同步」开关，`lume:ignore-dnd-sync`，开启后状态仍同步但本设备照常提醒）；空闲目前为手动状态，无操作超时自动判定未实现；在线超时判定依赖 5 分钟窗口。

### 群组禁言（§2.4，2026-12-15）

- 服务端：`server/migrations/0006_moderation.sql` 为 `group_members` 增加 `muted_until`（毫秒时间戳，空为未禁言）与 `idx_group_members_muted`；`POST /api/groups/:id/members/:userId/mute`（body `{ durationSeconds }`，仅接受数字 3600/86400/604800）与 `DELETE` 同路径解除禁言，要求操作者为群主/管理员且按角色校验（管理员不可禁言群主，群主不可被禁言，管理员只能管理普通成员）；成员 DTO 返回 `mutedUntil`。禁言期间发送消息、申请语音 Token、带租约查询 `voice/state` 均返回 403 `muted`（含 `mutedUntil`）；带租约查询被禁言时同时删除该语音租约。
- 客户端 Rust：`api.rs` 的 `Member.muted_until`、`mute_member` / `unmute_member`；`commands.rs` 与 `lib.rs` 注册 `member_mute` / `member_unmute`；语音租约监控把 `muted` 映射为 `voiceLeaseEnded`（“你已被禁言，语音连接已断开”）。
- 前端：`GroupPanel.vue` 成员状态行展示“禁言中 · 剩余 …”，成员操作菜单提供“禁言 1 小时 / 24 小时 / 7 天”或“解除禁言”，本人被禁言时“加入语音”按钮禁用并显示“禁言中”；`ChatPanel.vue` 在输入区上方显示禁言横幅与剩余时间并禁用附件、输入框和发送；`App.vue` 在进入被禁言状态或禁言到期时弹出私下 Toast 并静默刷新群组详情；`discord.css` 增加对应样式，无悬停设备常显成员操作入口。
- 验证：服务端 24 步集成测试、`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测群主禁言/解除禁言与被禁言成员视图，Android x86_64 模拟器实测成员禁言标记、成员操作菜单、被禁言成员登录提示、语音按钮禁用与输入区禁言提示。
- 已知未完成：角色权限/禁言完整规则见 `docs/project-memory.md` 第 2.4 节；群组解散预告与本机归档已实现，见下一节。

### 群组举报与处理记录（§2.4，2026-12-15）

- 服务端：`server/migrations/0007_reports.sql` 新建 `group_reports`（举报：分类 `spam/abuse/harassment/other`、说明、可选 `message_id`、状态 `open/resolved`、处理决定 `warning/mute/remove/no_action`、处理说明、处理人与时间）与 `group_moderation_log`（动作 `warning/mute/unmute/remove/no_action/note`、备注、禁言时长、操作者、目标与时间）。路由：`POST /api/groups/:id/reports`（`requireMember`，目标不可为自己，`other` 必须填说明，可选 `messageId` 必须属于本群且作者为目标）；`GET /api/groups/:id/moderation`（`requireManager`，返回 `{ reports, log }`，举报含举报人/目标/引用消息摘要）；`POST /api/groups/:id/reports/:reportId/resolve`（`requireManager`，校验角色权限；`mute` 按固定时长 3600/86400/604800 写入 `muted_until` 并返回 `mutedUntil`；`remove` 复用移出成员逻辑并清理黑名单与 open 举报；写日志）；`POST /api/groups/:id/moderation-notes`（`requireManager`，目标不可为自己，写 `note` 日志）。成员的 open 举报在目标被移除/退出时清理，处理时未决举报批量写入 resolved。
- 客户端 Rust：`api.rs` 新增 `ReportCreated`、`GroupModeration`、`GroupReport`、`ModerationLogEntry` 等类型与 `create_report` / `group_moderation` / `resolve_report` / `add_moderation_note`；`commands.rs` 与 `lib.rs` 注册 `member_report` / `group_moderation` / `report_resolve` / `moderation_note`。
- 前端：`ChatPanel.vue` 非本人消息操作区新增“举报”；`GroupPanel.vue` 顶栏群主/管理员显示“处理记录”，成员操作菜单新增“举报”与“添加处理备注”，实现举报弹窗（分类 chips、补充说明）、处理备注弹窗与处理记录宽弹窗（待处理/已处理举报、决定与禁言时长、处理说明、处理日志，含刷新）；`src/lib/api.ts` 增加类型、方法与标签函数；`Icon.vue` 增加 `flag`/`shield`/`note`；`discord.css` 追加举报/处理记录样式及移动端 `.modal-backdrop` 底部安全区（`calc(12px + max(env(safe-area-inset-bottom, 0px), 48px))`）。
- 验证：`server/test/api.test.mjs` 25 步全部通过；`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测成员举报、群主添加处理备注、群主从消息举报成员、处理记录面板、以“禁言 1 小时”处理举报并解除禁言、被禁言成员视图；Android x86_64 模拟器实测成员端举报弹窗提交与群主端处理记录面板/“无需处理”流程。

### 群组解散预告与本机完整归档（§2.4，2026-12-15）

- 服务端：`server/migrations/0008_dissolution.sql` 为 `groups` 增加 `dissolve_at`、`dissolve_requested_at`、`dissolve_revoked`，并新建 `voice_history`（`action` 为 `joined/left/replaced`，随群组删除级联清理），在语音加入/离开/替换时记录历史。路由：`POST /api/groups/:id/dissolve`（仅群主，`{ durationSeconds }` 仅 3600/86400/604800，已排期返回 409 `dissolve_already_scheduled`，写 `dissolve_scheduled` 群事件）、`POST /api/groups/:id/dissolve/cancel`（仅群主；未排期或已撤销过返回 409；撤销后 `dissolve_revoked` 永久为真，可重新排期但不能再撤销，写 `dissolve_revoked` 事件）、`GET /api/groups/:id/archive`（仅群主，返回群组、频道、成员、消息（含已移除成员历史消息与过期占位）、角色记录、系统事件与语音历史的完整清单，供客户端在本机生成归档；服务端不保存归档）。解散预告期间创建邀请、兑换邀请与公开加入返回 409 `group_dissolving`，成员仍可退出。到期后由 `requireMember` 惰性触发 `purgeGroup`（删除 R2 附件并删除 `groups` 行，外键级联清空成员/频道/消息/举报/语音历史）或 `scheduled` 调用 `purgeDueGroups` 清理；`handleGetGroup` 等接口返回 404 `group_not_found`。
- 客户端 Rust：`api.rs` 新增 `schedule_group_dissolve`、`cancel_group_dissolve`、`export_group_archive` 与 `GroupDissolveResult`、`GroupArchive` 等类型；`commands.rs` 与 `lib.rs` 注册 `group_schedule_dissolve`、`group_cancel_dissolve`、`group_archive_export`。`group_archive_export` 请求归档清单后在客户端本机生成目录 `Downloads/Lume-Archive-<群名>-<时间戳>/`（`download_dir` 不可用时回退 app data 目录），写入 `lume-group-archive.json`（`formatVersion`、`exportedAt`、`group`、`channels`、`members`、`messages`、`roleHistory`、`systemEvents`、`voice`）并保存所有附件到 `attachments/`；归档仅保存在本机，群组删除后客户端本地缓存与消息随界面状态清空。
- 前端：`GroupPanel.vue` 顶栏新增“群组”按钮打开群组管理弹窗（仅群主可用），展示当前解散预告倒计时与历史，提供发起解散预告（1 小时/24 小时/7 天，需二次确认勾选）、撤销解散预告、导出完整归档到本机（显示保存路径与附件成功数）并说明本机归档边界；`Group` 类型新增 `dissolveAt/dissolveRevoked/canRevokeDissolve`。群组详情顶部新增解散预告横幅（倒计时、无撤销入口或按权限显示撤销按钮），到期后自动刷新并离开该群组。`ChannelSidebar.vue` 在群名旁显示“待解散”，群组菜单与顶栏“邀请”在预告期间禁用；`App.vue` 在群组到期刷新时切回可用群组或空状态。
- 验证：`server/test/api.test.mjs` 26 步全部通过；`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端经 CDP 实测群主发起 1 小时预告（二次确认、群组事件）、撤销预告并验证仅可撤销一次、重新排期后普通成员视角无撤销按钮、成员随时退出群组、群组管理弹窗导出归档（`lume-group-archive.json` 含消息/系统事件/成员/频道/角色记录/语音历史与 `attachments/`）、倒计时到点后界面自动移除该群组且 D1/R2 清理完成。Android x86_64 模拟器手工复验通过：群组管理弹窗、预告横幅、归档导出（`Android/data/com.lume.client.debug/files/Download/Lume-Archive-<群名>-<时间戳>/`）与撤销预告后群组恢复；并修复 Android 状态栏覆盖页头的问题（`MainActivity.kt` 根布局按 `systemBars()` 设置上/左/右 padding）。已知限制：归档中系统事件保留原始 JSON 载荷，前端文案解码留待后续优化；归档暂不支持在应用内重新导入/回放。

### 账号注销（§2.2，2026-12-15）

- 服务端：`server/src/index.ts` 新增 `POST /api/auth/account/delete`（需登录，body `{ password }`）。密码错误或为空返回 400/403 `invalid_password`；用户仍拥有群组时返回 409 `delete_owned_groups` 并在 `error.groups` 中列出群名，要求先转让或解散；成功后删除该用户的群成员关系、黑名单、入群邀请、语音租约与语音历史、消息与附件（含 R2 对象）、好友关系/分组/申请/拒绝记录/私聊会话与已读、在线状态/角色记录/举报与处理记录、会话及用户行，并利用外键级联兜底。
- 客户端 Rust：`api.rs` 新增 `delete_account` 请求；`commands.rs` / `lib.rs` 注册 `delete_account` 命令，成功时清除 `session.json` 与内存会话态。
- 前端：`src/lib/api.ts` 增加 `deleteAccount` 与错误详情类型；`ProfileDialog.vue` 个人资料抽屉底部新增“注销账号”危险区（说明、展开二次确认、当前密码输入、取消/确认、行内错误）；`App.vue` 监听 `account-deleted` 事件，清理会话并回到登录页，提示“账号已注销，你的数据已从服务器删除”；`discord.css` 追加危险区样式。
- 验证：`server/test/api.test.mjs` 扩展至 27 步全部通过；`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测错误密码/空密码、群主未转让时的群组列表提示、转让后注销成功、旧令牌与旧账号登录均 401、群成员/好友关系清理；Android x86_64 模拟器实测打开个人资料弹窗、滚动展开确认、输入密码注销成功、返回登录页并显示 toast，API 验证登录与旧令牌均 401。

### 头像与群组图标（§2.6，2026-12-15）

- 服务端：`server/migrations/0009_media.sql` 为 `users` 增加 `avatar_key/avatar_updated_at`、为 `groups` 增加 `icon_key/icon_updated_at`。`POST /api/auth/me/avatar`、`DELETE /api/auth/me/avatar` 处理当前用户头像（multipart `file`，仅 PNG/JPEG/WebP，≤2 MB，旧文件从 R2 删除）；`GET /api/users/:id/avatar` 需鉴权返回图片；`GET/POST/DELETE /api/groups/:id/icon` 处理群组图标（群主/管理员可写，成员可读，旧文件删除）。用户/群组/好友/成员/消息/私聊等 DTO 返回对应的 `avatarUpdatedAt`/`iconUpdatedAt` 时间戳，客户端据此失效缓存。
- 客户端 Rust：`api.rs` 增加媒体上传/删除/读取方法；`commands.rs` 与 `lib.rs` 注册 `avatar_upload`、`avatar_delete`、`avatar_get`、`group_icon_upload`、`group_icon_delete`、`group_icon_get`。
- 前端：`src/lib/avatarCache.ts` 按对象 key 缓存 blob URL；`src/components/UserAvatar.vue` 与 `GroupIcon.vue` 统一渲染图片或首字/文字占位，并用于群组栏、频道栏、聊天消息、成员列表、好友/私聊、个人资料与群组管理；`ProfileDialog.vue` 支持更换/移除头像，`GroupPanel.vue` 群组管理弹窗支持更换/移除图标；`discord.css` 增加对应样式并修复移动端私聊窗口显示；`ChatPanel.vue` 补全解散相关系统事件文案。
- 验证：`server/test/api.test.mjs` 扩展至 28 步全部通过；`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测头像上传/移除/非法格式提示、群组图标上传并同步到群组栏与聊天消息；Android x86_64 模拟器实测群组栏、个人资料头像渲染与群组管理图标区布局。

### 群组消息提醒与未读红点（§2.6，2026-12-15）

- 服务端：`GET /api/channels/activity`（`handleChannelActivity`）返回 `messages`（跨群最近消息，带群名/频道名/作者名/附件标记）、`channels`（当前所选群组的频道最新时间与作者，用于未读红点）与 `cursor`；排除本人消息、仅返回成员所在群组、支持 `since`/`limit` 参数校验与游标推进。`server/test/api.test.mjs` 扩展至 29 步。
- Rust：`api.rs` 新增 `ChannelActivityMessage/ChannelActivityChannel/ChannelActivityResponse` 与 `channel_activity(since, limit)`；`commands.rs`/`lib.rs` 注册 `channel_activity` 命令。
- 前端：`src/lib/api.ts` 增加类型与 `channelActivity`；`App.vue` 登录后启动通知会话，每 4 秒轮询（聚焦时立即轮询），维护 `channelLatest`、`channelSeen`（localStorage `lume:channel-seen:<uid>`）、通知游标（`lume:notify-cursor:<uid>`）、DM 最后消息指纹与好友申请集合；`pushNotice` 显示可点击 Toast（标题+摘要，最多 4 条提醒，6.5 秒消失），频道提醒点击跳转对应群组/频道，私聊提醒调用独立私聊窗口入口，好友申请提醒切到待处理页；`ChannelSidebar.vue` 接收 `unreadChannelIds` 并在频道行显示红点；窗口在前台且正在查看的频道/私聊不提醒并标记已看；勿扰状态屏蔽所有提醒但保留未读。
- Windows 系统级通知：接入 `@tauri-apps/plugin-notification`（2.8.1）与 `tauri-plugin-notification`（2.8.1），`src-tauri/src/lib.rs` 注册插件、`src-tauri/capabilities/default.json` 授予 `notification:default`；`App.vue` 的 `setupSystemNotifications()` 在登录后初始化通知权限（仅 Tauri 桌面环境；Android 端后台通知由原生服务实现，见「Android 后台系统通知」），`sendSystemNotification()` 在 `document.hidden || !document.hasFocus()` 时随 `pushNotice` 发送标题/摘要一致的系统通知，`onAction` 恢复并聚焦主窗口；勿扰（含本机忽略勿扰）、前台查看同一频道/私聊不提醒等规则与 Toast 保持一致。Windows 上需通过已安装的 NSIS 应用身份发送，系统通知注册表项 `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\com.lume.client\LastNotificationAddedTime` 可验证送达。
- 验证：`server/test/api.test.mjs` 29 步通过、`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测频道提醒与红点、同群/跨群 Toast 点击跳转并清除红点、正在查看频道不提醒、勿扰屏蔽提醒但保留红点、私聊提醒与好友申请提醒；Android x86_64 模拟器安装 debug APK 实测跨群 Toast 与频道红点正常、Toast 位于底部安全区上方。
- 验证（系统通知）：`pnpm build`、`cargo check`、`cargo test`（6 项）通过，Android x86_64 debug APK 重新构建通过；Windows 安装版（NSIS `Lume_0.1.0_x64-setup.exe`，18.64 MiB）最小化且状态在线时由另一账号发消息，`LastNotificationAddedTime` 更新时间，确认系统通知送达；窗口聚焦时不触发系统通知（时间戳不变），勿扰时最小化也不触发，切回在线并最小化后恢复触发。
- 边界：应用内 Toast、Windows 桌面系统级通知与 Android 后台系统通知（见下）均已支持；悬浮层通知入口与空闲自动判定留待后续。勿扰通知屏蔽与本机忽略勿扰同步均已落地并验证。

### 好友语音房邀请（§2.5，2026-12-15）

- 服务端：新增 `server/migrations/0010_voice_invites.sql`（`voice_invites` 表：id/group_id/channel_id/from_user_id/to_user_id/accepted_at/created_at/expires_at 及索引）与 `handleCreateVoiceInvite` / `handleAcceptVoiceInvite` / `handleDeclineVoiceInvite`；路由 `POST /api/friends/:friendId/voice-invite`（仅好友且邀请者正在该语音频道、10 分钟有效、同好友+频道复用待处理邀请）、`POST /api/voice-invites/:id/accept`（仅被邀请人，校验好友/群成员/禁言/邀请者仍在语音；404 `invite_not_found`、409 `invite_handled`/`inviter_not_in_voice`、410 `invite_expired`、403 `not_friends`）、`DELETE /api/voice-invites/:id`（忽略/删除自己的待处理邀请）；`GET /api/channels/activity` 返回 `voiceInvites`（仅好友关系存在、邀请者仍在语音、被邀请人仍在群且群未解散、未过期未处理且未接受）。修复 `voice_sessions.expires_at` 以秒存储但多个查询用毫秒 `Date.now()` 比较的问题（统一 `Math.floor(now / 1000)`）；`server/test/api.test.mjs` 扩至 30 步通过。
- 客户端：Rust `api.rs`/`commands.rs`/`lib.rs` 新增 `invite_friend_to_voice`、`accept_voice_invite`、`decline_voice_invite` 命令；`src/lib/api.ts` 增加 `VoiceInvite`/`VoiceInviteAccepted` 类型与封装；`ChannelSidebar.vue` 语音面板新增「邀请好友」按钮；新增 `src/components/VoiceInviteDialog.vue`（搜索好友、邀请成功置为「已邀请」）；`App.vue` 顶部 `voice-invite-stack` 展示邀请卡片（邀请人、群组/频道、加入/忽略），接受后调用 `joinVoice` 并在成功后跳转到对应群组频道；`discord.css` 增加弹窗、卡片与移动端样式。
- 验证：`pnpm build`、`cargo check`、`cargo test`（6 项）、`node server/test/api.test.mjs` 30 步通过；Windows 桌面端 CDP 验证收到邀请卡片并忽略（服务端删除）、重新邀请后接受（卡片消失、按既有测试凭据失败 110 提示）、注入当前语音会话状态打开「邀请好友」弹窗并发送邀请（好友收到）；Android x86_64 模拟器安装 debug APK 验证邀请卡片显示、加入与忽略并更新服务端，接受后跳转到对应频道。
- 边界：真实 Agora 凭据仍缺失，接受邀请后的真实语音加入仍会以测试凭据失败（110）提示；Android 端邀请弹窗未单独截图复测（复用 Modal 组件）。

### 本机设置与数据（§2.10，2026-12-15）

- 前端：`ProfileDialog.vue` 自己的资料设置内新增「本机设置与数据」区（`GroupPanel`/`ChannelSidebar`/`FriendsSidebar` 所在视图的底部齿轮均可打开）；「清除本机设置…」展开确认面板，固定清除本地偏好与缓存（`localStorage` 中所有 `lume:` 前缀键，包括勿扰本机同步与未读/通知游标，以及后续回放确认记录；`avatarCache.ts` 的 `clearMediaCache()` 清空头像/图标内存图片缓存），「同时退出登录」默认不勾选，勾选后需二次确认。`App.vue` 新增 `handleClearLocalSettings(logoutAfter)`：清理 `lume:*` 键与 `clearMediaCache()`、重置 `ignoreDndSync`；未退出登录时 Toast 后 `window.location.reload()`，勾选退出登录时调用现有 `logout()`。保留云端文字消息/附件，不删除用户主动保存的文件。
- 验证：`pnpm build`、`cargo test`（6 项）、`node server/test/api.test.mjs` 30 步通过；Windows 桌面端 CDP 实测清除后仍登录且勿扰本机开关被清除、文字消息保留；勾选退出登录后先出现二次确认、取消勾选复位确认态、再次确认后退出到登录页且本地 `lume:` 键为空，重新登录后历史消息仍在；Android x86_64 模拟器安装 debug APK 实测本机设置面板布局与清除后仍登录。
- 群组系统事件展示补全（2026-12-15）：`ChatPanel.vue` 的 `systemText` 与 `GroupPanel.vue` 的 `eventViews` 补齐 `ownership_transfer` 与 `member_role` 中文文案；未知类型或 JSON 内容回退为「群组设置发生了变更」，修复聊天流与群组动态直接显示 `member_role` / `ownership_transfer` 原始字符串的问题；桌面端 CDP 验证通过。
- 边界：当前本地偏好仅有勿扰本机同步与未读/通知游标，回放确认（§2.7）尚未实现；附件下载为临时 Blob（不落盘），悬浮层通知入口、录音/截图等仍待后续。

### Android 硬件返回键与通知权限边界（2026-12-15）

- 返回键：`src/lib/backGuard.ts` 提供 `registerBackDismiss(close)` / `dismissTopBack()`；`Modal.vue`、`ProfileDialog.vue`、`FriendsHome.vue`（好友分组弹窗）在挂载时注册关闭回调并在卸载时释放。`App.vue` 挂载时设置 `window.__lumeHandleBack = handleHardwareBack`（卸载时删除）：先调用 `dismissTopBack()` 关闭顶层弹窗；若当前为移动端 `mobileView === "chat"` 则切回 `mobileView = "channels"` 并返回 `true`；其余情况返回 `false` 交回原生退出。
- 原生：`MainActivity.kt` 在 `onCreate` 注册 `OnBackPressedCallback`，通过递归查找到的 `WebView.evaluateJavascript` 调用 `window.__lumeHandleBack()`，返回字符串 `true` 时拦截返回键，否则调用 `finish()`。
- 权限：Android 暂不提供系统级通知的旧边界已于 2026-12-15 随「Android 后台系统通知」实现调整——`AndroidManifest.xml` 重新加入 `POST_NOTIFICATIONS` 并增加 `FOREGROUND_SERVICE_DATA_SYNC` 与 `LumeNotificationService` 声明，`MainActivity.kt` 启动时请求麦克风与通知权限（Android 13+）；Windows 系统级通知不受影响。
- 验证：`pnpm build` 与 Android x86_64 debug APK 通过；模拟器实测群组管理弹窗、个人资料弹窗返回关闭且应用存活；聊天视图返回频道/好友列表；根页面返回退出应用；根页面返回后进程退出。

### Android 后台系统通知（§2.6/§2.9，2026-12-15）

- 原生：新增 `LumeNotificationService.kt`（`dataSync` 前台服务，常驻通知 id 1002 与消息通知 id 2100+；每 5 秒读取 `session.json`/`lume-notify.json`，轮询 `/api/channels/activity`、`/api/dms`、`/api/friends`、`/api/auth/presence`，按游标/基线去重后发送频道、私聊、好友申请、语音邀请与管理通知；勿扰时按 `ignoreDnd` 决定是否提醒；通知附带 `lume_target_type`/`lume_group_id`/`lume_channel_id`/`lume_peer_id` extra 供点击跳转）。`LumeVoiceService.kt` 前台通知显示群组名与频道名并复用 `ic_stat_lume`；`AgoraVoice.kt` 增加 `updateForeground`；`MainActivity.kt` 的 `onNewIntent`/`handleIntent` 将通知点击转成 `window.__lumeNativeOpen(JSON)`、语音通知操作转成 `window.__lumeNativeVoiceAction(...)`，`onPause` 启动服务、`onResume` 停止服务并取消消息通知；`AndroidManifest.xml` 恢复 `POST_NOTIFICATIONS`、增加 `FOREGROUND_SERVICE_DATA_SYNC` 与新服务声明。
- Rust：`commands.rs` 新增 `background_notify_sync(ignore_dnd, cursor)` 原子写入 app data 的 `lume-notify.json`；`voice_join` 增加可选 `groupName`，语音加入/静音/离开时同步更新前台通知；`native.rs`/`android.rs` 的 `AgoraEngine` 增加 `update_foreground`；`lib.rs` 注册新命令。
- 前端：`src/lib/api.ts` 增加 `backgroundNotifySync`；`src/lib/voice.ts` 传递 `groupName`；`App.vue` 启动/恢复通知会话时同步后台通知配置，Android 回前台/进后台时重置基线（`resetBackgroundBaselines`/`prepareAndroidResume`）避免重复 Toast；`isWindowActive()` 在 Android 改用 `visibilityState === "visible"`（规避 WebView 未触摸时 `hasFocus()===false` 导致正在查看频道仍弹提醒），`isViewingChannel()` 在移动端要求 `mobileView === "chat"`；`handleNativeOpen`/`handleNativeVoiceAction` 处理原生跳转与语音通知操作。
- 验证：`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Android x86_64 模拟器实测后台频道/私聊/好友申请/语音邀请通知、点击通知跳转到对应频道/私聊/待处理页且不重复 Toast、勿扰屏蔽与忽略勿扰、前台查看频道/私聊不提醒、非查看页面 Toast、通知权限请求与语音通知静音/离开操作。
- 边界：后台轮询 `/api/auth/presence` 会刷新 `last_seen_at`，服务存活期间账号显示在线/勿扰；`dataSync` 前台服务在 Android 14+ 受系统 6 小时限制；从最近任务划掉应用不会停止常驻通知服务（需通过通知或应用内退出登录停止）；真实 Agora 凭据下的后台语音持续通话未验证。

## 6. 实现前必须先读

1. `docs/project-memory.md` 第 2 节（已确认产品决策）。
2. `docs/project-memory.md` 第 3 节（架构与职责边界）。
3. `docs/project-memory.md` 第 4 节（待验证项）。
4. `docs/project-memory.md` 第 5 节（逐项验证顺序）。

## 7. 第一件事

**Android 后台系统通知**（§2.6/§2.9，2026-12-15）已完成并在 Android x86_64 模拟器验证：原生前台服务轮询频道/私聊/好友申请/语音邀请/管理通知、通知点击跳转、勿扰与本机忽略勿扰、前台查看不提醒与回前台基线去重、语音前台通知显示群组/频道与静音/离开操作；**Android 硬件返回键与通知权限清理**保持通过（通知权限边界已随后台通知调整，见上）；**Windows 系统级通知**（§2.6 最小化/未聚焦时通过 Tauri 通知插件发送系统通知、点击恢复主窗口、沿用勿扰与正在查看不提醒规则）已完成并在 Windows 安装版验证；**本机设置与数据**（§2.10 清除本机偏好与内存图片缓存、保留文字消息与附件、不删除用户主动保存文件，退出登录需二次确认）已在 Windows 桌面端与 Android 模拟器验证；此前完成的**好友语音房邀请**（§2.5 邀请/接受/忽略接口、活动接口 `voiceInvites`、语音面板入口、邀请弹窗与顶部邀请卡片）、**群组消息提醒与未读红点**（§2.6）、**头像与群组图标**（§2.6）、**账号注销**（§2.2）、**群组解散预告与本机完整归档**（§2.4）保持通过。下一步按第 5 节顺序继续：第 2.4 剩余实时主持能力（语音内移出、服务器静音、共享权限、录制规则等，需结合真实 Agora 凭据）；第 3 步仍受真实 Agora App ID 与 App Certificate 阻塞，凭据到位后验证 Windows↔Android 同频道双向通话、延迟/音质与掉线重连，以及 Android 后台保活与真实语音会话中的租约替换/权限撤销推送；不依赖 Agora 的候选改进：入群上限与“最不活跃群组”提示（§2.3）已在 `GroupLimitList.vue` 补齐并完成桌面端验证，按设备本地关闭勿扰同步也已在 `PresenceMenu.vue` 补齐；随后推进第 5 步屏幕分享闭环、§2.7 录音/设备/回放确认、§2.8 悬浮层通知入口与空闲自动判定（Android 后台通知已补齐）。

第 3 步需要真实的 Agora App ID 与 App Certificate（用于 Cloudflare 本地签发 Token）。当前工程与文档中未提供凭据，开始前需由用户提供或确认测试项目；不要用占位凭据假装完成语音验证。
