# Lume 项目持续记忆

> 需求唯一来源。新的会话先读本文件再开始工作。最近一次大重构见「变更记录」。

## 1. 产品定位

- 产品名：Lume。
- 场景：游戏开黑 + 朋友日常语音，**不再有登录/注册/群组/好友/私信等社交结构**。
- 打开应用直接进入「创建房间 / 加入房间」入口。

## 2. 已确认（用户明确决定，不得无故偏离）

### 2.1 房间与入口（m00002、m00159）

- 取消登录、注册、群组、好友、私信、邀请等旧设计，旧代码/路由/表全部删除，不保留旧数据。
- 打开应用即显示创建房间 / 加入房间。
- 房间码可自定义：中文、英文、数字任意组合，**不限长度**；留空时随机生成 6 位英文字母和数字组合。
- 无房间时创建，有房间码时加入。

### 2.2 核心功能

- 语音交流：使用声网 Agora RTC SDK（正常路径）。
- 屏幕分享：**优先声网屏幕分享**，声网不可用时桌面端**自动改用 P2P 打洞（WebRTC）兜底**。
- P2P 实现参考 https://github.com/TNTcraftHIM/Piik ：Rust crates（str0m fork、rtc-stun、rtc-turn 等）与本地采集方式参考。
  - 当前实现（m01427 用户确认引入 Piik Rust crates）：**桌面端 P2P 发送端**使用 Piik 原生采集/编码（`vendor/piik/crates/native` → `piik_native::capture`：Windows WGC 采集 + 硬件 H.264（Media Foundation）优先、失败回退软件 H.264/VP8 编码，使用 Piik `capture/adaptation.rs` + `frame_dropper.rs` 做自适应码率/丢帧）+ Piik 使用的 str0m fork（`vendor/str0m` 0.26.0，`rust-crypto`）做 ICE/DTLS/SRTP 与 SDP answer，STUN 自绑 UDP 打洞；Tauri 命令 `p2p_sources`、`p2p_preview`、`p2p_share_start`、`p2p_share_stop`、`p2p_share_pause`、`p2p_signal` 与事件 `p2p-share-event`。
  - **多路分享与暂停**：同一房间多人可同时分享、同一人也可多路分享（服务端每房间最多 8 路，`shares[]` 数组，每路 `shareId` 全局唯一）；每路可单独暂停/恢复（`share-pause` 信令 + `p2p_share_pause`），暂停时发送端停止编码/发送帧。
  - **P2P 接收端**（桌面 WebView2 / Web 观看端 / Android WebView）仍用浏览器 `RTCPeerConnection`：观看端发 offer（video+audio recvonly）→ 桌面端 Rust 应答 answer 并推视频；P2P 作为声网不可用时的兜底，失败/超时回退 `fallback-needed`。信令复用房间 WebSocket。
  - **NAT 辅助**：本地 host candidate 优先取默认路由网卡的局域网地址（netwatch）；STUN 获取 srflx；UPnP / PCP / NAT-PMP 通过 `portmapper` 自动把本地 UDP 端口映射到默认网关（映射晚到/变化时以 trickle ICE 补发候选）。
  - Piik 的 `peer`/`preparation` 整套自有信令与 NAT 组网未并入（与浏览器 WebRTC 互通改为标准 SDP offer/answer + ICE over WS signal）；本地采集、编码与 str0m 传输来自 Piik。

### 2.3 声网双凭据（m00002、m00159）

- 新凭据（优先）：AppID `ec034ce8ad904d82b2b3ea0c3c809c93`，App 证书 `7ccd75999b9c4eabba36c986c3720d24`。
- 旧凭据（备用）：保存在 `server/.dev.vars` 的 `AGORA_BACKUP_*`（不写入代码/文档明文）。
- 服务端同时配置两套 AppID+证书；客户端首次取 Token 优先新凭据，若加入失败且为额度/鉴权类错误，自动切换另一套重新取 Token 入会。声网屏幕分享（默认路径）使用同一套轮换逻辑。
- `server/src/agora_token.ts`：本地实现 Agora AccessToken2（RTC），支持 `buildRtcToken`、`validateAgoraCredentials`；频道名 1..64 字节，用户账号 1..255 字节，TTL ≤ 86400。

### 2.4 域名（阿里云 ESA）

- 域名 `chimu-claw.xyz`（apex 博客/主站）、`dl.chimu-claw.xyz`（下载）、`watch.chimu-claw.xyz`（Web 观看端）。
- 目标：公网解析走 **阿里云 ESA**（CNAME 接入），源站继续使用 Cloudflare（`cf-origin.chimu-claw.xyz`、`cf-origin-dl.chimu-claw.xyz`、`cf-origin-watch.chimu-claw.xyz` 均已在 CF 建好 AAAA `100::` proxied）。
  - ESA 站点：SiteId `195308166361200`，SiteName `chimu-claw.xyz`，CnameZone `floatweed.com`，InstanceId `esa-site-c0yo2ouel7nk`，状态 active，Coverage domestic。
  - 验证 TXT：`_esaauth` = `verify_c2c62bc27841b22c8fb6103bda492baf`（已通过 CF 添加并验证）。
  - ESA 记录已通过 OpenAPI 创建（写操作使用用户提供的新 AccessKey，非只读 RAM 用户）：apex `chimu-claw.xyz` → 源站 `cf-origin.chimu-claw.xyz`、dl → `cf-origin-dl.chimu-claw.xyz`、watch → `cf-origin-watch.chimu-claw.xyz`，均代理。
  - Cloudflare DNS 中 apex/dl/watch 已改为 **DNS-only CNAME** 指向 ESA 返回的 RecordCname（`<host>.floatweed.com`）；CF 自定义域绑定已清理。
  - 证书：Let's Encrypt 免费证书已签发（SAN `chimu-claw.xyz, dl.chimu-claw.xyz, watch.chimu-claw.xyz`，到期 2027-03-19）。校验方式为 ESA 托管 DCV：CF 中保留了 `_acme-challenge.<host>` DNS-only CNAME → `<host>.195308166361200.dcv.aliyun-esa.com`（续签依赖，勿删）。
  - ESA 会保留客户端 Host 回源到 CF；CF 已为 `dl.chimu-claw.xyz/*`（→ lume-dl）与 `watch.chimu-claw.xyz/*`（→ lume-api）添加 Worker routes，避免回源 Host 无路由返回 CF 1000（DNS points to prohibited IP）。
  - 验证结果：`https://chimu-claw.xyz/`、`/api/config`，`https://dl.chimu-claw.xyz/`，`https://watch.chimu-claw.xyz/` 及其静态资源/`/api/config` 均 200。

### 2.5 Web 仅观看端（m00002、m00258）

- 地址：`https://watch.chimu-claw.xyz`（同样走 ESA；当前临时通过 CF 路由 `cf-origin-watch.chimu-claw.xyz/*` 由 Worker 静态资源提供，已验证可访问）。
- 能力：输入/链接房间码进入；观看屏幕分享（声网优先；声网不可用时桌面端分享走 P2P 直连，观看端按 `agoraUid`/`sharerId` 匹配声网画面，P2P 按分享模式接收）并收听房间语音；**已补齐网页端语音沟通：可开麦/静音/关麦发言（声网 live 模式以 host 加入并发布麦克风音频），仍不能分享屏幕**（m00002 2026-12-21）。
- 观看端源码：`viewer/`（Vue 3 + Vite + Agora Web SDK），构建产物直接输出到 `server/public-viewer`，由 Worker `ASSETS` 提供（SPA 回退）。

### 2.6 平台

- Windows + Android 客户端（Tauri 2 + Vue 3 + Rust + C++）；Web 观看端；Cloudflare 后端。

## 3. 待验证 / 进行中

- Piik 原生 P2P 发送端（`src-tauri/src/p2p_share.rs`，含硬件 H.264/自适应/暂停/多路/UPnP 端口映射）作为声网不可用时的兜底，与 Web 观看端/桌面接收端的真机联调（打洞成功、声网失败切 P2P、多路观看、硬件 H.264 实际可用性）尚未完成。
- Android 端无 Piik 原生采集，屏幕分享默认走声网；Android 端观看声网共享使用 Agora 视频模块，P2P 接收仍走 WebView 浏览器 WebRTC。
- （已解决）ESA 域名切换与证书已生效；后续需保留 `_acme-challenge` CNAME 以支持自动续签。

## 4. 待决策

- （已决策，m01427）桌面端 P2P 发送端采用「Piik Rust 原生采集/编码 + str0m」；Android 暂保留声网/WebView 路径。

## 5. 当前实现结构（技术）

### 5.1 后端 `server/`（Cloudflare Worker）

- 入口 `server/src/index.ts`：Worker 路由（`/api/*`）与 `RoomDO` Durable Object 导出。
- 房间状态 `server/src/room.ts`：单房间 Durable Object，WebSocket 连接、成员管理、房间状态、屏幕分享状态（`shares[]` 数组，支持多人/多路、`shareId`、`paused`、`agoraUid` 用于声网流匹配）、信令转发（signal/signal-error）、P2P fallback 相关事件；房间码规则见 `room_code.ts`。
- Token `server/src/agora_token.ts`：AccessToken2 生成（RTC）+ 凭据校验。
- 配置 `server/wrangler.toml`：name `lume-api`，compat date `2026-12-01`，D1 binding `DB`（旧表已不再依赖），R2 `FILES`（旧资源绑定，可清理），Durable Object `ROOM` / `RoomDO`（sqlite）migration v1；routes：
  - `chimu-claw.xyz/api/*` zone `chimu-claw.xyz`
  - `cf-origin.chimu-claw.xyz/api/*` zone `chimu-claw.xyz`
  - `cf-origin-watch.chimu-claw.xyz/*` zone `chimu-claw.xyz`
  - assets 目录 `./public-viewer`，binding `ASSETS`，SPA fallback，`run_worker_first = ["/api/*"]`。
- 已通过 CF API 设置 secrets：`AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`、`AGORA_BACKUP_APP_ID`、`AGORA_BACKUP_APP_CERTIFICATE`、`AGORA_TOKEN_TTL_SECONDS`。
- 本地运行：`cd server; pnpm dev` → `wrangler dev`（127.0.0.1:8787），`.dev.vars` 保存双套声网凭据（勿提交）。
- 测试：`server/test`（Node 测试，覆盖房间码校验、房间状态/WS/Token 等 7 项，曾通过）。
- 已部署 `lume-api`（最新版本 `327696b5-e18e-4eb0-a175-ec947f3e1adf`，含最新 viewer 资源 `index-bvgB7htF.js` / `index-DkPRpdSd.css`），`chimu-claw.xyz/api/config` 已验证返回新 AppID 为主、备用为旧 AppID（实际返回结构：`{ ok, product, stunServers, agoraCredentials: [{ credential: "primary"|"backup", appId }] }`）。生产冒烟已验证：中文自定义房间码 `测试房A1` 创建成功、留空创建返回 6 位随机码（如 `yosEru`）。

### 5.2 桌面端 Rust `src-tauri/`

- `src-tauri/src/lib.rs`：模块 `agora`、`api`、`commands`、`native`、`p2p_share`、`screen_share`、`signaling`、`voice_extras`；`AppState { api, identity, voice, screen }` + 托管 `Arc<P2PShareManager>`。
- `src-tauri/src/main.rs`：入口先调用 `piik_native::capture::worker_entry()`（编码/选择器子进程立即退出），再 `Runtime::new()`（保存 MTA guard）后启动 Tauri。
- `src-tauri/src/p2p_share.rs`：`P2PShareManager`（`shares: HashMap<shareId, ActiveShare>` 多路）+ `p2p_sources` / `p2p_preview` / `p2p_share_start` / `p2p_share_stop` / `p2p_share_pause` / `p2p_signal`；编码顺序 H.264 硬件（Media Foundation）→ H.264 软件 → VP8 软件，失败自动回退；每路 `Capture::encode_with_execution` + 自适应码率/丢帧；每个观看端一个 str0m `Rtc` 会话（answerer），ICE 候选走 SDP answer + `ice` 信令，STUN srflx 自实现；连接 12s 超时/断开触发 `fallback` 事件；NAT 辅助：`preferred_local_ip`（netwatch 默认路由网卡）、`portmapper`（UPnP/PCP/NAT-PMP）端口映射并 trickle 补发候选。
- 第三方依赖：`vendor/piik`（crates/native、core、nat 与 native/third_party）、`vendor/str0m`、`vendor/net-tools`；根 `Cargo.toml` 已加 `piik-native`、`str0m` 及 `[patch.crates-io]`（hyper-util、ndk、rtc-turn）。Windows 构建需 vcpkg 安装 `libvpx[realtime]:x64-windows-static` 并设置 `VPX_LIB_DIR`/`VPX_INCLUDE_DIR`/`VPX_VERSION=1.16.0`/`VPX_STATIC=1`，PATH 含 perl（Git usr/bin）、nasm、WinGet cmake（mingw64/bin）。
- `src-tauri/src/api.rs`：Cloudflare API 客户端（config、identity get/set name、room create/get、WS 票据、rtc token、fallback token）。
- `src-tauri/src/signaling.rs`：到房间 Durable Object 的 WebSocket 信令。
- `src-tauri/src/commands.rs`：Tauri 命令：`app_config`、`api_base_url`、`identity_get`/`identity_set_name`、`room_create`/`room_get`、`room_ws_connect`/`room_ws_disconnect`/`room_ws_send`、`room_ws_status`、`room_leave`、`signal_send`、`rtc_token_get`、`rtc_token_fallback_get`、屏幕分享相关（`screen_sources`、`screen_share_start`、`screen_share_stop`、`screen_share_state`、`screen_share_pause`、`screen_share_resume`、`screen_share_switch_source`、`screen_share_audio_suppress`、`screen_share_set_snapshot_allowed` 等）、`native_info`。
- `src-tauri/src/agora/`：C++ native 声网 RTC（Windows `lume_agora.cpp`、Android `AgoraVoice.kt`/`lume_agora.cpp`）；`screen_share.rs` 为声网屏幕分享默认引擎。
- 旧登录/群组/好友/私信命令与表已全部删除（前端与 Rust）。
- Rust 工具链：`C:\Users\Administrator\.cargo\bin`（cargo/rustc 1.100.1，stable-x86_64-pc-windows-msvc）；默认 PATH 不含，需要先 `$env:Path = "$env:USERPROFILE\.cargo\bin;$env:Path"`。
- `src-tauri/Cargo.toml`：edition 2024，rust-version 1.92，tauri 2.13.1，reqwest 0.12 (rustls)，tokio-tungstenite，base64，serde，anyhow，`piik-native`（default-features=false + `capture`）、`str0m`（rust-crypto）。

### 5.3 桌面端前端 `src/`

- 新 UI：
  - `src/App.vue`：启动加载 config/identity/apiBaseUrl；`?room=` 自动进入；boot 错误重试；`RoomView` / `HomeView` 切换；桌面端 `initScreenShare`/`disposeScreenShare`。
  - `src/components/HomeView.vue`：创建房间（自定义房间码或留空随机）、加入房间、昵称修改、主题切换、Web 观看链接展示。
  - `src/components/RoomView.vue`：房间头部（房间码复制、分享链接、ws 状态、主题、右上角红色离开按钮；移动端房间码换行不截断）、WebSocket 连接与重连、成员列表（右键成员调收听音量）、语音区（Discord 风控制坞：麦克风/扬声器/降噪/音乐/共享屏幕/录音，悬浮面板 Teleport 置顶）、声网多路屏幕分享发起（默认）/接收/暂停/停止（舞台网格显示多路本地与远端画面，ShareStage 撑满舞台格）、声网失败自动改用 P2P 多路直连兜底（桌面端 Piik 原生发送、接收端 RTCPeerConnection）、ScreenShareDialog / P2PSourceDialog（屏幕/窗口选源，含 Piik 缩略图预览）。
  - `src/lib/toast.ts` + `src/components/ToastHost.vue`：全局 toast 弱提示（所有提示不再使用顶部 banner）。
  - `src/components/AppChrome.vue`：桌面窗口自绘标题栏（最小化/最大化/关闭，桌面环境下显示）。
  - `src/components/ScreenShareDialog.vue`、`ScreenView.vue`、`share/ShareStage.vue`、`share/SwitchSourceDialog.vue`、`share/types.ts`：屏幕源选择与声网屏幕流渲染。
  - `src/lib/room.ts`：API 封装（appConfig/identity/roomCreate/roomGet/ws 命令/signal/rtcToken 等）。
  - `src/lib/p2pShare.ts`：P2P 分享发送端 `P2PShareSender`（调用 Tauri 原生命令 + 监听 `p2p-share-event`，支持多实例/每实例 `shareId`、暂停/恢复、源选择）与接收端 `P2PShareReceiver`（浏览器 `RTCPeerConnection`：offer/answer/ICE 信令、fallback 回调、9s 连接超时）。
  - `src/lib/screenShare.ts`：声网屏幕分享状态与 Tauri 命令封装。
  - `src/lib/theme.ts`（`detectDesktopHost`/`initTheme`/`useTheme`）、`backGuard.ts`、`modalStack.ts`。
  - `src/styles/{tokens,base,components}.css`：设计系统（明暗主题，CSS 变量）。
  - `src/components/Icon.vue`（lucide 图标封装）、`Modal.vue`。
- 旧 UI 文件（AuthScreen、ChatPanel、ChannelSidebar、Group*/Friends*/Dm*/VoiceStage 等）已删除。
- 构建：`pnpm build`（`vue-tsc --noEmit && vite build`）已通过。

### 5.4 Web 观看端 `viewer/`

- `viewer/src/App.vue`：大厅（输入房间码、检查房间存在）、连接房间 WS；声网以 **live 模式**加入并 `setClientRole("host")`，订阅远端音频和屏幕视频，声网屏幕流按分享的 `agoraUid` 或 `sharerId` 匹配（兼容原生端数字 uid 与 Web 端字符串账号 uid）；**语音沟通**：语音面板可开启/关闭/静音麦克风（`createMicrophoneAudioTrack` + `publish/unpublish`，失败按权限/设备/其他错误提示，重进房间自动重发布）；声网不可用时分享者改走 P2P，观看端用 `RTCPeerConnection` 接收屏幕（支持多路 `shares[]`，每路独立 `RTCPeerConnection`，offer/answer/ICE 带 `shareId`，暂停态显示“分享已暂停”，失败/超时/错误单路请求兜底/切声网）；网格舞台显示多路分享；成员列表用 `otherPeers` 排除自己避免重复显示；仍不能分享屏幕。
- 服务端 `server/src/index.ts` 观看端角色 token 的 privileges 为 `{1:3600, 2:3600}`（join + publish audio），允许网页端发布音频并禁止视频。
- 构建：`cd viewer; pnpm build`（vue-tsc + vite，`outDir` 为 `../server/public-viewer`，直接输出到 Worker 静态资源目录）→ `cd server; wrangler deploy`。
- 线上临时访问：`https://cf-origin-watch.chimu-claw.xyz/`（以及 `https://watch.chimu-claw.xyz`，经 ESA；ESA 缓存会让 HTML 延迟最多 300s 更新）。**注意**：`watch.chimu-claw.xyz` 经阿里云 ESA 时 WebSocket Upgrade 会被丢弃（源站返回 426），信令永远重连、收不到分享状态导致无画面；`viewer/src/api.ts` 的 `roomWsUrls()` 在 `watch.<apex>` 主机上自动回退到 `cf-origin-watch.<apex>` / `cf-origin.<apex>`，`App.vue` 按候选依次重试并记住可用地址。apex `chimu-claw.xyz`（桌面端信令使用）与 `cf-origin*` 的 WebSocket 正常。
- 观看端链接带房间码：`?room=<编码后的房间码>`。

### 5.5 Cloudflare 资源

- Zone `chimu-claw.xyz` id `bf3beb794f2e6f63e0834a3253fcb417`，account `87d323d3afb0d96f5f14b84afe02497c`（API token 用户 mint10177@outlook.com）。
- Worker：`lume-api`（路由 `chimu-claw.xyz/api/*`、`cf-origin.chimu-claw.xyz/api/*`、`cf-origin-watch.chimu-claw.xyz/*`、`watch.chimu-claw.xyz/*`），`lume-dl`（下载站，路由 `cf-origin-dl.chimu-claw.xyz/*` 与 `dl.chimu-claw.xyz/*`，`site/worker/wrangler.toml` 已改为 routes；不再用 CF custom domain，因为 `dl` 已是 ESA CNAME，`custom_domain = true` 会让 `wrangler deploy` 报 100117 并以非零码退出），`chimu-blog`（主站博客）。
- DNS（CF）：`cf-origin.chimu-claw.xyz` AAAA 100:: proxied；`cf-origin-dl.chimu-claw.xyz` AAAA 100:: proxied；`cf-origin-watch.chimu-claw.xyz` AAAA 100:: proxied；`@`、`dl`、`watch` 为 CNAME（DNS-only）指向对应 ESA RecordCname；`_esaauth` TXT 验证记录；`_acme-challenge.*` CNAME（DNS-only）指向 ESA 托管 DCV。
- CF Worker routes：`chimu-claw.xyz/*` → chimu-blog，`chimu-claw.xyz/api/*` → lume-api，`cf-origin.chimu-claw.xyz/*` → chimu-blog，`cf-origin.chimu-claw.xyz/api/*` → lume-api，`cf-origin-watch.chimu-claw.xyz/*` → lume-api，`cf-origin-dl.chimu-claw.xyz/*` → lume-dl，`dl.chimu-claw.xyz/*` → lume-dl，`watch.chimu-claw.xyz/*` → lume-api。

### 5.6 关键协议（房间 WS / 信令）

- 房间 WebSocket（Durable Object）：客户端 → 服务端消息类型包含 `join`（roomId、userId、name 等）、`signal`（to、data）、屏幕分享状态更新；服务端 → 客户端：`welcome`（self、room、peers）、`room-state`、`peer-joined`/`peer-updated`/`peer-left`、`share-state`、`signal`、`signal-error`、`voice-*` 等（以 `server/src/room.ts` 为准）。
- P2P 屏幕分享信令（data 字段）：`{ kind: "offer", sdp, session, shareId }`（观看端→分享者）；`{ kind: "answer", sdp, session, shareId }`（分享者→观看端）；`{ kind: "ice", candidate, session, shareId }`；`{ kind: "fallback-needed", session, shareId }`（观看端→分享者，P2P 失败请求兜底）；`{ kind: "agora-unavailable", shareId }`（观看端→分享者，请求从声网改用 P2P 兜底）；`{ kind: "error", message }`。会话号 `session` 递增用于丢弃过期消息；`shareId` 标识多路中的某一路。
- 屏幕分享状态：服务端 `shares: ShareState[]`；每项 `{ active, shareId, sharerId, sharerName, mode: "p2p" | "agora", sourceName?, paused?, agoraUid?, updatedAt }`。客户端消息 `share-pause { shareId?, paused }`，`share-start`/`share-stop` 可带 `shareId`，`share-start` 可带 `agoraUid`（声网分享时用于观看端匹配流）；服务端广播 `share-state { shares }`。

## 6. 构建 / 运行 / 部署命令

- 前端：`pnpm install`；`pnpm dev`；`pnpm build`。
- 桌面 Rust：需要设置 Piik 原生依赖环境（见 5.2：VPX_LIB_DIR 等 + PATH 含 mingw64/bin、cargo、Git usr/bin、perl、nasm），然后 `cargo check --manifest-path src-tauri\Cargo.toml` / `cargo build --manifest-path src-tauri\Cargo.toml`；`cargo check` 已通过（含 main.rs），打包/真机待验证。
- 后端本地：`cd server; pnpm install; pnpm dev`（wrangler dev，127.0.0.1:8787；测试 `cd server; npm test` 或 `pnpm test`）。
- 视频端构建：`cd viewer; pnpm install; pnpm build`（`viewer/vite.config.ts` 的 `build.outDir` 已设为 `../server/public-viewer`，构建产物直接写入 Worker 静态资源目录，无需手动复制）。
- 部署：`cd server; pnpm exec wrangler deploy`（需要 `CLOUDFLARE_API_TOKEN` 等或交互登录；此前通过 CF API 上传 secrets/部署）。
- ESA API 脚本：`%TEMP%\esa-api.ps1`、`%TEMP%\esa-call.ps1`（支持 `Data` JSON 字符串）；调用需要 RAM 用户具备 ESA 写权限。

## 7. 已知问题 / 注意

- ESA 公网访问依赖 CF 中 `_acme-challenge.<host>` CNAME 指向 ESA 托管 DCV（自动续签用）以及 dl/watch 的 CF Worker routes（ESA 回源保留 Host）。
- 阿里云 ESA 当前套餐/配置不支持（或未开启）WebSocket：`watch.chimu-claw.xyz` 的 WS 请求返回 426 `expected_websocket`，但 HTTP API 正常；观看端信令已做 `cf-origin-watch` 回退。若要在 ESA 上开启 WebSocket 需在 ESA 控制台「速度和网络 → 优化 → 网络优化」开启（Entrance 套餐不支持）。
- `wrangler.toml` 中 `routes` 必须放在 `[assets]`、`[[durable_objects.bindings]]` 等表之前（此前位置错误导致 TOML 解析失败）。
- `/api/config` 返回：`{ ok, product, stunServers, agoraCredentials: [{ credential: "primary"|"backup", appId }] }`（不返回证书）。
- 声网屏幕分享为默认路径；声网启动/发布失败或观看端无法接收时，桌面端自动改用 P2P 直连兜底（Android 端无 Piik 原生发送端，不支持 P2P 兜底）。
- P2P 原生发送端支持屏幕/窗口/应用源选择（`P2PSourceDialog`，原生 `p2p_sources` 列表 + `p2p_preview` 缩略图）；观看端 P2P 只传屏幕画面，语音仍走声网。
- 旧 `.dev.vars` 与 secrets 含凭据，切勿提交到仓库或写入文档。
- CF 中 `@`、`dl`、`watch` 已切为 ESA CNAME（DNS-only）；Cloudflare 的 Worker `docker` 自定义域绑定已移除，改为 routes。

## 8. 变更记录

- 2026-12-19/20：按用户 m00002 / m00159 完成大规模重构：
  1. 删除登录/注册/群组/好友/私信与旧 UI/旧 Rust 命令/旧 D1 表依赖。
  2. 新房间模型（自定义房间码不限长度、留空随机 6 位）+ 新前端 HomeView/RoomView。
  3. 声网双凭据（新优先，额度/鉴权失败自动切旧）；服务端 AccessToken2；客户端 token/fallback 命令。
  4. 屏幕分享 P2P（WebRTC，参考 Piik 的采集/连接思路）+ 声网兜底；桌面与 Web 观看端均可 P2P 接收。
  5. 新增 Web 仅观看端 `viewer/` 并部署到 `lume-api` 静态资源（临时 cf-origin-watch 路由）。
  6. 域名计划切阿里云 ESA CNAME（源站 CF）：已创建 cf-origin 系源站记录与 Worker 路由、完成 ESA 站点验证，但 ESA 记录因 RAM 权限不足未创建。
  7. 2026-12-20：用户提供新的 AccessKey（`C:\Users\Administrator\Downloads\AccessKey.csv`）后完成 ESA 三条记录创建、CF CNAME 切换、ESA 托管 DCV（`_acme-challenge.*` CNAME）、Let's Encrypt 证书签发（有效期至 2027-03-19），并在 CF 为 dl/watch 补 Worker routes；已验证 apex/dl/watch 三域 HTTPS 访问正常。
  8. 2026-12-20：按用户 m01427 确认引入 Piik Rust crates：vendor 化 str0m/net-tools/piik，新增 `p2p_share.rs` 原生采集+编码+str0m 发送端、`p2p-share-event` 与 4 个 Tauri 命令；前端 `P2PShareSender` 改为调用原生命令，本地预览改为占位；`cargo check` 与 `pnpm build` 通过；真机 P2P 联调待做。
  9. 2026-12-20（m02400）：移除手动切换声网按钮（仅 P2P 失败自动切换）；恢复屏幕/窗口来源选择弹窗（P2PSourceDialog）；提示统一 toast；语音区四按钮（麦克风/音量悬浮条、降噪悬浮切换、录音）；成员右键调音量；仅保留右上角红色离开；一键分享观看链接；屏幕分享入口并入语音板块。
  10. 2026-12-20（m02829/m02830）：语音模块参考 Discord 重构为连接状态 + 6 键控制坞（麦克风/扬声器/降噪/音乐/共享屏幕/录音）；所有悬浮面板（音量/降噪/音乐/成员菜单）改用 Teleport 到 body + fixed 高层级；成员收听音量上限 0–300%；新增音乐共享（系统音频或单个应用音频：vendor Piik `AudioCapture::application(pid)` + Agora 自定义音轨，命令 `voice_music_apps/status/start/stop`，事件 `voice-music-event`，hover 操作面板）；P2P 来源选择弹窗加入 Piik `capture::preview` 缩略图（命令 `p2p_preview`）。前端 `pnpm build` 与桌面端 release 构建通过（旧 exe 被占用时输出到 `src-tauri/target-alt/release/lume.exe`，并复制为 `src-tauri/target/release/lume-new.exe`）。
  11. 2026-12-20（m03739）：①P2P 原生编码升级为硬件 H.264（Media Foundation）优先，自动回退 H.264 软件/VP8 软件，并接入 Piik 自适应码率/丢帧（`capture/adaptation.rs` + `frame_dropper.rs`）；②支持暂停/恢复分享与多路同时分享（服务端 `shares[]` 最多 8 路 + `shareId` + `share-pause`；Rust `P2PShareManager` 多路 `ActiveShare` + `p2p_share_pause`；桌面端与 Web 观看端多路网格舞台、暂停/恢复按钮）；③NAT 辅助：默认路由网卡局域网 host candidate（netwatch）+ UPnP/PCP/NAT-PMP 端口映射（`portmapper`，映射变化 trickle 补发候选）；④重新构建并部署 Worker（version `e6f6b3c1-cd77-471b-89f1-299a2f5f01c9`，`wrangler.toml` 补回 `watch.chimu-claw.xyz/*` 路由，避免下次部署丢失），生产验证 watch/api 200；前端构建、viewer 构建、cargo check、server 测试均通过。真机联调仍待做。
  12. 2026-12-20（m04536）：①toast 改为界面中上方居中、胶囊形态（`components.css` `.toast-region` top-center + `.toast` 999px 圆角、ToastHost 入场从上方滑入）；②修复音乐应用列表为空：C++ `lume_share_ext_list_audio_apps` 原先在 `out==nullptr/cap<=0`（Rust 两段式查询的计数调用）时直接返回 0，改为始终枚举并去重（按 pid 与进程名，排除自身进程），无输出缓冲时只回填总数；③扬声器按钮单击静音/取消静音（`speakerMuted` + `speakerLastVolume`，通过 `voice_set_speaker_volume(0/上次音量)` 实现，滑块归零同步静音态，图标/标签同步）。
  13. 2026-12-20（m09220）：去除房间语音卡片的「P2P 优先，失败自动切声网」提示行（保留 P2P 失败自动切换逻辑）；去除首页创建/加入房间的小字说明；新增开屏动画：Web/桌面端 `SplashScreen.vue`（极光渐变、上升光点、光环、shimmer、手势提示，最短展示 1750ms 后平滑淡出，5s 兜底）+ `index.html` 内联首帧 `#initial-splash`；Android 原生层新增 `drawable/launch_screen.xml`、`values-v31/themes.xml`（`windowSplashScreenBackground/AnimatedIcon`）并在 `values/themes.xml`、`values-night/themes.xml` 设置 `android:windowBackground`。Android 端用 `p2p_share_android.rs` 桩模块保持 p2p 命令可编译（P2P 原生发送端仅 Windows）；重新生成缺失的本地 release 签名（`.qa/release/lume-release.jks`，gitignored）后构建出通用 release APK；Windows exe 因旧进程占用从 `target-alt` 产物复制为 `target/release/lume-new.exe`。
  14. 2026-12-20（m09481）：①全部字体改可爱艺术字体（`@fontsource-variable/baloo-2` + `@fontsource/zcool-kuaile`，`--font-sans`/`--font-display` 优先它们），首页「创建房间/加入房间」标题放大；②整体 UI 糖果色彩化（浅/暗 tokens 重做，HomeView 彩球/星星、渐变边框、圆角卡片）；③重写 SplashScreen.vue 与 index.html 首帧（奶油糖果风：彩色 blob、字符气泡、双环、logoColor、渐变条）；④Splash 结束进入主界面的过渡动画（App.vue .app-frame-inner blur+translateY+scale）；⑤共享期间实时预览（RoomView 每 ~1.2s 调 p2p_preview 更新 localPreviews，暂停态显示）；⑥恢复画质/帧率选项（P2PSourceDialog 加 QUALITY_PRESETS/FPS_PRESETS，p2p_share_start 传 width/height）；⑦修复 web 观看端加入房间报错（viewer App.vue 删除 `setClientRole("audience")`，rtc 模式不允许）。viewer 重新构建并 deploy（version `fa60d3d5-4ca8-41c0-82bb-5cf490a9209b`）。
  15. 2026-12-20（m09916/m09917）：①整体 UI 取色改为与 logo 一致（navy `#374254`、sky `#80d8e8`、mint `#80e4c7`、coral `#fca084`）：`tokens.css` 浅/暗主题重写并新增 `--candy-*` 变量，`base.css` logo 滤镜用 `--logo-brand-filter`，HomeView 彩球/渐变/标题与 SplashScreen 重配；②Web 观看端重做以与软件统一：`viewer/src/styles.css` 全重写、`viewer/src/tokens.css` 同步桌面 tokens、`viewer/index.html` 使用同款首帧 splash、引入相同字体（MiSans + Baloo 2 + ZCOOL KuaiLe）、`viewer/src/App.vue` 新增浅/暗主题切换（`lume:theme`）、大厅与房间模板/样式全部重写（logo 配色、卡片圆角、深色舞台）；viewer 构建并 deploy 到 Worker（version `4f027802-64bf-4fcd-a02a-1615997b0c05`），生产验证 watch 200。桌面端 release 构建（target-alt）并复制为 `src-tauri/target/release/lume-new.exe`（旧 `lume.exe` 被运行中进程占用）；Android release 构建（`pnpm tauri android build --apk --target aarch64`）通过，universal APK 62,442,126 bytes（12:06）。另：期间一次 PowerShell 相对路径误操作截断了桌面 `src/App.vue`，已从会话历史完整恢复（含第七轮过渡动画样式）。
  16. 2026-12-20（m10237）：UI 降饱和、简化。`tokens.css` 浅/暗主题改为中性纸灰底 + 单一低饱和青色强调（浅色 accent `#4c8a99`、暗色 `#8db6c2`），状态色与 `--candy-*` 全部降低饱和度；HomeView 删除漂浮气泡/星星/三色渐变背景/卡片彩色顶条/虚线提示框，卡片改 1px 边框 + 小圆角 + 轻阴影；SplashScreen 与 `index.html`、viewer `index.html` 删除 blob/字符气泡/双环/渐变条，只保留 logo 卡片 + 字标 + 细进度条；viewer `styles.css`/`App.vue` 同步简化（纯色背景、1px 边框、去除渐变与粗阴影、头像不再渐变）。构建：桌面前端与 viewer 通过；viewer deploy version `29e7bf85-f5dd-4498-babc-ddfdf8b057cc`，watch 200；Windows release 构建通过，因 `lume-new.exe` 也被占用，新产物为 `src-tauri/target/release/lume-simple.exe`；Android universal APK 重新构建通过（12:22）。
  17. 2026-12-20（m10379/m10468）：①标题栏与品牌字标改「天天开心！」；②修复 Web 观看端成员列表拉伸（头像/标签的 `app` 类与根 `.app` 冲突，改 `is-app`）；③Web 观看端新增全屏按钮（`stageRef.requestFullscreen()`）；④P2P 低延迟：str0m 关闭 BWE 平滑、音频 RTCP 报告 1s、视频发送流 `set_unpaced(true)`，viewer 与桌面接收端视频 receiver 设 `jitterBufferTarget=0`/`playoutDelayHint=0`；viewer 重新构建并部署（version `1016362b-7ce2-411f-87c2-e899cf03981d`）。
  18. 2026-12-20（m10634）：桌面端「全屏观看」从窗口内 CSS overlay 改为真正的 OS 全屏：`src/components/share/ShareStage.vue` 通过 `getCurrentWindow().setFullscreen(on)`（进入/退出/卸载时切换；Android 跳过，因 WebView 已全屏且该调用无效）；删除桌面端全屏时为标题栏/窗口圆角预留的 `top` 偏移，全屏舞台 `inset: 0`；`src-tauri/capabilities/default.json` 增加 `core:window:allow-set-fullscreen`。Android：`enterFullscreen` 时调用 `applyViewerOrientation("landscape")` 强制横屏，`exitFullscreen` 时有分享保持横屏，否则恢复 auto。构建：`pnpm exec vue-tsc --noEmit`、`pnpm run build`、`pnpm tauri build --no-bundle` 通过（`target/release/lume.exe`）。已知：Android WebView 原生 `<video>` 全屏仍被 wry `RustWebChromeClient.onShowCustomView` 立即 `onCustomViewHidden` 拦截，P2P 远端视频控件的原生全屏目前无效。
  19. 2026-12-20（m10840）：下载站改版与重新发布。`site/index.html` 整页重写为「浅色默认 + 暗色切换」的新风格（tokens 与桌面 `src/styles/tokens.css` 同源，字体 Baloo 2 Variable + ZCOOL KuaiLe 自托管，`site/assets/fonts.css` + `site/assets/fonts/`，由 `.qa/prep-site-fonts.cjs` 生成），文案改为无账号/群组/好友的房间模型；页面只放 Windows 安装包（`Lume-0.1.0-win-x64-setup.exe`，33,705,420 bytes）与 Android arm64（`Lume-0.1.0-android-arm64.apk`，62,442,158 bytes），并同步 `SHA256SUMS.txt` 与 `data-sha`。R2 桶 `lume-dl` 已替换全部对象（105 个：页面/字体/两个安装包/清单），删除了旧截图与旧 exe/apk；`site/worker/src/index.js` MIME 增加 woff2/woff；`site/worker/wrangler.toml` 由 `custom_domain` 改为两条 routes（`cf-origin-dl.chimu-claw.xyz/*`、`dl.chimu-claw.xyz/*`）后 `wrangler deploy` 成功（version `84a3a5ff-d556-44ad-92ab-0e93ac9f3fc7`）。线上验证 `https://dl.chimu-claw.xyz/`、字体 CSS/首个 woff2、logo、SHA256SUMS.txt 均 200，两个安装包 HEAD 200 且带 `attachment` 与 immutable 缓存，旧 x86_64/portable 地址 404。`site/README.md` 已同步。
  20. 2026-12-20（m00002 七项需求收尾）：代码/文档改动同第十三轮记录；本轮完成重新构建与发布。Windows NSIS 33,551,647 bytes、Android arm64 61,982,442 bytes，已覆盖 `site/downloads/` 并更新 `SHA256SUMS.txt`/`site/index.html`（链接带 `?v=` 绕过 immutable 缓存）；`lume-api` 新 version `4c6c322d-6c04-465c-b8ff-12c43d1d6083`（部署须在 `server/` 显式设 `CLOUDFLARE_ACCOUNT_ID=87d323...`，token 可用 `C:\webflu\.qa\cf-token.txt`）。线上 API/viewer 已冒烟验证，ESA 已确认在 apex/watch/dl 生效。
  21. 2026-12-20（m04703 重新构建发布）：`pnpm run build` 通过（`index-7uwXFSzL.js`）；viewer 重建内容未变；`lume-api` 新 version `8859265a-d2c6-470b-a8bc-89fc22820a9a`；Windows NSIS 33,554,731 bytes（SHA256 `374d1b6c...`）、Android arm64 重打包 61,982,442 bytes（SHA256 不变 `4dc95fe0...`）；`site/downloads/`、`SHA256SUMS.txt`、`site/index.html`（`?v=374d1b6c` / `?v=4dc95fe0`）已更新并上传 R2，`site/worker` 重新部署 version `af3c8f4d-786c-4ff0-af5b-ba95f43ac0c8`；线上下载页、安装包 HEAD 长度、SHA256SUMS、watch、api/health 全部验证通过。注意 Windows 与 Android 构建不可并行（Vite 构建锁）。
  22. 2026-12-20（m04798 Android 仍不能观看声网共享）：根因在 `src/App.vue`——`onMounted` 仅在 `desktop`（`dataset.desktop === "true"`，Android 上为 false）时调用 `initScreenShare()`，导致 Android 从未注册 `screen-event`/`screen-metrics` 监听，`remoteShares` 永远为空，`agoraShares` 为空，ShareStage/ScreenView 不挂载，原生叠加层永不收到 `screen_view_sync`。修复：`App.vue` 新增 `embedded = "__TAURI_INTERNALS__" in window`，`onMounted` 改为 `if (embedded) await initScreenShare()`（桌面端与 Android 均初始化；Android 仍不本地发起共享，仅观看）。`pnpm run build` 通过（`index-CCERR7Xn.js` 248.75 kB / `index-DG06otKr.css` 302.73 kB）；Android `pnpm tauri android build --apk --target aarch64 --split-per-abi` 通过，arm64 APK 61,982,442 bytes，SHA256 `b04d6ba09a88d7247cdb21a2e6c3357f7d450ade04dc3f0ca74c0be42bb27876`；已覆盖 `site/downloads/Lume-0.1.0-android-arm64.apk`、更新 `SHA256SUMS.txt` 与 `site/index.html`（`?v=b04d6ba0`、`data-sha`），上传 R2 `lume-dl` 并重新部署 `site/worker`（version `96f08838-ad43-4c09-8400-cbea78cba434`）；线上验证下载页哈希、APK HEAD 长度 61,982,442、SHA256SUMS 一致。
  23. 2026-12-20（m05372 七项 + m05497 自定义房间码复用）：
     - **ESA 不再缓存 HTML**：删除 ESA 站点 `195308166361200` 的 3 条缓存规则（`html-root-watch`/`html-root-dl`/`html-root-apex`，原 `BypassCache: cache_all`），`ListCacheRules` 归零；`site/worker/src/index.js` 对 html/txt/json 返回 `cache-control: no-cache`（安装包保持 immutable），重新部署 `lume-dl`（version `a064453b-0eb7-4c4e-bf07-6385ac23b797`）。线上验证：dl HTML `Cache-Control: no-cache` + `x-site-cache-status: DYNAMIC`，watch HTML `x-site-cache-status: DYNAMIC` / `CF-Cache-Status: MISS`，安装包仍 `HIT` + immutable。ESA 规则用 `%TEMP%\esa-post.ps1`（POST，Action/ExtraJson）管理；`PurgeCaches` 因权限未调通，HTML 发版后靠 no-cache 回源校验。
     - **Windows 悬浮面板被原生视频盖住**：`RoomView` 新增 `shareOverlaySuspended`（`openPop`/`peerMenu`/`sourcePickerOpen`/`agoraDialogMode` 任一打开），传给 `ShareStage :suspended` → `ScreenView` 隐藏原生叠加层；`ShareStage` 自身「更多」菜单打开时同样 suspend。
     - **共享按钮切换**：`RoomView.startShare()` 在 `iAmSharing` 时调用 `stopAllShares()`；控制坞按钮图标/文案切到「停止屏幕分享/停止共享」。
     - **全屏 / 画中画**：`ShareStage` 全屏时顶栏与 HUD 布局修复（`ShareStage` 视频下方 HUD 快捷条：麦克风/扬声器/画中画/退出，位于原生叠加层之外；`micMuted`/`speakerMuted`/`voiceJoined`/`pipSupported`/`pipActive` props + `toggle-mute`/`toggle-speaker-mute`/`toggle-pip` emits）；桌面画中画 `WebviewWindow("lume-pip", watchUrl + "&pip=1", alwaysOnTop)`，Android 画中画 `MainActivity.enterPictureInPicture()` + `lume-pip-change` 事件；Android 全屏通过 `screen_view_fullscreen` 命令 → `MainActivity.setImmersiveFullscreen` 隐藏系统栏；viewer 增加画中画（`video.requestPictureInPicture`，声网 track 转 video）与 `pip=1` 紧凑模式、全屏隐藏 header。
     - **房间号单击复制**：去掉独立复制按钮，`<button class="room-code" @click="copyRoomCode">`；移动端头部换行/排版调整（房间码不截断、状态与离开按钮重新排布）。
     - **稳定性**：`signaling.rs` 增加 12s 连接超时与 55s 无消息心跳超时重连；viewer WS 55s 无消息主动重连、`online`/`visibilitychange` 立即重连并修复重连定时器；声网 `connection-state-change` DISCONNECTED 时指数退避重新 `joinAgora`。
     - **自定义房间码复用**：`RoomDO` `/internal/create` 仅当 `peers().length > 0` 时返回 409，否则允许覆盖重建（重写 meta、清空 `shares`、10 分钟 alarm）；`/ws` 连接清 alarm，最后成员断开后 10 分钟清理。`index.ts` 409 文案改为「该房间码正在使用中，请换一个或直接加入」。
      - **构建部署**：root `pnpm build` 通过（`index-DIEpj6ry.js` 257.30 kB / `index-CLStum2k.css` 304.36 kB）；viewer `pnpm build` 通过（`index-Bj8XVqyM.js` / `index-BGP3ujEJ.css`）；`cargo check`、server 测试通过。`lume-api` version `bc0ec337-a113-4d3c-b842-88f7d4e54c5f`；Windows NSIS 33,570,515 bytes（SHA256 `d607fe29d0045616742376d6d3a5d3438dc0f855cf96a8a9811c6b1e79379593`）；Android arm64 APK 61,982,466 bytes（SHA256 `6a9725207b78a165199caf14592c8d1726d87d81f817997e07068bd56e2a212a`）；下载页 `?v=d607fe29` / `?v=6a972520`、`SHA256SUMS.txt`、R2 `lume-dl` 已更新并验证线上长度/哈希一致。
  24. 2026-12-20（m06317 七项收尾）：
      - **ESA HTML 缓存恢复**（取代第 23 条的「ESA 不再缓存 HTML」）：站点 `195308166361200` 重新创建 3 条缓存规则 `html-root-watch` / `html-root-dl` / `html-root-apex`（`EdgeCacheMode: override_origin`、`EdgeCacheTtl: 300`、`BrowserCacheMode: follow_origin`、`QueryStringMode: ignore_all`、`BypassCache: cache_all`），分别匹配 watch 全部路径、dl 根路径或 `.html`、apex 根路径；线上 HTML 由 DYNAMIC 变为 `X-Site-Cache-Status: MISS → HIT`（Age 0-1）。发版后需调用 `PurgeCaches`（`%TEMP%\esa-post.ps1 -Action PurgeCaches -ExtraJson '{"SiteId":195308166361200,"Type":"file","Content":{"Files":["https://.../"]}}'`）或等 300s TTL；新 `?v=` 安装包 URL 为独立缓存键，首次下载回源较慢（~100 KB/s），发布后应预热。`site/worker` 的 HTML `cache-control: no-cache` 保留。
      - **Android 仅全屏横屏**：`ShareStage.vue` 进入全屏时 `applyViewerOrientation("landscape")`，退出全屏 / 卸载时恢复 `auto`（不再在 `shares.length > 0` 时强制横屏）；Android 沉浸式全屏仍由全屏按钮控制。
      - **双指缩放**：`ScreenView.vue` 增加触摸双指缩放/平移（pointer events + `applyPinch`，与滚轮/双击缩放共存，`touch-action: none` 仅在可缩放并已放大时启用）。
      - **浮层打开时视频不再消失（原生层挖洞）**：`RoomView.shareOverlaySuspended` 仅保留给来源选择弹窗与声网选源弹窗（`sourcePickerOpen || agoraDialogMode !== null`），音量/降噪/音乐/成员菜单打开时不再隐藏原生视频；`ShareStage` 的 `.share-hud` 与浮层控件带 `data-screen-hole`，`ScreenView.measureHoles()` 计算可见洞矩形并随 `screen_view_sync` 发 `holes`；Rust `screen_share.rs` 把洞换算成覆盖层窗口局部坐标（`OverlayGeom.holes`），Windows `lume_share_ext_set_overlay_region` 用 `CombineRgn(RGN_DIFF)` 从原生视频区域挖掉洞，Android `ScreenShareOverlay.HoleFrameLayout` 用 `clipOutRect`/`clipRect(DIFFERENCE)` 裁剪。
      - **Android 全屏单击显隐操作栏**：`ShareStage.vue` 触摸/触控笔点击视频区切换 `barVisible`（`.share-chrome` / `.share-hud` 加 `is-idle` 隐藏），全屏进入后自动隐藏；显隐变化时 `refresh()` 让原生洞立即重新同步。
      - **画中画有画面**：viewer `.is-pip` / 全屏舞台改为 grid 单行占满（`grid-template-rows: minmax(0, 1fr)` 等），`pip=1` 紧凑模式只在连接后显示 stage；桌面 PiP 仍为 `WebviewWindow("lume-pip", watchUrl + "&pip=1", alwaysOnTop)`。
      - **深色模式白色 logo**：新增 `src/assets/lume-logo-light.png`（白色字标 + 彩色点），`HomeView`、`SplashScreen`、`App` 以及 `viewer/App.vue` 按 `html[data-theme="dark"]` 在 `logo-color` / `logo-light` 间切换。
      - **构建发布**：root `pnpm build` 通过；viewer 重建（`index-CIYjwfSW.js` / `index-DDoPGVMh.css`）；`cargo check` 与 Android 构建通过。`lume-api` version `9617f573-5e07-4ff5-86ec-909bae05e246`；Windows NSIS 33,610,871 bytes（SHA256 `2665c61f43cdd1512f1d3008f6ffe6fd1bc6cf78c813c5204a114056a41ab80c`）；Android arm64 APK 62,031,618 bytes（SHA256 `ee8a55fcfefe051241550db24b8bc652964a02663a794491cac96ee1f53bff64`）；下载页 `?v=2665c61f` / `?v=ee8a55fc`、`SHA256SUMS.txt`、R2 `lume-dl`（worker version `27caa76c-fe7f-4777-ac06-a2b54f09cd49`）已更新并验证线上长度/哈希；ESA HTML 已 purge 并确认命中新内容。
  25. 2026-12-20（m07313 下载站打不开）：根因是第 24 条发布时用 PowerShell 5.1 以 GBK 读写 `site/index.html`，整页中文被双重编码成 mojibake，且部分字符吞掉后面的 `<`，导致 `</title>` 变成 `?/title>`、`<title>` 无法闭合，浏览器把整篇 body 当作 title 文本渲染成空白页（ESA 返回的 zstd 压缩本身正常，CDP 检查本地解码文件同样空白）。修复：用 Node 以 UTF-8 从干净备份 `.qa/dl-home.html`（15:13 版）重建 `site/index.html`，重新应用 22:05 的改动（`?v=2665c61f` / `?v=ee8a55fc`、大小 32 MB / 59.1 MB、data-sha 与 `SHA256SUMS.txt` 一致），并把页面文案同步为「屏幕分享优先声网，不可用时 P2P 直连兜底」。新文件 41,970 bytes（SHA256 `ed09b0192a96a1bc24febd800acd6390acaf1ad1a0d0e4e1f50aabc6d025abea`），已 `wrangler r2 object put lume-dl/site/index.html` 并 `PurgeCaches`（TaskId `1784870617481288`）；线上验证 `X-Site-Cache-Status: HIT`、`Age` 递增、identity 41970 bytes、headless Edge 正常渲染（标题闭合、正文/H1/下载按钮都在）、安装包 SHA256 与 SHA256SUMS 一致。教训：不要用 PowerShell 5.1 默认编码改写含中文的 UTF-8 文件，改用 Node `fs.writeFileSync(..., 'utf8')` 或 `[IO.File]::WriteAllText(..., [Text.UTF8Encoding]::new($false))`；发布后必须用无头浏览器实际打开页面验证，而不是只看 curl 200/长度。
  26. 2026-12-20（m07524 语音浮层恢复 / Android 点击交互 / 静音变红）：
      - **浮层恢复原悬浮样式**：`src/components/RoomView.vue` 恢复 `popPlacement` / `popStyle` 与 `showPop(key, event)` 的 fixed 定位计算（宽 220 / 280，左右 clamp 12px，`rect.top < 320` 时向下展开）；模板改回 `<Teleport to="body">` + `.voice-popover`（带 `data-screen-hole`，保持原生层挖洞），删除 `#voice-panel-slot` 内嵌面板；CSS 恢复 `.voice-popover{position:fixed;z-index:900;width:220px;padding:12px;border-radius:14px;...box-shadow:0 18px 48px rgba(0,0,0,0.28)}`、`.voice-popover.pop-top{transform:translateY(-100%)}`、`.voice-popover.pop-music{width:280px}`，删除 `.voice-panel-slot` / `.voice-panel`。
      - **Android 点击交互**：`touchPopMode = isAndroidRuntime()`；触摸端 hover/focus 不再打开或关闭浮层（`onDockEnter` / `onDockLeave` / `scheduleHidePop` 在触摸模式直接返回）；dock 按钮统一 `@click.stop="onDockButton(key, $event)"`：第一次点击打开对应浮层，再次点击麦克风/扬声器执行 `toggleMute` / `toggleSpeakerMute`（浮层保持打开），降噪/音乐再次点击收起浮层；点击页面其他区域由 `onWindowClick`（`window` click）关闭浮层。桌面端行为不变：hover 打开浮层，点击麦克风/扬声器直接切换静音。
      - **静音按钮变红**：`.dock-btn.is-danger` 改为实心红底（`background` / `border-color: var(--danger)`、`color: var(--accent-contrast)`），并补 `:hover:not(:disabled)`、`.dock-item:focus-within`、`.active` 规则保持红色不被 hover 覆盖；`src/components/share/ShareStage.vue` 的 `.share-btn.hud-btn.is-off` 同步改为红底白字（`#c8564c`，hover `#b44a41`）。
      - **构建发布**：root `pnpm build` 通过（`dist/assets/index-BH_z7Db1.js` 260.23 kB / `index-kYEnq0wZ.css` 305.23 kB）；Android `pnpm tauri android build --apk --target aarch64 --split-per-abi` 通过，arm64 APK 62,031,618 bytes（SHA256 `8d697dddcec33175ab838bf1b63c625a8c8803085e2ee4f2d87d189af4eab085`，已确认 `liblume_lib.so` 内嵌新 bundle）；Windows `pnpm tauri build` 通过，NSIS 33,610,650 bytes（SHA256 `9f1bdf3574a8c5fe7723a656644d00d1d765bfbe525c7f60fca350a210287cca`）；下载页 `?v=8d697ddd` / `?v=9f1bdf35`、大小 59.2 MB、`SHA256SUMS.txt` 与 R2 对象已更新，`PurgeCaches` TaskId `1784873201172488`；线上页面/哈希/HEAD 长度验证一致，两个安装包预热后 `X-Site-Cache-Status: HIT` 且下载文件 SHA256 与页面一致。
  27. 2026-12-21（m00002 网页端两项）：
      - **网页端无法观看屏幕分享**：根因是网页观看端以声网 `rtc` 模式 + audience 加入，桌面原生分享端为 `live` 模式 host，audience 不接收 host 视频且 rtc 模式下 `setClientRole` 报错；修复为观看端 `createClient({ mode: "live", codec: "vp8" })` 并 `setClientRole("host")`，重新入会时也重设角色。另修复声网屏幕流匹配：`agoraTrackKeyFor` / `entryMatchesAgoraUid` 同时按 `agoraUid` 与 `sharerId` 匹配，兼容原生端数字 uid 与 Web 端字符串账号 uid（E2E 用 `agoraUid=1234567` 模拟原生数字 uid 验证通过）。
      - **补齐网页端语音沟通**：`viewer/src/App.vue` 新增麦克风采集/发布/取消发布/静音逻辑（`enableMic`、`toggleMic`、`stopMic`、`closeLocalMic`，重连后自动重发布），语音面板加「开启麦克风/静音/关闭麦克风」按钮与权限/设备错误提示；`server/src/index.ts` 观看端 token privileges 改为 `{1:3600, 2:3600}`（允许发布音频、禁止视频）。
      - **成员列表去重**：观看端 `otherPeers` 排除自己，避免自己同时出现在成员列表与固定自身行。
      - **构建部署与验证**：viewer `pnpm build` 通过（`index-DWi3Sp2n.js` / `index-Ddh1DpPf.css`），`lume-api` version `c0629c6a-ff97-47a6-88b6-74a24034a0a6`。无头 Chrome（fake media）E2E 通过：网页端入房「语音已连接」、开麦成功（按钮变「麦克风静音/关闭麦克风」）、观看 host 的 640×360 屏幕视频、房间声音按钮可用、host 收到网页端音频（remoteAudio=1）且未收到网页端视频（remoteVideo=0）。真实设备麦克风权限弹窗未在自动化中验证（ego 浏览器无法自动授权）。
  28. 2026-12-21（m00898 信令重连中且没画面）：根因是 `watch.chimu-claw.xyz` 走阿里云 ESA 时 WebSocket Upgrade 被丢弃（`curl --http1.1` 带 Upgrade 头得到 `426 Upgrade Required` + `X-Swift-Error: orig response 4XX`，Server: ESA），而 apex `chimu-claw.xyz` 与 `cf-origin*` 的 WS 握手 101 正常；HTTP API（建房/token）在 watch 上正常。修复：`viewer/src/api.ts` 新增 `roomWsUrls()`，在 `watch.<apex>` 主机下给出 `[同源, cf-origin-watch.<apex>, cf-origin.<apex>]` 候选；`viewer/src/App.vue` 的 `connectSocket()` 依次尝试候选、连接超时 6s、成功后记住可用地址（`wsPreferredUrl`）、失败切换下一个、断开后回到优先地址；清理时清定时器。viewer 构建通过（`index-bvgB7htF.js` / `index-DkPRpdSd.css`），`lume-api` 部署 version `327696b5-e18e-4eb0-a175-ec947f3e1adf`；ego 浏览器在 `watch.chimu-claw.xyz` 入房后显示「信令已连接 / 语音已连接」，模拟房主 `share-start` 后正常显示分享条目与「等待声网画面…」（信令链路恢复）。注意 ESA 套餐限制：如需在 ESA 上原生支持 WS 需在控制台开启 WebSocket（Entrance 套餐不支持）。
- 旧方案（已否决）：
  - 固定群组 + 长期语音频道 + 账号登录体系（被用户 m00002 取消）。
  - Cloudflare-only DNS（用户要求改阿里云 ESA；CF 保留为源站 Worker）。
  - P2P 优先、声网兜底（m01427 阶段方案，已按 2026-12-20 用户要求改为声网优先、P2P 兜底）。
  - 单纯声网屏幕分享（在 P2P 优先阶段被否决；本轮恢复声网优先并保留 P2P 兜底）。
   - `lume-dl` 的 `dl.chimu-claw.xyz` custom domain 绑定（与 ESA CNAME 冲突，改为 Worker routes）。
