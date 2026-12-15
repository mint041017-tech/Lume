# Lume 项目记忆

> 这是持续更新的项目上下文，不是最终需求规格。实现前必须区分“已确认”和“待验证/待决策”。
> 本文件由 2026-12-15 的一轮逐项产品设计讨论整理而成。后续 Agent 应继续维护它。

## 1. 项目基线（已确认）

- 应用名称：**Lume**。
- 功能参考：KOOK 的语音与屏幕分享，但产品范围已明显扩展为“群组 + 完整文字聊天 + 语音 + 屏幕分享”。
- 技术栈：**Rust、C++、Tauri 2、Vue 3**。
- 持续记忆：后续会话/Agent 开始工作前阅读本文件与根目录 `AGENTS.md`，有重大决策时更新并追加变更记录。
- 当前阶段：**实现阶段**。2026-12-15 已创建工程并完成第 5 节第 1 步（工程骨架）、第 2 步（账号与群组闭环）、第 2.2 节在线状态（四种状态、隐身/勿扰、隐藏“语音中”、好友与成员列表状态展示，服务端 + 客户端 + 桌面/Android 验证）、第 2.2 节账号注销（密码确认、群主前置校验、关联数据清理，服务端 + 客户端 + 桌面/Android 验证）、第 2.5 节好友与私聊（服务端 + 客户端 + 桌面独立私聊窗口）、第 2.5 节私聊拉黑/举报与管理员处理（服务端 + 客户端 + 桌面/Android 验证）、第 2.4 节群组禁言（服务端 + 客户端 + 桌面/Android 验证）、第 2.4 节群组举报与处理记录（服务端 + 客户端 + 桌面/Android 验证）、第 2.4 节群组解散预告与本机完整归档（服务端 + 客户端 + 桌面/Android 验证）、第 4 步的语音会话租约（服务端 + 客户端 + 测试）、第 7 步的文字聊天与文件（服务端 + 客户端 + 测试）与第 2.6 节头像与群组图标（用户头像与群组图标上传/移除、2 MB 图片限制与本地缓存，服务端 + 客户端 + 桌面/Android 验证）、第 2.6 节 Windows 系统级通知（最小化/未聚焦时通过 Tauri 通知插件发送，点击恢复主窗口；桌面验证，Android 后台通知待后续）、第 2.10 节本机设置与数据（清除本机设置默认保留登录、清除本地偏好与内存图片缓存，同时退出登录需二次确认；桌面/Android 验证）；第 3 步（Agora 语音闭环）进行中：Token 签发、Windows 与 Android 原生 Agora SDK 接入、Android 前台服务、前端 Discord 风格界面与语音入口均已落地，Windows 与 Android 端到端链路均已用测试向量凭据验证到 Agora 加入并正确暴露 110 无效 Token；真实双向通话仍待真实的 Agora App ID / App Certificate。
- 工程结构（2026-12-15 落地）：
  - 根目录：Vue 3 + TypeScript + Vite 前端（`src/`、`src/assets/`、`public/`、`index.html`）。
  - `src-tauri/`：Rust 客户端核心、Tauri 2 配置；`src-tauri/native/`：C++ 补充模块及 Agora Windows SDK 的薄 C ABI 适配层（`build.rs` 用 MSVC `cl` 编译为静态库并链接，`/utf-8` 保证源文件中文注释在 CP936 下可编译）。
  - `src-tauri/gen/android/`：Tauri 生成的 Android 工程，**纳入版本控制**（仅忽略 `gen/schemas/`）。
  - `branding/`：Logo 原图与透明/浅色/图标资源；`scripts/branding/build_brand_assets.py` 为可复现的品牌资产生成脚本；应用图标用 `pnpm tauri icon branding/lume-icon-1024.png` 生成。
  - `.cargo/config.toml`：本机网络环境使用 rsproxy 稀疏索引替代 crates.io。
- 常用命令（Windows 本机已验证）：`pnpm dev`、`pnpm build`、`pnpm tauri dev`、`pnpm tauri build`、`cargo test --manifest-path src-tauri/Cargo.toml`、`pnpm tauri android build --debug --apk --target x86_64`。Android 构建需设置 `ANDROID_HOME`、`NDK_HOME`、`JAVA_HOME`（本机：`C:/Android/Sdk`、`ndk/28.2.13676358`、Microsoft JDK 17）并已 `rustup target add x86_64-linux-android`。
- 第 1 步验收结论（2026-12-15）：Windows `cargo test` 3 项通过、debug 构建可运行并通过 Rust↔C++ 自检（校验和 `0x37AB5EE6` 一致）；Android debug APK 在 `x86_64` 模拟器（AVD `folia_m0`，1080×2400）安装、启动、渲染并通过同一自检，安全区（状态栏/导航栏）适配完成。
- 第 2 步验收结论（2026-12-15）：新增 Cloudflare Worker + D1 后端（`server/`），提供注册/登录/登出/me、群组创建（默认「大厅」频道）、频道创建、一次性入群链接生成与兑换、公开群组搜索与直接加入、退出群组（群主须先转让）、成员移除与黑名单、角色调整；本地 `wrangler dev`（8787）+ `server/test/api.test.mjs` 集成测试全部通过（加入第 4 步语音租约后共 14 步，后续随功能扩展至 29 步）。Rust 客户端 `api.rs` / `commands.rs` 接入全部命令并持久化会话；前端完成登录/注册、群组侧栏、群组详情、建群/建频道、邀请/公开搜索加入、成员角色管理、退出与转让，`pnpm build` 通过。Windows 桌面端实操验证：注册、登录、建群（私密/公开）、建频道、生成与使用一次性邀请链接、公开群搜索加入、成员设为管理员、转让群主、退出群组、会话恢复与登出均正常；界面按 880px/460px 断点适配移动宽度。
- 第 2.5 步好友与私聊进展（2026-12-15）：后端新增 `server/migrations/0004_friends_dm.sql`（friend_groups/friendships/friend_requests/friend_rejections/dm_conversations/dm_messages/dm_read_states 等表）与好友/私聊接口（`/api/friends*`、`/api/friend-groups`、`/api/dms*`、用户搜索与公开资料、好友申请策略与拒绝/解除、备注名/分组、陌生人私聊开关、仅好友显示已读），`server/test/api.test.mjs` 扩展至 22 步全部通过；Rust `api.rs` / `commands.rs` 与前端 `src/lib/api.ts` 接入全部好友/私聊命令。前端（`App.vue`、`FriendsSidebar.vue`、`FriendsHome.vue`、`DmChat.vue`、`ProfileDialog.vue`、`CreateGroupDialog.vue`、`discord.css`）实现好友/待处理/添加好友主视图、好友分组与备注、资料卡、陌生人提示、私聊消息轮询与已读、移动端私聊内联视图；移动端单列为既定适配（Android 模拟器实测好友列表/申请/添加好友入口、私聊发送）。桌面端按 §2.5 实现独立私聊窗口：`src-tauri/src/commands.rs` 的 `dm_window_open` / `dm_window_peer` / `dm_window_pin` / `dm_window_close`（`dm` 窗口单例复用，向已存在窗口发 `dm-peer-changed`，可置顶与关闭；`src-tauri/capabilities/default.json` 授权 `dm` 窗口事件监听）、`src/DmWindow.vue`（`main.ts` 按窗口 label 挂载）与 `DmChat.vue` 的 `windowMode`（头部置顶/关闭按钮，移除语音状态标签）。好友列表“发消息”与群组成员菜单“发消息”均走窗口入口，移动端仍走内联视图。后续补齐：好友语音房邀请已实现（见第 30 条）；用户搜索结果与他人资料卡均可打开「发消息」入口，非好友默认允许陌生人私聊（可在资料设置关闭）；私聊拉黑、举报与管理员处理后台已实现（见变更记录）；悬浮层消息通知入口属于后续步骤。
- 第 3 步进展（2026-12-15）：Windows 端接入官方 Agora RTC SDK v4.4.0（`scripts/setup-agora-windows.ps1` 下载并解压到 git 忽略的 `src-tauri/vendor/agora/windows-x64`，并复制 5 个核心 DLL 到 `src-tauri/resources/agora/windows-x64`）；C++ 适配层 `src-tauri/native/src/lume_agora.cpp` 通过窄 C ABI（`include/lume_agora.h`）封装 Agora 的 C++ 接口，动态加载 `agora_rtc_sdk.dll`（`LoadLibraryExW` + `GetProcAddress`，不参与链接期导入，`IRtcEngine::release` 通过导出名 `?release@IRtcEngine@rtc@agora@@SAX_N@Z` 调用），媒体逻辑全部由 Agora 承担——C++ 只做 C++ SDK 到 C ABI 的薄适配，不扩展 Agora 能力；Rust `src-tauri/src/agora/{mod.rs,native.rs}` 封装引擎并映射事件，`commands.rs` 提供 `voice_join` / `voice_leave` / `voice_set_muted` / `voice_current` 命令与 `voice-event` 推送（含 Token 到期自动续签）；`src/lib/voice.ts` 封装语音命令与事件类型（旧 `VoiceDock.vue`、`GroupSidebar.vue` 已在 Discord 改版中移除，语音状态与操作移至 `ChannelSidebar.vue` / `GroupPanel.vue`）。Android 端通过 `io.agora.rtc:voice-rtc-basic:4.6.4` 接入官方语音 SDK：Kotlin 桥接类 `src-tauri/gen/android/app/src/main/java/com/lume/client/AgoraVoice.kt` 创建/加入/离开/静音/续签 RtcEngine 并把回调转成同一套事件码，Rust `src-tauri/src/agora/android.rs` 经 JNI（`ndk_context` + `jni`，通过 Application ClassLoader 解析桥接类，事件用 JSON 队列轮询）驱动它；`LumeVoiceService.kt` 在语音期间以 `microphone` 前台服务保活并显示常驻通知，离开/失败时停止；Manifest 增加麦克风/通知/前台服务权限，`MainActivity.kt` 请求麦克风与通知权限（Android 13+）。`pnpm build`、`cargo test`（6 项）、`cargo build` 通过；Android `pnpm tauri android build --debug --apk -t x86_64` 通过并在 `x86_64` 模拟器安装登录验证：输入 App ID、登录、加入语音 → 签发 Token → Agora SDK 返回 110 → 前端提示“语音令牌失效，请重新加入语音”且前台服务已停止。Windows 实操验证：使用测试向量凭据（非真实项目）走通 Cloudflare Token → Rust → Agora DLL → 加入 → 事件回传 → 前端清理流程，Agora 返回 110 无效 Token，前端提示“语音令牌失效，请重新加入语音”；无凭据服务返回 503 时提示“语音服务尚未配置，请联系管理员”。因无真实 Agora 凭据，真实双向通话/音质/延迟与重连尚未验证。
- 在线状态（§2.2，2026-12-15）：服务端新增 `server/migrations/0005_presence.sql` 的 `user_presence` 表（status = online/idle/dnd/invisible、voice_visible、last_seen_at）与 `GET/PUT /api/auth/presence`（`PUT` 支持 `heartbeat` 标记）；`last_seen_at` 超过 5 分钟视为离线，隐身对他人表现为离线，`voiceVisible=false` 时好友/成员/资料卡不显示 `inVoice`“语音中”（仍显示在线）；登录/注册/me 接口也会刷新 presence；`server/test/api.test.mjs` 扩展至 23 步全部通过。Rust `api.rs` / `commands.rs` 新增 `get_presence`、`update_presence`、`presence_heartbeat` 命令并在 `lib.rs` 注册，会话恢复后立即启动并每 60 秒心跳，进入/离开/失败清理语音时同步刷新；前端新增 `PresenceMenu.vue`（底部用户面板弹出在线/空闲/勿扰/隐身与“向他人显示‘语音中’”开关），`App.vue`、`DmWindow.vue`、`ChannelSidebar.vue`、`FriendsSidebar.vue`、`FriendsHome.vue`、`ProfileDialog.vue`、`DmChat.vue`、`GroupPanel.vue` 展示好友/成员/私聊对方在线状态点与文本，好友列表与成员列表的“语音中”受 `voiceVisible` 控制且不显示所在群组/频道。验证：`pnpm build`、`cargo test`（6 项）、`cargo check` 通过；Windows 桌面端 CDP 实测状态切换、隐身、语音可见性开关、好友列表显示对方“勿扰”、私聊窗口头部显示对方状态；Android x86_64 模拟器安装 debug APK 实测状态面板弹出与切换空闲正常。勿扰状态的通知屏蔽已随后续群组消息提醒系统实现并验证（见下）；按设备本地关闭勿扰同步已于 2026-12-15 补齐（`PresenceMenu.vue` 开关 + `App.vue` 推送判断读取 `lume:ignore-dnd-sync`，详见变更记录）；空闲自动判定（无操作超时）暂未实现，目前为空闲仅手动设置。
- 群组禁言（§2.4，2026-12-15）：服务端新增 `server/migrations/0006_moderation.sql`（`group_members.muted_until` 毫秒时间戳及索引），`POST/DELETE /api/groups/:id/members/:userId/mute` 由群主/管理员按固定时长 1 小时/24 小时/7 天禁言与解除；普通成员无权、管理员不可禁言群主、群主不可被禁言，群主可管理普通成员与管理员、管理员只能管理普通成员。禁言覆盖文字与语音：发消息返回 403 `muted`（`error.mutedUntil`）、申请 Token 返回 403 `muted`、带 `leaseId` 查询 `voice/state` 返回 403 `muted` 并清除该语音租约；成员 DTO 返回 `mutedUntil`。Rust `api.rs` / `commands.rs` 新增 `member_mute` / `member_unmute` 命令并在 `lib.rs` 注册，语音租约监控把 `muted` 错误映射为语音终止并提示“你已被禁言，语音连接已断开”；前端 `GroupPanel.vue` 成员状态行显示禁言剩余、成员菜单提供禁言 1 小时/24 小时/7 天或解除禁言，并在本人被禁言时禁用“加入语音”（显示“禁言中”）；`ChatPanel.vue` 底部显示禁言提示并禁用附件/输入/发送；`App.vue` 在禁言生效或到期时弹出私下提示并刷新详情。验证：`server/test/api.test.mjs` 扩展至 24 步全部通过；`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测群主禁言/解除禁言、被禁言成员禁言横幅与输入/语音入口禁用；Android x86_64 模拟器实测成员列表禁言标记与成员菜单（解除禁言）、被禁言成员登录提示与语音/输入禁用。修复了成员状态行溢出导致禁言标记被截断的问题，并在无悬停设备上常显成员操作入口。群组解散预告与本机归档已实现，见下一条。
- 群组举报与处理记录（§2.4，2026-12-15）：新增 `server/migrations/0007_reports.sql`（`group_reports` 与 `group_moderation_log` 表）与服务端接口：普通成员可 `POST /api/groups/:id/reports` 举报非本人成员（分类 `spam/abuse/harassment/other`，可选被举报消息 `messageId` 与说明，`other` 必须填说明）；群主/管理员可 `GET /api/groups/:id/moderation` 查看举报与处理日志、`POST /api/groups/:id/reports/:reportId/resolve` 作出处理决定（`warning/mute/remove/no_action`；`mute` 需固定时长 `durationSeconds` 3600/86400/604800，复用禁言权限校验并写处理日志，目标被移除时清理相关 open 举报）、`POST /api/groups/:id/moderation-notes` 添加处理备注。举报仅对有管理权限的成员可见举报人，被举报者不可见；处理/备注/禁言/解除禁言均写入 `group_moderation_log`。Rust `api.rs` / `commands.rs` 新增 `member_report`、`group_moderation`、`report_resolve`、`moderation_note` 并在 `lib.rs` 注册；前端 `ChatPanel.vue` 消息操作新增“举报”，`GroupPanel.vue` 顶栏“处理记录”按钮与举报弹窗、处理备注弹窗、处理记录宽弹窗（待处理/已处理举报、处理决定与禁言时长、处理说明、处理日志），`src/lib/api.ts` 增加对应接口与分类/决定/动作标签，`Icon.vue` 增加 flag/shield/note 图标，`discord.css` 追加举报与处理记录样式。验证：`server/test/api.test.mjs` 扩展至 25 步全部通过；`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测普通成员举报（弹窗、提交、Toast、无“处理记录”入口）、群主添加处理备注、群主在成员消息上举报、处理记录面板刷新、选择“禁言 1 小时”处理举报并解除禁言、普通成员被禁言后的横幅/输入与语音入口禁用；Android x86_64 模拟器实测成员端举报弹窗与提交、群主端处理记录宽弹窗布局与“无需处理”处理流程；期间修复移动端弹窗底部被系统导航栏遮挡的问题（`discord.css` 移动断点 `.modal-backdrop` 底部留出 `max(env(safe-area-inset-bottom), 48px)`）。
- 群组解散预告与本机完整归档（§2.4，2026-12-15）：新增 `server/migrations/0008_dissolution.sql`（`groups.dissolve_at` / `dissolve_requested_at` / `dissolve_revoked` 与 `voice_history` 表，记录 joined/left/replaced）；服务端新增 `POST /api/groups/:id/dissolve`（仅群主，时长 1h/24h/7d，已排期时 409 `dissolve_already_scheduled`，写入 `dissolve_scheduled` 群事件）、`POST /api/groups/:id/dissolve/cancel`（仅群主，只能撤销一次；撤销后 `dissolve_revoked` 永久为真，可重新排期但无法再次撤销，写入 `dissolve_revoked` 事件）、`GET /api/groups/:id/archive`（仅群主；返回群组信息、频道、成员、消息与附件元数据、角色变更记录 `roleHistory`、系统事件与 `voice_history`，供客户端生成归档）。到期后 `requireMember` 惰性清理或 `scheduled` 定时任务清理（`purgeDueGroups`）：删除 R2 附件并删除群组行（依赖外键级联清理成员/频道/消息/举报/语音历史），群组接口返回 404；解散预告期间禁止创建邀请、兑换邀请与公开加入（409 `group_dissolving`），成员仍可随时退出。Rust `api.rs` / `commands.rs` / `lib.rs` 新增 `group_schedule_dissolve`、`group_cancel_dissolve`、`group_archive_export`（归档落盘到本机 `Downloads/Lume-Archive-<群名>-<时间戳>/lume-group-archive.json` 与 `attachments/`，写入 `download_dir`，不可用时回退 app data 目录）；前端 `GroupPanel.vue` 顶栏“群组”按钮打开群组管理弹窗（发起解散预告需勾选二次确认、撤销预告、导出完整归档并显示保存路径）、解散横幅含倒计时与到期自动刷新并退出群组视图、`ChannelSidebar.vue` 显示“待解散”且邀请入口禁用，`src/lib/api.ts` 新增对应接口。验证：`server/test/api.test.mjs` 扩展至 26 步全部通过；`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测群主排期/撤销/再次排期、普通成员预览无撤销入口、成员退出群组、群组管理弹窗导出归档（清单含消息、系统事件、成员、频道、角色记录、语音历史）、到期自动从界面移除并在 D1 与 R2 清理完毕；Android x86_64 模拟器手工复验通过：群组管理弹窗、预告横幅与倒计时、本机归档导出到 `Android/data/com.lume.client.debug/files/Download/Lume-Archive-<群名>-<时间戳>/`（含 `lume-group-archive.json` 与 `attachments/`）、撤销预告后群组恢复正常且邀请入口恢复；同时修复 Android edge-to-edge 下状态栏覆盖页头的问题（`MainActivity.kt` 根布局按 `WindowInsetsCompat.Type.systemBars()` 设置上/左/右 padding，底部仍只补足 IME 高出系统栏的部分）。
- 账号注销（§2.2，2026-12-15）：服务端新增 `POST /api/auth/account/delete`（需登录，body `{ password }`）：校验当前密码（错误 403 `invalid_password`），群主仍有未解散群组时返回 409 `delete_owned_groups`（`error.groups` 列出群名），成功时清理该用户的群成员关系/黑名单/邀请、语音租约与历史、消息/附件（R2 对象同步删除）、好友关系/分组/申请/拒绝记录/私聊会话/已读、在线状态/角色记录/举报与处理记录、会话与账号行（`users` 删除由外键级联兜底）；响应成功并清除本地会话。Rust `api.rs` / `commands.rs` / `lib.rs` 新增 `delete_account` 命令（删除成功后清空本地 `session.json` 与会话态）。前端 `src/lib/api.ts` 新增接口与类型；`ProfileDialog.vue` 抽屉新增“注销账号”危险区（说明、展开二次确认、输入当前密码、取消/确认按钮、错误提示），`App.vue` 监听 `account-deleted` 并清理会话/本地状态回到登录页并提示“账号已注销，你的数据已从服务器删除”，`discord.css` 追加样式。验证：`server/test/api.test.mjs` 扩展至 27 步全部通过；`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测个人资料弹窗输入错误/空密码提示、群主前置校验列出群组、转让群主后注销成功并回到登录页、旧令牌与旧账号登录均 401、群成员/好友数据清理；Android x86_64 模拟器实测登录被测账号、资料弹窗滚到底部展开确认、输入密码注销成功回到登录页并弹出 toast，API 验证登录与旧令牌均 401。
- 群组消息提醒与未读红点（§2.6，2026-12-15）：服务端新增 `GET /api/channels/activity`（`handleChannelActivity`，返回当前用户所在各群组的最近消息 `messages`、当前所选群组各频道最新时间 `channels` 与游标 `cursor`；仅成员可见、排除本人消息、支持 `since`/`limit` 校验与游标推进），`server/test/api.test.mjs` 扩展至 29 步全部通过（跨群组消息通知：游标、成员隔离、本人消息排除与参数校验）。Rust `api.rs`/`commands.rs`/`lib.rs` 新增 `channel_activity` 命令；前端 `src/lib/api.ts` 增加类型与 `channelActivity` 接口；`App.vue` 登录后每 4 秒轮询活动（窗口重新聚焦时立即轮询），`ChannelSidebar.vue` 接收 `unreadChannelIds` 显示频道未读红点；localStorage 以用户维度保存 `lume:notify-cursor:<uid>` 与 `lume:channel-seen:<uid>`；窗口位于前台且正在查看的频道/私聊不提醒并立即标记已看；跨群组频道消息、私聊消息、好友申请以可点击 Toast 提醒（标题 + 摘要，最多同时 4 条提醒，6.5 秒后消失），点击频道提醒跳转对应群组与频道、私聊提醒调用桌面独立私聊窗口入口、好友申请提醒切到待处理列表；勿扰状态屏蔽所有提醒但保留未读红点，窗口失焦或查看其他频道时的新消息会弹提醒并显示红点。验证：`pnpm build`、`cargo test`（6 项）、`node server/test/api.test.mjs` 29 步通过；Windows 桌面端 CDP 实测频道提醒与红点、点击提醒（同群与跨群）跳转并清除红点、正在查看频道不提醒、勿扰屏蔽提醒但保留红点、私聊提醒与好友申请提醒；Android x86_64 模拟器安装 debug APK 实测跨群提醒与频道红点正常、Toast 显示在底部安全区上方。已知边界：应用内 Toast、Windows 桌面系统级通知与 Android 后台系统通知均已支持（见下），悬浮层通知入口与空闲自动判定仍待后续。
- 好友语音房邀请（§2.5，2026-12-15）：新增 `server/migrations/0010_voice_invites.sql`（`voice_invites` 表：id/group_id/channel_id/from_user_id/to_user_id/accepted_at/created_at/expires_at 及索引）；服务端新增 `POST /api/friends/:friendId/voice-invite`（`handleCreateVoiceInvite`，仅好友且邀请者必须正在该语音频道、10 分钟有效，同好友+频道复用未处理的邀请，跨群可邀请且接受后客户端加入新语音时自动离开旧语音）、`POST /api/voice-invites/:inviteId/accept`（`handleAcceptVoiceInvite`，仅被邀请人可接受，校验好友关系、群成员、禁言与邀请者仍在语音，错误码含 404 `invite_not_found`、409 `invite_handled`/`inviter_not_in_voice`、410 `invite_expired`、403 `not_friends`）与 `DELETE /api/voice-invites/:inviteId`（`handleDeclineVoiceInvite`，忽略/删除自己的待处理邀请）；`GET /api/channels/activity` 增加 `voiceInvites`（仅返回好友关系存在、邀请者仍在语音、被邀请人仍在群且群未解散、未过期未处理且未接受的邀请）。修复 `voice_sessions.expires_at` 以秒存储但多个查询用毫秒 `Date.now()` 比较导致好友 `inVoice` 永远为 false、邀请校验错误的问题（统一 `Math.floor(now / 1000)`）。Rust `api.rs`/`commands.rs`/`lib.rs` 新增 `invite_friend_to_voice`、`accept_voice_invite`、`decline_voice_invite` 命令；前端 `ChannelSidebar.vue` 语音面板新增「邀请好友」按钮，`VoiceInviteDialog.vue` 提供好友搜索与邀请（已邀请后置灰），`App.vue` 顶部显示邀请通知卡片（邀请人、群组与频道、加入/忽略）、接受后调用 `joinVoice` 并跳转到对应群组频道，`src/lib/api.ts` 增加类型与封装，`discord.css` 增加弹窗/卡片/移动端样式。验证：`server/test/api.test.mjs` 扩展至 30 步全部通过；`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测收到邀请卡片并点「忽略」移除且服务端已删除、重新邀请后点「加入」被接受且卡片消失（Agora 无真实凭据时按既有失败 110 提示）、注入当前语音会话状态（服务端真实租约）打开「邀请好友」弹窗并成功邀请好友（列表变为「已邀请」且好友收到邀请）；Android x86_64 模拟器安装 debug APK 实测邀请通知卡片显示，「加入」与「忽略」均正确调用服务端并移除卡片，接受后跳转到对应频道/群组（语音连接同样因测试凭据提示失败）。Android 端邀请弹窗仅复用 Modal 组件、未单独截图复测。
- 本机设置与数据（§2.10，2026-12-15）：`ProfileDialog.vue` 自己的资料设置中新增「本机设置与数据」区（群组/好友侧栏底部均有「个人资料与隐私设置」齿轮入口），点击「清除本机设置…」展开确认面板：固定清除全部本地偏好与缓存（`localStorage` 中所有 `lume:` 前缀键，含勿扰本机同步、未读与通知游标及后续回放确认等本机偏好；`avatarCache.ts` 新增 `clearMediaCache()` 清空头像/图标等内存图片缓存；临时附件下载 Blob 本就不落盘），不删除服务器上的文字消息/附件，不删除用户主动保存到本机的文件（录音、截图、归档等）；「同时退出登录」默认不勾选，勾选后须点击「再次确认并退出登录」二次确认才会清除 `session.json` 登录会话；未勾选退出登录时清除后短暂 Toast 并刷新页面以应用干净偏好。`App.vue` 新增 `handleClearLocalSettings(logoutAfter)` 负责清理 `lume:*` 键、调用 `clearMediaCache()`、重置 `ignoreDndSync`，选择退出时复用 `logout()`。验证：`pnpm build`、`cargo test`（6 项）、`node server/test/api.test.mjs` 30 步通过；Windows 桌面端 CDP 实测默认不勾选退出登录清除后仍登录、`lume:ignore-dnd-sync` 被清除、文字消息保留；勾选退出登录后未二次确认前不退出、取消勾选会复位二次确认、再次确认后退出到登录页且本地 `lume:` 键为空，重新登录后历史消息仍在；Android x86_64 模拟器安装 debug APK 实测弹窗布局、清除按钮、清除并刷新后仍保持登录且本地偏好被清空。已知边界：现有本地偏好仅勿扰同步与未读/通知游标，回放确认等尚未实现；悬浮层、录音/回放、屏幕分享等仍待后续。
- 群组系统事件展示补全（2026-12-15）：`ChatPanel.vue` 的 `systemText` 与 `GroupPanel.vue` 的 `eventViews` 补齐 `ownership_transfer`（「A 将群主转让给 B，自己成为管理员」）与 `member_role`（「A 将 B 设为管理员/成员」）的中文文案；未知系统事件类型与 JSON 内容回退为「群组设置发生了变更」，不再把 `member_role` / `ownership_transfer` 等原始类型字符串或 JSON 直接显示在聊天流与群组动态中。验证：`pnpm build` 通过；Windows 桌面端 CDP 通过 API 触发角色调整与群主来回转让后，群组动态与 `#大厅` 聊天流中的系统消息均显示为完整中文描述，无原始类型字符串。
- Windows 系统级通知（§2.6，2026-12-15）：接入 Tauri 通知插件（`@tauri-apps/plugin-notification` 2.8.1、`tauri-plugin-notification` 2.8.1），`src-tauri/src/lib.rs` 初始化插件、`src-tauri/capabilities/default.json` 授予 `notification:default`；`App.vue` 增加 `setupSystemNotifications` / `sendSystemNotification`，登录后初始化系统通知，窗口失焦或最小化（`document.hidden || !document.hasFocus()`）且未被勿扰/本机忽略勿扰屏蔽时，`pushNotice` 在应用内 Toast 之外同步发送系统通知（标题与摘要一致，点击系统通知恢复/聚焦主窗口）；窗口在前台或正在查看对应频道/私聊时仍不提醒。Android 端后台系统通知已于 2026-12-15 以原生前台服务轮询实现（`LumeNotificationService` + `MainActivity` 通知点击跳转，见下），WebView 退后台后仍可收到频道/私聊/好友申请/语音邀请/管理通知提醒。验证：`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows NSIS 安装包（`Lume_0.1.0_x64-setup.exe`，18.64 MiB）静默安装启动后，登录账号并最小化窗口，由另一账号向频道发送消息，Windows 通知注册表项 `HKCU\Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\com.lume.client\LastNotificationAddedTime` 随消息到达更新时间，确认系统通知已交由 Windows 通知中心；焦点在主窗口时发送消息不触发系统通知（时间戳不变），勿扰时最小化也不触发；切回在线并最小化后再次触发；直接调用通知插件同样成功；前端改动后 Android x86_64 debug APK 重新构建通过。已知边界：悬浮层通知入口仍待后续；系统通知仅在应用进程存活时发送。
- Android 硬件返回键与权限清理（2026-12-15）：新增 `src/lib/backGuard.ts`（`registerBackDismiss` / `dismissTopBack`），`Modal.vue`、`ProfileDialog.vue`、`FriendsHome.vue`（好友分组弹窗）注册返回键关闭；`App.vue` 暴露 `window.__lumeHandleBack()`：优先关闭顶层弹窗，否则在移动端聊天视图返回频道/好友列表，在列表根返回 `false` 交给原生退出应用。`MainActivity.kt` 增加 `OnBackPressedCallback`，通过 `webView.evaluateJavascript` 调用 `window.__lumeHandleBack()`，仅当返回 `true` 时拦截，否则 `finish()`；同时移除 `AndroidManifest.xml` 的 `POST_NOTIFICATIONS` 权限与启动时通知权限请求（该边界已于 2026-12-15 随 Android 后台系统通知实现调整：重新加入 `POST_NOTIFICATIONS` 与前台服务通知声明，见下；`RECORD_AUDIO` 保留）。验证：`pnpm build`、Android x86_64 debug APK 构建通过并在模拟器实测弹窗→返回关闭、聊天视图→返回频道列表、频道列表→返回桌面、个人资料弹窗→返回关闭且应用保持前台、根页面返回后进程退出；无 Rust/服务端改动。

## 2. 已确认的产品决策

### 2.1 定位与平台

- 核心场景：**游戏开黑（A）+ 朋友日常语音（B）**。
- 目标平台最终为 Windows、macOS、Linux、Android、iOS，但**首发仅 Windows + Android**，其余平台后续跟进，协议与媒体接口需从一开始保持跨平台。
- Android 首版能力：**语音 + 观看屏幕分享**，不发起屏幕分享。
- Windows 是主要分享端。
- 产品矛盾取舍：优先低延迟、低资源占用、长期挂机体验；不做成完整社区平台。
- 不做动态/Feed（后续再评估），不做独立云盘。
- **UI 与交互基线**：界面布局与操作逻辑尽可能对齐 Discord（2026-12-15 用户确认）：左侧群组栏 + 频道栏 + 主内容区 + 右侧成员列表；语音频道下的成员/加入入口、底部语音状态条与静音/离开控制、频道点击即加入语音等交互均以 Discord 为参照，同时保留 Lume 已有产品决策（如加入语音无需通话确认、不设麦位等）。

### 2.2 账号与身份

- **必须注册账号**才能使用，无访客模式。
- 账号级同步：私聊消息与已读状态实时同步到所有登录设备。
- 状态模型：**在线 / 空闲 / 勿扰 / 隐身**四种。
  - 隐身只隐藏自己的状态，仍可查看他人状态与“语音中”。
  - 勿扰屏蔽所有通知（消息、好友申请、语音邀请），但通知**保留**在消息和申请列表中，仅不提醒。
  - 勿扰在所有设备间同步，但每台设备可在本地关闭该同步。（2026-12-15 已实现：`PresenceMenu.vue` 增加「在此设备关闭勿扰同步」开关，保存在设备本地 `lume:ignore-dnd-sync`；开启后账号仍保持并同步勿扰状态，但本设备照常弹出应用内消息与好友申请提醒；关闭开关恢复勿扰屏蔽）
- 可对好友或所有人**隐藏“语音中”状态**；隐藏后仍显示在线。
- 注销账号：**删除账号及全部消息**；注销前必须先转让或解散其拥有的所有群组。

### 2.3 群组与频道

- 三种进入语音的入口最终都要支持：**固定群组（主入口）、私密房间、好友直达**。
- 首版受众是**几人到几十人的小型朋友圈**；不做大型社区的身份组体系。
- 群组区分**公开/私密**：默认私密；公开后名称和简介可被搜索，结果显示名称、简介、成员数（不显示语音状态）。
- 公开群组被搜索到可**直接加入**，也可直接进入其语音（视同入群）。
- 私密群组仅能通过**一次性入群链接**加入，链接使用后自动成为群组成员。
- 所有群组成员都可创建一次性入群链接；链接被使用时在频道内发送系统消息。
- 用户入群上限：**合理上限（如 100 个）**；达到上限时提示并列出最不活跃的群组，由用户自行退出后加入。（2026-12-15 已补齐客户端交互：`GroupLimitList.vue` 在新建/加入群组弹窗中列出最不活跃的 5 个群组并可直接「退出群组」，群主需先转让或解散；退出成功后可重新创建或加入；默认上限 100 个，`MAX_GROUPS_PER_USER` 可覆盖）
- 活跃度判定：以**用户在该群组的最近发言活动**为参照。
- **频道概念统一**：每个频道同时具备文字与语音能力，文字常驻、语音按需开启。
- 频道内布局：桌面端**左右分栏**（左文字、右成员与分享状态）；Android 另做窄屏方案。
- 未加入语音时仍显示完整成员列表与分享状态，并提供“加入语音”按钮；但**必须先加入语音才能观看分享**。
- 成员列表**按角色分组**，异常状态不影响分组。
- 不做麦位/分区，所有进入语音频道的人都能按当前发言模式说话。
- 同一时间**只能在一个语音频道**；进入新频道自动离开当前频道。
- 可以切换群组界面而不影响语音；在新群组点击加入语音时自动断开原语音并提示。

### 2.4 角色与权限

- 角色：群主、管理员、普通成员。
- 群主与管理员都可移除成员；被移除者进入**黑名单**，黑名单期间无法重新加入，且**看不到该群组**。
- 普通成员可**举报**，举报只发给本群组群主与管理员，形成组内处理记录。
- 举报记录保留到问题被处理、被举报成员被移除或群组解散；群主与管理员可见举报人，被举报者看不到举报人。
- 群主与管理员可添加处理备注与处理决定（警告、禁言、移除、无需处理）。
- **禁言**：覆盖群组所有频道的文字与语音，按**固定时长**（如 1h/24h/7d）到期自动解除；生效时立即移出语音并禁止重新加入；到期后**私下通知**本人。
- **服务端静音**与禁言是两套独立机制：服务端静音只作用于当前语音会话，离开或语音结束即失效。
- 实时主持能力（管理员）：踢出语音、服务端静音、管理分享权限、转移频道、锁定频道、全体静音、指定发言人、录音（录音规则见 2.7）。
- 群组所有权转让：**群主单方面指定即生效**，新群主收到通知；原群主自动成为管理员。
- 群主必须转让群组才能在保留群组的情况下退出；不允许群组无主。
- 解散群组：群主可随时解散，需**二次确认 + 解散预告**；预告时长由群主设定（如 1h/24h/7d）。预告期间群组正常使用，成员可随时退出；预告**仅可撤销一次**。
- 解散时群主可选择导出**完整归档**（`2.8`）。

### 2.5 好友与私聊

- **双向好友**，需对方同意。
- 好友交互：私聊、查看在线状态、语音房邀请；不做一对一通话。
- 好友支持**备注名**与**单层自定义分组**（仅自己可见，不支持嵌套/共享）。
- 好友申请显示申请人**公开资料**（昵称、头像、简介、公开群组）。
- 被拒后可再次申请，**间隔由接收方隐私设置决定**（如 1 天 / 7 天 / 永久拒绝）。
- 被拒时申请人只看到“被拒绝”，不显示原因；接收方可保留拒绝记录并解除限制，解除后需对方重新申请。
- 删除好友单方面生效；双方各自保留私聊历史；删除后仍可发送私聊消息。
- 非好友之间允许发起私聊；是否接受陌生人私聊由接收方设置，**默认打开**。
- 陌生人私聊**直接进入私聊列表并发出通知**，显示“陌生人”标识；成为好友后标识才消失。
- 私聊已读状态**仅在双方是好友时显示**；删除好友后立即停止同步，按非好友处理。
- 好友列表/成员列表只显示“语音中”，不显示所在群组和频道。
- 私聊窗口：频道内可直接发起私聊，打开**独立窗口**；**只支持一个私聊窗口**，切换会话复用；可手动置顶；不显示对方语音状态；关闭后从好友列表/消息入口重新打开；不刻意干预游戏焦点。
- 点击悬浮层消息通知**直接打开独立私聊窗口**（不在悬浮层内展开小视图或回复框）。
- 好友关系独立于群组，退出/解散群组不解除好友关系。

### 2.6 聊天与文件

- 固定群组需要**完整文字聊天**：回复、引用、搜索、文件、通知、历史同步。
- 消息保留期限**按群组设置**（如 30 天 / 90 天 / 永久）；到期清理同时清除正文、搜索结果与引用，被引用处显示“消息已过期”；附件随消息一起清理。
- 文件范围：**聊天附件 + 头像 + 群组图标**，不做独立云盘。
- 不做群组总存储配额；**只限制单条消息大小**，界面只展示该上限。
- 消息分页：**游标分页**，按位置向前加载历史。
- 已读：**频道消息不记录已读**，只显示是否有新消息；私聊记录已读（见 2.5）。
- 搜索：**仅当前频道**；支持关键字、发送者、时间范围筛选。
- 群组解散时的完整归档由群主选择是否导出，包含文字消息、附件、频道结构、成员列表、角色记录与语音频道历史状态；**只在群主本机生成**，服务端不存储。
- 群组删除后，成员本地缓存一并清除，不保留任何记录。

### 2.7 语音

- 发言方式：**默认语音检测**，可切换按键发言；有灵敏度调节、音频阈值反馈。
- 进入频道时沿用上次的静音状态、设备选择与发言模式。
- 弱网下的音频处理**交给 Agora 策略**，客户端只采集与展示状态，不自行排队重发。
- 网络恢复后**不补偿语音与事件**，只显示“已重新连接”，状态以服务端当前状态为准。
- 断线重连后**分享与观看都需要手动恢复**。
- 重连策略：率先**自动重连**，递增重试总时长约 1 分钟；失败后提示并回到语音外；**不提供一键重连**，用户需自行重新进入频道加入。
- 重连失败后界面落点：**回到群组首页并给出失败提示**；提示文案**只显示“语音连接失败”**，不区分原因、不给建议操作。
- 重连期间麦克风暂停采集，分享暂停/停止，恢复后由用户手动恢复。
- 断开语音后在群组内仍可继续文字聊天；退出群组才解除成员关系。
- 录音：**任何成员都可本地录音**，只存本机、服务端不保存；房间内显示录音状态，仅对已加入语音的成员可见；**只录混合音轨**；格式为 **MP3/AAC 等有损压缩**；异常中断不保留，只保留正常结束的文件；保存到应用默认目录并提供打开入口；录音者离开语音时自动停止并保存；成员进出与分享开始/结束不中断录音、不插入标记。
- 音乐模式：**只用于声音（麦克风/音乐源）**，不分享屏幕；音乐模式下**禁止分享声音**，只能分享画面，需分享声音要先退出音乐模式；切换音乐模式不影响正在进行的分享与录音。
- 回放确认：首次使用某个麦克风设备需**听完自己的录音回放并确认**后才能发言；同一设备只做一次，结果**只存本机并绑定设备**；属于本机应用级设置，同一电脑所有 Lume 账号共用；清除本机设置时包含回放确认记录。
- 设备变化时**必须停在设备选择界面**等待确认；未确认不加入语音；提供“无麦克风收听”选项，纯收听模式可随时选麦克风切换为可发言。

### 2.8 屏幕分享

- Windows 分享支持**系统声音与指定应用声音**，两者都要支持。
- **默认开启系统声音**，指定应用声音为高级选项；整屏与单窗口分享都默认带系统声音；确认弹窗需提示系统声音可能包含其他应用声音。
- 多人可同时分享；观看端默认聚焦一路，可切换分享者，可进入多路画廊；**多路观看最多同时 2 路**（主画面 + 副画面），其余通过列表切换；Android 默认只看主画面。
- 首次进入语音的路径：**开始分享前显示确认弹窗**，明确来源、声音与观看者范围。
- 分享者可在分享中切换来源，但**需观看者知情/确认**。
- **暂停分享**与**停止分享**是两个独立按钮；暂停无时限，只暂停画面，麦克风与频道语音继续；暂停期间观看端显示“已暂停分享”状态页，不保留旧画面；暂停期间可调整声音来源与音量，改声音来源需重新确认弹窗；恢复沿用原来源与设置、不再弹窗。
- 分享停止后观看端**回到语音界面并提示“分享已结束”**；被暂停的分享不自动切到别人，由观看者手动切换。
- 全屏时只显示画面，鼠标移动显示控制条；控制条含退出全屏、切换分享者、调整画质、截图；鼠标静止几秒隐藏。
- 观看画面**保持原始比例、留黑边**；双击或滚轮放大、可拖动、一键恢复；放大状态在新帧到达时保持；切换分享者时重置为适应窗口。
- 技术指标（实际分辨率、帧率、码率）**始终显示**在画面角落；鼠标移到画面上时更明显。
- 每个分享画面只显示**分享者名称**；平时显示开头部分并在末尾省略，**鼠标悬停显示完整名称，不滚动**。
- 观看者**可自行降低画质**（清晰/流畅/仅关注语音）；分享传输档位统一，不按观看者分别下发。
- 分享者共享时，悬浮层**包含在分享画面中**；应用不做敏感内容识别或遮挡，由分享者用“暂停分享”自行控制。
- 截图：**分享者可设置是否允许观看者截图，默认允许**；关闭后观看端静默隐藏入口，不显示提示。执行方式：Android 用系统禁止截图标志；**Windows 仅做窗口级保护尝试，明确为尽力而为**，不承诺阻止第三方录屏。
- 截图保存到**系统图片目录**，格式 **JPEG**，附带分享者名称、群组与频道、时间。
- 悬浮层：**用户加入语音后才出现**，任何桌面程序运行时都显示（不限游戏）；退出语音后**立即消失**；默认位于**屏幕左侧中部到左下区域**；可拖动并记住位置；显示当前语音的群组和频道（即使界面在别的群组）；显示成员状态（按角色分组、连接异常仍在主列表）；显示小预览与暂停/停止分享；显示**当前语音频道**的消息通知（发送者昵称 + 摘要，超时消失），点击直接打开独立私聊窗口。
- 全屏观看时消息通知短暂显示；点击在浮层内直接回复，画面继续播放；发送后浮层保持打开，需手动关闭；Esc 退出全屏，主窗口保持原样。
- 悬浮层不做进程注入式覆盖，只做系统置顶窗口，优先窗口化/无边框游戏。

### 2.9 Android 平台

- 离开界面后语音继续：使用**前台服务**保持语音，通知栏显示当前语音状态。
- 前台通知操作：**静音开关、离开语音、返回 Lume**；标题显示“已静音/正在发言”；显示群组名与频道名。
- 来电：**自动静音并暂停播放**其他成员语音；通话结束后恢复播放，但**麦克风保持静音**，需用户重新开启。

### 2.10 本机设置与数据

- 清除本机设置：默认勾选全部本地偏好（含回放确认），默认**不**勾选退出登录；退出登录需二次确认；**保留文字消息，清除图片与附件缓存**；**不删除**录音、截图等用户主动保存的文件。

## 3. 技术架构（已确认）

- 客户端：Vue 3（UI）→ Tauri 2 / Rust（业务编排、房间状态、Token 续签、设备与配置、日志）→ 原生媒体层。
- **Agora RTC SDK 是核心媒体引擎**（语音、屏幕分享、观看），Windows 与 Android 均直接集成。
- **C++ 只承担 Agora 覆盖不足的补充能力**（特定窗口采集、系统/应用声音处理、必要音频前处理、性能诊断）。
- Windows 的 Agora 官方 SDK 只提供 C++ 接口，`src-tauri/native/` 中的 Agora 适配层仅把 C++ SDK 封装为窄 C ABI 供 Rust 调用，不实现或替代任何 Agora 媒体能力；Android 通过 Kotlin 桥接类 + JNI 调用官方 Java SDK，两端共用 Rust 的统一事件协议。
- 实时音视频帧不经过 Vue 或 Tauri IPC。
- 后端全部部署在 **Cloudflare**：API、账号、聊天、文件、信令、房间状态。
- **Agora Token 由 Cloudflare 后端本地生成**（不调用 Agora 签发接口，延迟最短）；App Certificate 仅存 Cloudflare。
- Token 有效期 **1 小时，到期前自动续签**；续签由 Agora SDK 到期回调触发，Rust 客户端向 Cloudflare 请求新 Token 并经原生接口更新；续签失败进入“连接异常”。
- Token 绑定**同一设备会话**，但允许该设备在有效期内反复加入/重连；多设备同时加入语音由“新设备替换旧设备”规则处理，不依赖 Token。

### 房间状态合并

- **Cloudflare**：成员身份、角色与权限、禁言、服务器静音、链接、分享者业务登记。
- **Agora**：真实媒体连接、发布/订阅、连接质量。
- **Rust 客户端负责统一合并两者事件**，向 Vue 输出一份完整房间状态（并非 Vue 或 Cloudflare 合并）。
- 同步方式：**首次连接给完整快照，之后只推增量事件**（重连时重新全量拉取）。
- 当 Agora 显示掉线：先标记“连接异常”，**最多约 1 分钟**；重连失败后从成员列表移除；异常成员仍留在主列表。
- 群组可表示无固定人数上限，由服务端实时资源接纳；容量不足时拒绝、排队或降级（降级只在服务端资源紧张时发生，客户端只展示）。

## 4. 待验证（技术验证项）

- Agora Windows：整屏/窗口分享、系统声音、**指定应用声音**、与麦克风混音不产生回声、多路分享与只订阅一路、30/60fps 能力。
- Agora Android：观看多路流的稳定性、前台服务保活、来电音频焦点、禁止截图标志。
- Cloudflare + Agora 的实际网络路径与加入语音延迟。
- C++ 补充模块的职责是否真的必要。

## 5. 验证与实现顺序（已确认的逐项验证方案）

1. 工程骨架：Tauri 2 + Vue + Rust + 原生模块；Windows 可运行、Android 可安装启动。（2026-12-15 已完成，见第 1 节验收结论）
2. 账号与群组闭环：注册登录、建群、建频道、一次性链接、加入群组、权限校验。（2026-12-15 已完成，见第 1 节验收结论）
3. Agora 语音闭环：Windows 与 Android 同频道双向通话，延迟与音质达标，掉线重连按规则生效。（进行中：Token 签发、Windows 与 Android Agora SDK 适配、Android 前台服务与前端语音界面均已落地；两端均以测试向量凭据验证到 Agora 返回 110 无效 Token；尚缺真实凭据下的 Windows↔Android 双向通话、音质/延迟与重连验证）
4. Token 与多设备规则：1 小时续签、换设备替换、权限撤销后的失效。
5. 屏幕分享闭环：整屏/单窗口分享、Android 观看、多路切换、暂停与停止。
6. 声音采集边界：系统声音、指定应用声音、音乐模式禁止分享声音 → 决定 Agora 与 C++ 分工（结论对应 A 用 Agora / C 用 C++ 补声音 / B 由 C++ 采集画面）。
7. 聊天与文件：游标分页、搜索筛选、保留期限清理、附件上传。（2026-12-15 已完成服务端与客户端：D1 消息/附件表与 R2 附件存储、`GET/POST /api/channels/:id/messages`、`GET /api/attachments/:id`、`POST /api/groups/:id/retention`、`GET /api/config` 与定时清理；Rust 命令与 Vue `ChatPanel.vue` 已接入；服务端 18 步集成测试、`pnpm build`、`cargo test` 通过，桌面端 CDP 验证了发送/回复/附件上传下载/搜索/轮询同步/新消息提示/历史分页/保留期限切换，移动宽度布局正常。单条消息上限暂定默认 25 MiB（服务端 `MESSAGE_MAX_BYTES` 可覆盖），保留期限默认永久（30/90 天可选），大小上限数值待用户确认）
8. 悬浮层与 Android 后台：窗口化游戏覆盖、前台服务、来电处理。

## 6. 待决策（尚未讨论或未定）

- 语音端到端延迟、加入房间延迟、分享首帧延迟、内存/CPU 的具体验收数值。
- 最低支持的系统版本（Windows / Android）。
- 单条消息大小上限的具体数值（当前实现暂定默认 25 MiB，服务端 `MESSAGE_MAX_BYTES` 可覆盖，待用户确认）。
- 服务端资源不足时“拒绝 / 排队 / 降级”的优先级与用户提示文案。
- ~~群组解散预告与本地归档的具体导出格式与界面。~~ 已按 2026-12-15 实现定稿：预告 1h/24h/7d、仅可撤销一次；归档由群主在群组管理弹窗手动导出到本机目录，含 `lume-group-archive.json`（`formatVersion`、`exportedAt`、`group`、`channels`、`members`、`messages`、`roleHistory`、`systemEvents`、`voice`）与 `attachments/`，服务端不保存归档。
- 快捷键清单与悬浮层折叠形态。
- 崩溃日志、遥测与隐私边界。
- 构建与发布流水线（CI、签名、更新）。工程仓库结构已于 2026-12-15 确定（见第 1 节）。
- Agora App ID / App Certificate 的测试与生产归属（当前阻塞第 3 步真实语音验证）。

## 7. 变更记录

### 2026-12-14

- 建立项目记忆机制；记录名称、功能参考与技术栈；提出初步候选架构。

### 2026-12-15

- 通过逐项对话确认了大量产品决策（见第 2 节）。
- 媒体方案由 Cloudflare Realtime SFU 改为 **Agora RTC SDK**；Cloudflare 仅承担业务后端。
- 房间状态合并、Token 签发与续签、设备确认、聊天数据模型、悬浮层与 Android 后台规则定稿。
- 确定逐项技术验证顺序；用户决定**先整理设计文档**，再交由其他 Agent 进入实现。
- 创建工程并完成第 1 步工程骨架：Tauri 2 + Vue 3 + Rust + C++ 原生模块；接入品牌 Logo/图标资源；修复 MSVC 中文注释 C4819（`/utf-8`）；完成 Windows 与 Android（x86_64 模拟器）实机验证及安全区适配。
- 完成第 2 步账号与群组闭环：落地 Cloudflare Worker + D1 后端与 Rust API 客户端/命令、Vue 账号与群组界面；通过 13 步后端集成测试、前端类型检查与构建，以及 Windows 桌面端端到端实操验证。
- 第 3 步准备：在 Worker 本地实现 Agora AccessToken2（Token007）签发（`server/src/agora_token.ts`，与官方 `agora-token` 输出逐字节一致并通过签名校验）；新增 `POST /api/channels/:id/token`、Rust `channel_rtc_token` 命令与前端类型封装；未配置凭据时返回 503 `agora_not_configured`。真实 Agora 凭据与 Agora SDK 语音接入尚未进行，禁止用占位凭据冒充完成验证。
- 第 3 步 Windows 语音接入：新增 Agora Windows SDK 获取脚本 `scripts/setup-agora-windows.ps1`（SDK 与 DLL 不入库）、C++ 薄适配层 `src-tauri/native/{include/lume_agora.h,src/lume_agora.cpp}`、Rust `src-tauri/src/agora.rs` 与冒烟工具 `src-tauri/src/bin/agora_smoke.rs`；客户端语音命令与事件、Token 自动续签、前端 `VoiceDock.vue` / `voice.ts` 与语音入口完成。动态加载 Agora DLL 避免了链接期依赖；`cc` 分别编译严格警告的现有 C++ 模块与放宽警告的 SDK 适配层（SDK 头文件有大量本体警告）。Windows 端到端已验证到测试向量凭据被 Agora 以错误 110 拒绝，界面正确提示并退出语音；真实凭据未经提供，真实通话与 Android 语音仍未完成，禁止用测试向量或占位凭据冒充完成。
- 第 3 步 Android 语音接入：Rust Agora 模块拆分为 `src-tauri/src/agora/{mod.rs,native.rs,android.rs}`（Android 走 JNI 轮询 Kotlin `com.lume.client.AgoraVoice`，通过 `Context.getClassLoader().loadClass(...)` 解决原生线程 `FindClass` 找不到应用类的问题；JNI 异常转成可读错误）；Android 工程接入 `io.agora.rtc:voice-rtc-basic:4.6.4`，新增 `AgoraVoice.kt`、`LumeVoiceService.kt`（前台服务保活）、Manifest 权限与 `MainActivity.kt` 权限请求；登录页文案更新为“第 3 步 · 语音闭环”。Android x86_64 debug APK 构建、模拟器安装登录、加入语音到 Agora 返回 110 的失败路径验证通过，前台服务启动/停止正常。真实凭据下的通话仍未验证，Android 后台保活的实际长时表现待真实验证。
- 第 4 步语音会话租约（2026-12-15 已完成服务端与客户端，真实通话下的租约替换待真实凭据）：服务端新增 `server/migrations/0002_voice_sessions.sql` 与 `GET /api/channels/:id/voice/state`、`POST /api/channels/:id/voice/leave`；`POST /api/channels/:id/token` 返回 `leaseId/replaced/leftChannelId`，Token 绑定当前登录设备会话（相同设备续签复用租约，新设备加入同频道替换旧租约，同账号切换频道自动离开旧频道）；退出登录、退出群组、被移出群组时清除语音租约，权限撤销后状态接口返回 403 `voice_revoked`。Rust `api.rs` / `commands.rs` 接入 `create_voice_state` / `voice_leave` 与 `VoiceSession` 的 `lease_id` / `replaced` / `left_channel_id` 字段，`voice_join` 重新加入时清理旧租约并启动后台租约监控（每 5 秒查询 `voice/state`，`replaced` / `expired` / `voice_revoked` 时结束本地语音并推送 `voiceLeaseEnded` 或 `unauthorized` 事件）；退出登录 / 退出群组 / 被移出时立即上报离开。服务端集成测试 14 步全部通过（含设备绑定、换设备替换、跨频道清理、权限撤销、登出与租约越权校验）；本地 API 实测同会话复用租约、另一登录替换旧租约、旧租约返回 `replaced`、离开后返回 `left`。因无真实 Agora 凭据，Windows/Android 客户端仅验证到加入失败（110）后的清理与界面提示，未能在真实语音会话中触发替换/撤销推送。
- **UI 与交互对齐 Discord**（用户确认，2026-12-15 已完成桌面与移动端改版并验证）：采用最左群组图标栏（`GroupRail.vue`）、频道侧栏（`ChannelSidebar.vue`）、主内容区（`GroupPanel.vue`）、右侧成员列表的三栏 + 成员栏布局，底部用户面板包含静音/离开/退出等操作；新增 `src/discord.css` 作为 Discord 风格视觉层（覆盖认证页、弹窗、表单与按钮），删除旧的 `GroupSidebar.vue` 与 `VoiceDock.vue`。移动端（≤860px）为单列导航：群组栏 + 频道栏切换主内容区，顶部返回按钮回到频道栏，成员列表改为右侧抽屉；安全区适配加入底部 `max(env(safe-area-inset-bottom), 48px)` 兜底以避开 Android 三键导航栏（App 内容、弹窗底栏与 Toast 均已适配并实机验证）。Windows 桌面端已通过 CDP 实机验证：登录/登出、群组界面、邀请弹窗、加入语音（测试向量凭据下返回 110 并提示且保持空闲态）；Android x86_64 模拟器已验证登录、频道单列切换、成员抽屉、返回、加入语音失败提示与退出登录 Toast 位置。
- 第 7 步 Android 复验与软键盘修复（2026-12-15）：`citro_test` x86_64 模拟器安装 debug APK，登录测试账号、进入频道、加载并发送文本消息成功；发现软键盘弹出时遮挡输入区，原因是 edge-to-edge 下 WebView 不随输入法缩小。修复：`src-tauri/gen/android/app/src/main/java/com/lume/client/MainActivity.kt` 在 `android.R.id.content` 上设置 `ViewCompat.setOnApplyWindowInsetsListener`，按 `max(0, ime.bottom - navigationBars.bottom)` 设置底部 padding（页面通过 safe-area 预留导航栏高度，只补足键盘多出的部分），键盘打开时 WebView 高度随输入法收缩、输入区保持可见，收起后 padding 归零；实测输入区紧贴键盘上方。移动端隐藏仅适用于物理键盘的“Enter 发送 · Shift+Enter 换行”提示（`discord.css` `.chat-composer-hint` 在移动断点 `display:none`），发送以发送按钮为准。
- 第 2.5 步好友与私聊验证（2026-12-15）：`pnpm build`、`cargo test`、`server` 测试（22 步）通过；Windows 桌面端经 CDP 实测：好友列表“发消息”打开唯一 `dm` 窗口（标题“Lume · 私聊”），再次点击另一好友复用同一窗口并切换会话（不新增窗口），置顶按钮使 `isAlwaysOnTop` 为 true 且按钮/提示同步，关闭后窗口销毁、可从好友列表或群组成员菜单重新打开；群组成员操作菜单新增“发消息”；私聊窗口头部仅显示关系标签（好友），不显示对方语音状态。已修复窗口命令在主线程同步执行导致 WebView 创建死锁的问题（窗口相关命令改为 `async fn`），并修复 `dm` 窗口因 capability 未授权而 `event.listen` 失败的问题。Android 端已重新构建 debug APK 验证可编译安装。
- 在线状态（§2.2，2026-12-15 已完成展示与隐私开关，通知侧待后续）：服务端 `0005_presence.sql` 与 `/api/auth/presence` 接口、Rust 三命令与前端 `PresenceMenu.vue` 及好友/成员/私聊头部状态点落地；服务器 23 步测试、`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测在线/空闲/隐身切换、语音可见性开关、隐身仅自己可见、好友列表显示对方状态、私聊窗口头部状态；Android 模拟器实测状态面板与切换状态正常。勿扰通知抑制已实现；本地关闭勿扰同步后已于 2026-12-15 补齐（见下）；空闲自动判定留待后续。
- 群组禁言（§2.4，2026-12-15 已完成固定时长禁言与到期/提示链路）：新增 `server/migrations/0006_moderation.sql`、`handleMuteMember` / `handleUnmuteMember` 与成员 DTO `mutedUntil`；禁言实时阻断消息发送、Token 申请与语音租约（403 `muted`），并禁止群主/管理员越权操作。Rust `api.rs` / `commands.rs` / `lib.rs`、`src/lib/api.ts`、`GroupPanel.vue`、`ChatPanel.vue`、`App.vue`、`discord.css` 完成全链路接入与禁言到期本地提示。服务端 24 步测试、`pnpm build`、`cargo check`、`cargo test`（6 项）、Windows 桌面端 CDP（禁言、解除禁言、被禁言成员视图）与 Android x86_64 模拟器（禁言标记、成员菜单、禁言提示与语音/输入禁用）验证通过。期间修复成员状态行 ellipsis 截断禁言标记、移动端成员操作入口不可见、时长展示取整偏差等问题。
- 群组举报与处理记录（§2.4，2026-12-15 已落地并验证）：新增 `server/migrations/0007_reports.sql`、`handleCreateReport` / `handleGetModeration` / `handleResolveReport` / `handleAddModerationNote` 与路由；Rust `api.rs` / `commands.rs` / `lib.rs` 新增 `member_report`、`group_moderation`、`report_resolve`、`moderation_note`；前端 `ChatPanel.vue`、`GroupPanel.vue`、`src/lib/api.ts`、`Icon.vue`、`discord.css` 实现消息“举报”、顶栏“处理记录”、举报/处理备注/处理记录弹窗及处理决定（警告、禁言固定时长、移除、无需处理）。服务端 25 步测试、`pnpm build`、`cargo check`、`cargo test`（6 项）、Windows 桌面端 CDP（成员举报、群主备注与处理为禁言、解除禁言、成员禁言态刷新）与 Android x86_64 模拟器（成员举报弹窗、群主处理记录弹窗与处理流程）验证通过；修复移动端弹窗底部安全区遮挡问题。
- 群组举报与处理记录的具体界面与状态流转已按上述实现定稿（此前列为第 6 节待决策项）：普通成员通过消息操作“举报”非本人消息，群主/管理员在“处理记录”中查看并选择“警告/禁言（1 小时/24 小时/7 天）/移除成员/无需处理”，处理备注与全部处理动作进入处理日志。
- 群组解散预告与本机归档（§2.4，2026-12-15 已实现并验证）：新增 `0008_dissolution.sql`、`handleScheduleDissolution` / `handleCancelDissolution` / `handleExportArchive`、到期清理 `purgeDueGroups` 与语音历史表 `voice_history`；Rust 新增 `group_schedule_dissolve`、`group_cancel_dissolve`、`group_archive_export`；前端 `GroupPanel.vue` 新增群组管理弹窗、解散倒计时横幅与归档导出，`ChannelSidebar.vue` 显示“待解散”并在预告期间禁用邀请。服务端 26 步测试、`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端 CDP 完成群主/成员/到期自动移除/归档导出全流程验证，D1/R2 清理确认；Android 构建通过，移动端解散/归档界面与撤销预告流程在 x86_64 模拟器手工复验通过；并修复 Android 状态栏覆盖页头问题（`MainActivity.kt` 按 `systemBars()` 设置根布局上/左右 padding）。至此 §2.4 群组禁言、举报与处理记录、解散预告与归档已完成；第 6 节此前列出的解散预告/归档待决策项已定稿。
- 账号注销（§2.2，2026-12-15 已实现并验证）：新增 `POST /api/auth/account/delete`（密码确认、群主前置校验、关联数据与 R2 附件清理、会话失效），Rust `delete_account` 命令清空本地会话，前端 `ProfileDialog.vue` 注销确认区与 `App.vue` 强制登出提示。服务端集成测试 27 步全部通过；Windows 与 Android 均完成端到端注销验证，旧账号登录与旧令牌均返回 401。
- 头像与群组图标（§2.6，2026-12-15 已实现并验证）：新增 `server/migrations/0009_media.sql`（`users.avatar_key/avatar_updated_at`、`groups.icon_key/icon_updated_at`）；服务端提供 `POST/DELETE /api/auth/me/avatar`（multipart `file`，仅 PNG/JPEG/WebP 且不超过 2 MB）、`GET /api/users/:id/avatar`、`GET/POST/DELETE /api/groups/:id/icon`（群主/管理员可更换或移除，旧图从 R2 删除，`updatedAt` 变化使缓存失效）；用户、群组、好友、成员、消息、私聊等 DTO 返回头像/图标 `avatarUpdatedAt`/`iconUpdatedAt` 字段。Rust `api.rs` / `commands.rs` / `lib.rs` 新增 `avatar_upload`、`avatar_delete`、`avatar_get`、`group_icon_upload`、`group_icon_delete`、`group_icon_get` 命令。前端新增 `src/lib/avatarCache.ts`（按 key 缓存 blob URL）、`src/components/UserAvatar.vue`、`src/components/GroupIcon.vue`，替换群组栏、频道栏、聊天消息、成员列表、好友与私聊、个人资料及群组管理中的文字/首字头像；`ProfileDialog.vue` 支持更换/移除头像，`GroupPanel.vue` 群组管理弹窗支持更换/移除群组图标，`discord.css` 增加对应样式。验证：`server/test/api.test.mjs` 扩展至 28 步全部通过；`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测头像上传/移除/非图片格式提示、群组图标更换并在群组栏与聊天消息中生效；Android x86_64 模拟器实测群组栏、个人资料头像渲染与群组管理图标区布局；修复移动端私聊窗口样式（`.dc-window` 显示）与聊天系统事件中文文案（加入群组/解散预告/撤销/到期等）。
- 群组消息提醒与未读红点（§2.6，2026-12-15 已实现并验证）：服务端新增 `GET /api/channels/activity`（`handleChannelActivity`），按成员所在群组返回最近消息（含群名/频道名/作者/附件标记）、当前所选群组的频道最新时间与通知游标，排除本人消息并校验 `since`/`limit`；Rust 新增 `channel_activity` 命令与类型；前端 `App.vue` 登录后每 4 秒轮询并在窗口聚焦时立即拉取，维护本地通知游标（`lume:notify-cursor:<uid>`）与频道已看时间（`lume:channel-seen:<uid>`）；`ChannelSidebar.vue` 显示他人新消息的频道红点；跨群频道消息、私聊消息与好友申请以可点击 Toast 提醒（最多 4 条，6.5 秒消失），点击跳转对应群组频道/桌面独立私聊窗口/好友待处理页；正在前台查看的频道或私聊不提醒并标记已看；勿扰屏蔽所有提醒但保留未读红点。验证：`server/test/api.test.mjs` 扩展至 29 步全部通过；`pnpm build`、`cargo test`（6 项）通过；Windows 桌面端 CDP 实测频道提醒、同群/跨群提醒点击跳转并清除红点、正在查看不提醒、勿扰不提醒但保留红点、私聊提醒与好友申请提醒；Android x86_64 模拟器安装 debug APK 实测跨群 Toast 与频道红点正常、底部安全区显示正常。边界：当前仅应用内 Toast；桌面系统级通知、最小化常驻通知、悬浮层通知入口与 Android 系统通知栏通知留待后续系统/悬浮层通知步骤；按设备本地关闭勿扰同步已落地（见变更记录）；空闲自动判定仍待实现。
- 入群上限提示补齐（§2.3，2026-12-15）：服务端已有 `MAX_GROUPS_PER_USER`（默认 100）、`ensureGroupQuota` 与 `group_limit_reached`（含 `leastActiveGroups` 前 5 个群组），新增前端 `src/components/GroupLimitList.vue`，并在 `CreateGroupDialog.vue` / `JoinGroupDialog.vue`（一次性链接与公开搜索加入）中展示最不活跃群组，可直接「退出群组」；群主退出会提示先转让或解散，退出成功后列表即时更新并可重新创建/加入。验证：`pnpm build` 通过；桌面端 CDP 分别验证加入（搜索与邀请链接）和新建群组超限提示、群主转让后退出、退出后重新加入/创建成功；安卓端尚未单独复测该弹窗。
- 本机关闭勿扰同步（§2.2，2026-12-15 已实现并验证）：`PresenceMenu.vue` 新增设备本地开关「在此设备关闭勿扰同步」，由 `ChannelSidebar.vue` / `FriendsSidebar.vue` 透传到 `App.vue` 的 `ignoreDndSync`；开关持久化于 `localStorage` 键 `lume:ignore-dnd-sync`，`pushNotice` 仅在 `presence.status === "dnd" && !ignoreDndSync` 时屏蔽提醒。勿扰状态本身仍同步到服务器与其他设备，开启后本设备在勿扰状态下照常弹出应用内频道/私聊/好友申请提醒；弹层增加 `max-height: min(70vh, 520px)` 与滚动以免小屏溢出。验证：`pnpm build` 通过；Windows 桌面端 CDP 实测勿扰下无提醒 → 开启开关后同频道消息立即弹提醒并写入本地键 → 重载后开关保持、提醒照常 → 关闭开关后恢复勿扰屏蔽；群组与好友侧栏均出现该开关。
- 好友语音房邀请（§2.5，2026-12-15 已实现并验证）：新增 `server/migrations/0010_voice_invites.sql`、`handleCreateVoiceInvite` / `handleAcceptVoiceInvite` / `handleDeclineVoiceInvite` 及路由 `POST /api/friends/:friendId/voice-invite`、`POST /api/voice-invites/:id/accept`、`DELETE /api/voice-invites/:id`；`GET /api/channels/activity` 增加 `voiceInvites`；修复语音会话过期时间秒/毫秒比较不一致导致的 `inVoice` 与邀请校验 bug。Rust 新增 `invite_friend_to_voice`、`accept_voice_invite`、`decline_voice_invite` 命令；前端新增 `VoiceInviteDialog.vue`、语音面板「邀请好友」入口、顶部邀请卡片（加入/忽略）与 `discord.css` 样式。服务端 30 步测试、`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Windows 桌面端 CDP 验证邀请卡片忽略/接受、邀请弹窗与发送邀请；Android x86_64 模拟器验证邀请卡片显示、加入与忽略（由于无真实 Agora 凭据，接受后语音连接仍按测试凭据失败提示，不代表真实通话已验证）。
- 本机设置与数据（§2.10，2026-12-15 已实现并验证）：在 `ProfileDialog.vue` 自己的「本机设置与数据」区实现清除本机设置——固定勾选并清除全部本地偏好与缓存（`lume:*` localStorage 键、`avatarCache.ts` 的 `clearMediaCache()` 内存图片缓存与临时附件缓存），默认不勾选「同时退出登录」，勾选后必须二次确认才清除 `session.json` 会话；保留文字消息与附件、不删除用户主动保存的文件。`App.vue` 的 `handleClearLocalSettings` 负责执行清理与退出/刷新；`ChannelSidebar.vue` 增加个人资料与隐私设置齿轮入口。Windows 桌面端 CDP 与 Android x86_64 模拟器验证清除后保留登录、偏好清空、退出登录二次确认与重新登录后消息保留；`pnpm build`、`cargo test`（6 项）、服务端集成测试 30 步通过。
- 群组系统事件展示补全（2026-12-15 已修复并验证）：`ChatPanel.vue` 的 `systemText` 与 `GroupPanel.vue` 的 `eventViews` 支持 `ownership_transfer` 与 `member_role` 中文文案，未知类型与 JSON 回退为「群组设置发生了变更」，修复聊天流显示 `member_role` / `ownership_transfer` 原始字符串的问题；桌面端 CDP 经 API 触发角色调整与两次群主转让后，群组动态 8 条与 `#大厅` 系统消息均正确显示中文描述。
- Android 系统通知权限与硬件返回键（2026-12-15 已实现并验证）：Android 暂不支持系统级通知，已移除 `AndroidManifest.xml` 中的 `POST_NOTIFICATIONS` 与启动时通知权限请求（保留 `RECORD_AUDIO` 录音权限请求）；新增 `src/lib/backGuard.ts`，`Modal.vue`/`ProfileDialog.vue`/`FriendsHome.vue`（好友分组弹窗）注册返回键关闭；`App.vue` 的 `window.__lumeHandleBack()` 依次处理关闭顶层弹窗 → 移动端聊天视图返回频道/好友列表 → 根页面交回原生退出；`MainActivity.kt` 通过 `OnBackPressedCallback` 与 `WebView.evaluateJavascript` 拦截返回键（JS 返回 `true` 时拦截，否则 `finish()`）。Android x86_64 模拟器验证群组管理弹窗/个人资料弹窗返回关闭且应用存活、聊天页返回频道列表、列表根返回桌面并结束进程；`pnpm build` 与 Android debug APK 构建通过。
- 私聊拉黑、举报与管理员处理（§2.5，2026-12-15 已实现并验证，本次收尾提交）：新增 `server/migrations/0011_dm_safety.sql`（`dm_blocks`、`dm_reports`、`users.dm_restricted_until/dm_restricted_at`）；服务端接口 `POST/DELETE /api/dms/:userId/block`、`POST /api/dms/:userId/reports`、`GET /api/dm/notices` 与 `POST /api/dm/notices/:id/read`、`GET /api/admin/dm-reports` 与 `POST /api/admin/dm-reports/:reportId/resolve`，并在 `GET /api/channels/activity` 增加 `dmNotices`；拉黑后客户端立即禁用发送、服务端发送返回 403 `dm_blocked`（`blockedByMe/blockedMe`），被拉黑方无法发送但拉黑方也可先解除；举报分类 `spam/abuse/harassment/other` 且必须填写说明，可附带消息，被举报者看不到举报人；管理员（`users.is_admin`，首个注册用户自动为管理员）可按 1 小时/1 天/7 天限制私聊（`dm_restricted`）或警告/忽略，处理结果通过 `dm_notices` 通知当事人并在应用顶部横幅提示，管理员后台列出未处理举报与达到阈值的风险关注用户；账号注销与好友/私聊清理逻辑同步清理新表。Rust `api.rs` / `commands.rs` / `lib.rs` 新增 `dm_block_user`、`dm_unblock_user`、`create_dm_report`、`dm_notices`、`dm_read_notice`、`admin_dm_reports`、`admin_resolve_dm_report`、`admin_dm_report_action_labels` 等；前端 `src/lib/api.ts` 增加类型与接口，`DmChat.vue` 增加安全菜单（拉黑/解除拉黑、举报弹窗、消息级举报、拉黑/受限提示与输入禁用）、`AdminModerationDialog.vue` 与 `ProfileDialog.vue` 管理后台入口、`App.vue` 顶部处理结果横幅与轮询、`discord.css` 对应样式、`server/test/api.test.mjs` 扩展至 31 步全部通过。验证：`pnpm build`、`cargo check`、`cargo test`（6 项）、服务端 31 步测试通过；Windows 桌面端 CDP 实测举报提交、拉黑/解除拉黑提示与输入禁用、管理员后台查看并“限制私聊 1 小时”处理、受限用户登录横幅与私聊输入禁用、API 403 `dm_restricted`；Android x86_64 模拟器安装 debug APK 实测受限提示与输入禁用、安全菜单与举报弹窗、系统返回键关闭弹窗且停留在私聊。
- Android 后台系统通知（§2.6/§2.9，2026-12-15 已实现并验证）：解决 WebView 退后台后 JS 定时器暂停导致 Android 收不到后台提醒的问题，由原生前台服务轮询承接通知（Windows 桌面端系统通知逻辑不变）。
  - 原生：新增 `LumeNotificationService.kt`（`dataSync` 类型前台服务，通知渠道 `lume_background` 常驻服务通知 id 1002、`lume_messages` 消息通知 id 2100+；每 5 秒读取 `session.json` 与 `lume-notify.json`，轮询 `/api/channels/activity`、`/api/dms`、`/api/friends`、`/api/auth/presence`，按游标/基线去重后发送频道、私聊、好友申请、语音邀请与管理通知；勿扰时按 `ignoreDnd` 决定是否提醒，`/api/auth/presence` 返回非 `dnd` 时跳过活动轮询；通知带 `lume_target_type`/`lume_group_id`/`lume_channel_id`/`lume_peer_id` extra 供点击跳转）；`AgoraVoice.kt` 新增 `updateForeground` 并在 `LumeVoiceService.kt` 保留/更新语音前台通知时同时显示群组名与频道名（兼容旧构造器，复用 `ic_stat_lume` 图标，并补充 `try/catch` 防止前台服务启动受限崩溃）；`MainActivity.kt` 增加 `onNewIntent`/`handleIntent`：通知点击通过 `window.__lumeNativeOpen(JSON)` 交给 WebView 导航（`channel`/`dm`/`friend_requests`/`voice_invite`/`dm_notice`），语音通知操作 `toggle_mute`/`leave` 通过 `window.__lumeNativeVoiceAction` 交给前端；`onPause` 时启动通知服务、`onResume` 时停止服务并取消消息通知；`AndroidManifest.xml` 重新加入 `POST_NOTIFICATIONS`、`FOREGROUND_SERVICE_DATA_SYNC` 与新服务声明，`MainActivity` 启动时请求麦克风与通知权限（Android 13+）。
  - Rust：`commands.rs` 新增 `background_notify_sync(ignore_dnd, cursor)` 命令，将 `{baseUrl, ignoreDnd, cursor}` 原子写入 app data 的 `lume-notify.json`；`voice_join` 新增可选 `groupName`，`voice_set_muted` 与加入/离开时同步更新语音前台通知；`native.rs`/`android.rs` 为 `AgoraEngine` 增加 `update_foreground`；`lib.rs` 注册新命令。
  - 前端：`src/lib/api.ts` 新增 `backgroundNotifySync` 与类型；`src/lib/voice.ts` 的 `join` 传递 `groupName`；`App.vue` 在通知会话启动/恢复时调用 `backgroundNotifySync`，Android 上前台恢复/进入后台时重置后台通知基线（`resetBackgroundBaselines`/`prepareAndroidResume`，避免回前台后重复弹 Toast）；`isWindowActive()` 在 Android 上以 `visibilityState === "visible"` 判定（规避 WebView 未触摸时 `hasFocus()` 为 false 导致正在查看频道仍弹提醒），`isViewingChannel()` 在移动端要求 `mobileView === "chat"`；`handleNativeOpen`/`handleNativeVoiceAction` 处理原生通知点击与语音通知操作并调用 `window.__lumeNativeAck` 确认。
  - 验证：`server/test/api.test.mjs` 31 步、`pnpm build`、`cargo check`、`cargo test`（6 项）通过；Android x86_64 模拟器（debug APK，`pnpm tauri android build --debug --apk --target x86_64`）实测：后台频道/私聊通知标题与摘要（私聊标题不再出现 `null`）、点击通知打开对应频道/私聊/好友待处理页且不重复弹 Toast、勿扰屏蔽且服务保持运行、本机忽略勿扰时照常通知、回复前台时重置基线（按 HOME 后再经 `am start` 回前台无重复 Toast）、前台正在查看频道/私聊不提醒、频道列表/其他页面照常 Toast、通知权限请求与语音通知操作（静音/离开）链路。
  - 已知边界：后台服务轮询 `/api/auth/presence` 会刷新 `last_seen_at`，因此应用退后台但服务存活期间账号仍显示在线/勿扰（与 Android 前台服务保活一致，后续可改由服务端区分后台轮询）；`dataSync` 前台服务在 Android 14+ 受系统 6 小时限制；从最近任务划掉应用不会停止常驻通知服务（用户需通过通知或应用内退出登录停止）；未在真实 Agora 凭据下验证后台语音持续通话；桌面端行为未改。
