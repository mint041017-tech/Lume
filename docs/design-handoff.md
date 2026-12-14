# Lume 设计概览与实现交接

> 完整决策见 `docs/project-memory.md`。本文面向接手实现的 Agent，只给出总体结构、模块边界与阅读顺序。
> 当前状态：**实现阶段（2026-12-15）**。第 1 步工程骨架与第 2 步账号/群组闭环已完成并验证；第 3 步「Agora 语音闭环」进行中：Token 签发、Windows 原生 Agora SDK 适配与前端语音界面已落地并通过测试向量端到端验证，真实双向通话等待真实 Agora 凭据，Android 语音 SDK 尚未接入。

## 1. 产品一句话

Lume 是一个面向**游戏开黑与朋友日常语音**的桌面/移动端应用：以固定群组和长期语音频道为主入口，提供完整文字聊天、多人语音、Windows 屏幕分享与 Android 观看，并支持不注入游戏的置顶悬浮层。

## 2. 平台策略

| 平台 | 首版角色 |
|---|---|
| Windows | 主端：语音、屏幕分享、悬浮层 |
| Android | 语音 + 观看分享，前台服务保活 |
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

- 前端：`src/App.vue`（会话恢复、群组工作台、Toast）；`src/components/AuthScreen.vue`、`GroupSidebar.vue`、`GroupPanel.vue`、`CreateGroupDialog.vue`、`JoinGroupDialog.vue`、`Modal.vue`、`VoiceDock.vue`；`src/lib/api.ts`（全部 Tauri Command 封装、类型与错误归一化）、`src/lib/voice.ts`（语音命令封装）。
- 客户端核心：`src-tauri/src/api.rs`（reqwest API 客户端，按平台选择 `LUME_API_BASE`，Android 默认 `http://10.0.2.2:8787`）；`src-tauri/src/commands.rs`（会话持久化到 app data 的 `session.json`、全部命令与语音事件/续签）；`src-tauri/src/agora.rs`、`src-tauri/native/{include/lume_agora.h,src/lume_agora.cpp}`（Agora Windows SDK 适配）；`src-tauri/src/lib.rs`（状态注入与命令注册）。
- 后端：`server/src/index.ts`（Worker 路由）、`server/migrations/0001_init.sql`（users/sessions/groups/group_members/channels/invite_links/group_events/bans 等表）、`server/test/api.test.mjs`（13 步集成测试）。
- 约定：API `/api` 前缀；错误体 `{ error: { code, message, ... } }`；群主不能直接退出，必须先转让；被移除成员进入黑名单；每用户最多加入 100 个群组，超限返回最不活跃群组列表；普通成员与管理员都可生成一次性入群链接。

### 第 3 步已落地部分（2026-12-15，进行中）

- `server/src/agora_token.ts`：纯 Web API 的 Agora AccessToken2（Token007）签发，默认授予加入/发布音频/发布视频/发布数据四类权限，TTL 默认 3600 秒、上限 86400 秒；`validateAgoraCredentials` 校验 32 位十六进制 App ID / App Certificate。
- `server/test/agora-token.test.mjs`：与官方 `agora-token` 的 `AccessToken2` 在相同参数下逐字节比对，并用官方库解析、校验签名与权限；`pnpm test:unit`。
- `server/src/index.ts`：`POST /api/channels/:id/token`（需登录且为频道所属群组成员；返回 `{ rtc: { appId, channelName, userAccount, token, issuedAt, expiresAt, ttlSeconds } }`；未配置或凭据格式错误返回 503 `agora_not_configured`）。频道名直接使用频道 ID，`userAccount` 使用用户 ID。
- Rust：`src-tauri/src/api.rs` 增加 `RtcToken` 与 `create_rtc_token`；`src-tauri/src/commands.rs` 增加 `channel_rtc_token` 并注册到 `src-tauri/src/lib.rs`；前端 `src/lib/api.ts` 增加 `RtcToken` 类型与 `api.channelRtcToken(channelId)`。
- 服务端配置：`AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`（仅存 Cloudflare / 本地 `.dev.vars`），可选 `AGORA_TOKEN_TTL_SECONDS`；`.dev.vars` 不应提交到仓库。当前本地环境没有真实凭据；Windows 侧 SDK 适配已落地（见下），真实凭据下的双向通话验证尚未进行。

### 第 3 步新增（2026-12-15，Windows 适配完成）

- 原生媒体：`scripts/setup-agora-windows.ps1` 下载官方 Agora Native SDK for Windows v4.4.0 并解压到 git 忽略的 `src-tauri/vendor/agora/windows-x64`，复制 `agora_rtc_sdk.dll` 等 5 个核心 DLL 到 `src-tauri/resources/agora/windows-x64`；`src-tauri/tauri.conf.json` 的 `bundle.resources` 将 DLL 随安装包发布。`src-tauri/native/include/lume_agora.h` 定义仅含 C 类型/函数指针的窄 ABI；`src-tauri/native/src/lume_agora.cpp` 动态加载 SDK（不参与链接期导入），创建/加入/离开/静音/续签/音量回调并转换成统一事件；`src-tauri/native/build.rs` 对 SDK 适配层放宽头文件警告（现有 `lume_native.cpp` 仍保持 `/WX`）。
- Rust：`src-tauri/src/agora.rs`（`AgoraEngine`、事件类型、运行时 DLL 路径候选与 `agora_smoke` 可执行文件）、`src-tauri/src/commands.rs`（`VoiceSession`、`voice_join/voice_leave/voice_set_muted/voice_current`、`voice-event` 事件、后台事件监控线程、Token 到期前自动向 Worker 重新申请并 `renew_token`）；`src-tauri/src/lib.rs` 启动监控线程并注册命令。
- 前端：`src/lib/voice.ts`（语音 command 封装与事件类型）、`src/components/VoiceDock.vue`（状态、成员、音量与静音/离开操作）、`App.vue`（`voice-event` 监听、加入/离开/静音、失败清理与提示）、`GroupPanel.vue`（频道行“加入语音/语音中”入口）。
- 验证：`pnpm build` 通过；`cargo test` 5 项通过；`cargo build` 通过。Agora 冒烟工具 `agora_smoke` 与桌面端联调确认：Cloudflare 生成 Token → Rust 调用 DLL → Agora 返回错误 110（测试向量凭据无效）→ 前端提示“语音令牌失效，请重新加入语音”并清理语音状态；无 Agora 凭据的本地 8787 服务返回 503，界面提示“语音服务尚未配置，请联系管理员”。测试向量凭据仅用于验证失败路径，不代表真实项目可用。
- 已知限制：真实 Agora 凭据缺失，Windows 双向通话、延迟/音质与重连未能验收；Android 端尚未接入 Agora SDK（仍只有骨架）。

## 6. 实现前必须先读

1. `docs/project-memory.md` 第 2 节（已确认产品决策）。
2. `docs/project-memory.md` 第 3 节（架构与职责边界）。
3. `docs/project-memory.md` 第 4 节（待验证项）。
4. `docs/project-memory.md` 第 5 节（逐项验证顺序）。

## 7. 第一件事

第 2 步**账号与群组闭环**已完成，第 3 步 Windows 侧已接入 Agora SDK 并完成失败路径端到端验证。下一步按第 5 节顺序继续第 3 步：需要真实的 Agora App ID 与 App Certificate 验证 Windows 双向通话、延迟/音质与掉线重连，并补齐 Android Agora 语音接入。

第 3 步需要真实的 Agora App ID 与 App Certificate（用于 Cloudflare 本地签发 Token）。当前工程与文档中未提供凭据，开始前需由用户提供或确认测试项目；不要用占位凭据假装完成语音验证。
