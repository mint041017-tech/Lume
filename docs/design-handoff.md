# Lume 实现交接说明（重构后）

## 总体架构

```
┌──────────────────────────── Windows / Android 客户端（Tauri 2） ───────────────────────────┐
│  Vue 3 前端（src/）                                                                       │
│   App.vue → HomeView（创建/加入房间） / RoomView（房间、成员、语音、屏幕分享）              │
│   ├─ room.ts      房间 REST + WS 命令封装（invoke → Rust）                                │
│   ├─ p2pShare.ts  P2P 屏幕分享兜底：Piik 原生发送 + RTCPeerConnection 接收               │
│   ├─ screenShare.ts 声网屏幕分享（默认）状态与命令                                        │
│   └─ 通过 Tauri invoke 调 Rust；音视频帧不经过 Vue/IPC                                     │
│  Rust 侧（src-tauri/src/）                                                                 │
│   api.rs        Cloudflare API（config/identity/room/rtc token/fallback token）          │
│   signaling.rs  WebSocket 连接房间 Durable Object（tokio-tungstenite）                    │
│   commands.rs   暴露给前端的 Tauri 命令                                                   │
│   voice_extras / agora  C++ 声网语音 SDK（Windows / Android）                              │
│   screen_share.rs 原生声网屏幕分享（默认）                                                 │
└───────────────────────────────────────────────────────────────────────────────────────────┘
                 │ HTTPS / WSS
                 ▼
┌──────────────────────────── Cloudflare Worker `lume-api` ────────────────────────────────┐
│ index.ts  /api/config /api/identity /api/rooms 等；静态资源（server/public-viewer）        │
│ RoomDO（Durable Object，SQLite） room.ts：房间生命周期、成员、WS 广播、signal 转发、        │
│                                          share-state、声网 token 轮换支持                   │
│ agora_token.ts  AccessToken2 生成（RTC）                                                   │
└───────────────────────────────────────────────────────────────────────────────────────────┘
                 ▲ HTTPS / WSS / Agora
┌──────────────────────────── Web 观看端 `viewer/` ────────────────────────────────────────┐
│ App.vue：输入/URL 房间码 → WS → 声网 live 模式 host（听语音+看声网屏幕+开麦发言）           │
│          声网按 agoraUid/sharerId 匹配屏幕流；声网不可用时 P2P recvonly 兜底；不可分享屏幕   │
│ 静态部署：由 `lume-api` Worker assets 提供（public-viewer）                                │
└───────────────────────────────────────────────────────────────────────────────────────────┘
```

## 用户需求（已确认，m00002 / m00159）

1. 取消登录/注册/群组/好友等旧设计；打开应用直接显示创建房间或加入房间。
2. 房间码自定义：中文/英文/数字任意组合，不限长度；留空随机 6 位字母数字。
3. 语音走声网；屏幕分享声网优先，声网不可用时桌面端改用 P2P 直连（参考 Piik）兜底。
4. 双声网凭据：新 AppID `ec034ce8ad904d82b2b3ea0c3c809c93` / 证书 `7ccd75999b9c4eabba36c986c3720d24` 优先；旧凭据备用；额度/鉴权类失败自动切换。
5. 域名：`chimu-claw.xyz`、`dl.chimu-claw.xyz`、`watch.chimu-claw.xyz` 走阿里云 ESA（CNAME 接入），源站 Cloudflare（`cf-origin*` 主机）。ESA RAM 写权限待用户授予。
6. Web 观看端：看屏幕 + 听语音 + 可开麦发言（2026-12-21 m00002 补齐语音沟通）；不可分享屏幕。
7. 不明确处先询问用户。

## 后端（server/）

- `src/index.ts`：Worker fetch 路由；`/api/config` 返回 `{ ok, product, stunServers, agoraCredentials: [{ credential, appId }] }`（primary/backup，不含证书）；`/api/identity`；`/api/rooms`（创建/查询）；token/fallback；WS upgrade → Durable Object；静态资源由 ASSETS 提供，`run_worker_first = ["/api/*"]`。
- `src/room.ts`：RoomDO 管理房间状态（房间码、成员、屏幕分享状态 `shares[]` 含 `agoraUid`、信令转发）。
  - 房间码校验规则见 `room_code.ts`（不限长度、支持中文英文数字；空 → 6 位随机 `[A-Za-z0-9]`）。
  - 消息类型：join / room-state / peer-joined / peer-updated / peer-left / share-state / signal / signal-error / voice-*。
  - `signal` 只做定向转发（to）；无效目标回 `signal-error`。
- `src/agora_token.ts`：AccessToken2（RTC）本地生成，支持 `buildRtcToken({ appId, appCertificate, channelName, account, ttlSeconds, ... })`。
- `wrangler.toml` 注意：`routes` 必须在 `[assets]`、`[[durable_objects.bindings]]` 之前。
  - routes：`chimu-claw.xyz/api/*`、`cf-origin.chimu-claw.xyz/api/*`、`cf-origin-watch.chimu-claw.xyz/*`。
  - DO：`ROOM` → `RoomDO`，migration v1 sqlite。
  - assets：`./public-viewer`（viewer 构建产物）。
- 本地：`cd server; pnpm dev`（wrangler dev 127.0.0.1:8787）；测试 `cd server; pnpm test`（7 项已通过）。
- 部署：`cd server; pnpm exec wrangler deploy`；secrets 已设置 5 个（两套 Agora AppID/证书 + TTL）。
- `.dev.vars` 保存主/备凭据；不提交、不外泄。

## 客户端（src/ + src-tauri/）

### 前端（Vue 3）

- `src/main.ts`：挂载 App，`detectDesktopHost()`、`initTheme()`，引入样式与字体。
- `src/App.vue`：启动并行加载 config/identity/apiBaseUrl；支持 `?room=` 自动验证并进入；`AppChrome` 仅桌面端；初始化/销毁屏幕分享模块；`HomeView`/`RoomView` 切换。
- `src/components/HomeView.vue`：
  - 创建房间：自定义房间码（可空）→ `api.roomCreate(code)`；错误码 `room_exists`、`invalid_room_code` 中文提示。
  - 加入房间：`api.roomGet(code)`；错误码 `room_not_found`。
  - 昵称编辑：`api.identitySetName`；主题切换 `useTheme()`。
  - 显示 Web 观看链接（`https://watch.chimu-claw.xyz/?room=...` 或当前 API 主机 + `/?room=...`）。
- `src/components/RoomView.vue`：
  - 房间 WS：`wsConnect("app")`；事件 `room-event` / `ws-status` / `voice-event`；自动重连、手动重连按钮；心跳；离开时 teardown。
  - 语音：`joinVoice()`（`voiceJoin` 命令）、`toggleMute`（麦克风按钮单击静音）、麦克风/扬声器音量悬浮面板、降噪等级悬浮切换、录音按钮、内嵌屏幕分享按钮；处理 `credentialFallback`、`credentialSwitched`、`tokenRenewed`、`tokenRenewFailed`、`error`、`left`。
  - 提示统一为 `src/lib/toast.ts` 的 `toast()`（`ToastHost.vue` 渲染）；成员右键菜单可调该成员收听音量（`voice_set_user_volume`）。
  - 屏幕分享：
    - 声网默认：`startShare()` 打开 `ScreenShareDialog` 选源 → `startScreenShare(sourceId, options)` → `announceAgoraShare(name)`（`sendShareStart("agora", name, shareId, agoraUid)`，`agoraUid` 取自 `screen_share_state` 的本地 Agora uid）；本地预览与远端 ShareStage 通过 `agoraShares` 映射。
    - P2P 兜底（多路，仅桌面 Windows）：声网启动/发布失败、语音未连接或观看端请求（`agora-unavailable`）时 `fallbackAgoraToP2P(reason, preferredTitle)` 停掉声网分享并按标题/主屏自动选源 → `P2PShareSender` → `sendShareStart("p2p", sourceName, shareId)`；`senders` + `senderByShareId` 管理多路；`togglePauseShare`（`p2p_share_pause` + `sendSharePause`）；`stopShareById`/`stopAllShares`。原生命令事件 `p2p-share-event`（含 `shareId`）在 `P2PShareSender` 中消费；`p2p_signal` 转发观看端 offer/ice/fallback-needed。
    - P2P 接收（多路）：`syncShares()` 对比 `shares[]` 与 `remoteP2p`，为每路 `P2PShareReceiver(sharerId, shareId, ...)` 建立独立接收器（`receiverByKey`）；onStream → `remoteP2p` entry 的 `stream`，onFallbackNeeded → 该路 `fallback-needed`；`shareId` 用于信令路由（`senderByShareId` / 按 `shareId` 匹配 receiver）。
    - 舞台：`stage-grid` 显示声网路（`ShareStage`，`.stage-item.agora-stage`，`ShareStage` 撑满格子）与 P2P 路（本地含暂停/恢复、停止、编码/硬件/码率/直连数标签；远端含暂停遮罩、连接中占位）。
    - 状态对象使用 `shallowRef`/普通 `ref` 混合，避免 Vue 深层解包；离开时 `stopAllShares()` + 清理所有 receiver + `voice_leave`。
  - 本地 P2P 预览：原生采集无 MediaStream，舞台显示占位文案（`local-capture-placeholder`）；远端 P2P 仍由 `setRemoteVideoEl`/`applyStream` 渲染。
- `src/lib/room.ts`：所有 Tauri 命令封装与类型（AppConfig、LocalIdentity、RoomStatus、PeerInfo、ShareInfo、RoomEvent、VoiceJoinInfo 等）。
- `src/lib/p2pShare.ts`：
  - `P2PShareSender`：Tauri 原生命令封装（`p2p_share_start({sourceId,fps:30,bitrate:4000000,stunServers})` → `{shareId,sourceName,fps,bitrate,codec,hardware}`、`p2p_share_stop(shareId?)`、`p2p_share_pause(shareId,paused)`、`p2p_signal({from,data})`）+ `listen("p2p-share-event")`；`start(sourceId?)` 无参时通过 `p2p_sources` 选第一个可用源；`handleSignal(from,data)` 转给 Rust；回调 `onPeerState`、`onFallbackNeeded`、`onEnded`；状态含 `shareId`、`phase`、`sourceName`、`connected`、`totalPeers`、`paused`、`codec`、`hardware`、`bitrate`。
  - `P2PShareReceiver`：`RTCPeerConnection` + `addTransceiver("video", { direction: "recvonly" })`，offer → 分享者（带 `shareId`），处理 answer/ICE/error；失败回调 `onFallbackNeeded`；每路独立实例。
  - 信令 kinds：offer / answer / ice / fallback-needed / agora-unavailable / error，带 `session` 与 `shareId`。
- `src/components/ScreenShareDialog.vue`：声网分享源选择（`screenSources`）与选项（fps、尺寸、游标、音频）；`:busy`、`:error`；emit `start(sourceId, options)` / `close`。
- `src/components/ScreenView.vue`、`share/ShareStage.vue`、`share/SwitchSourceDialog.vue`：声网屏幕流窗口渲染与切换源/暂停等操作（沿用既有成熟实现）。
- 样式 `src/styles/{tokens,base,components}.css`，主题 `lib/theme.ts`。

### Rust（src-tauri/）

- `src/lib.rs`：初始化 Tauri、状态 `AppState { api, identity, voice, screen }`、注册新命令（无登录/群组命令）。
- `src/api.rs`：`ApiClient`（base url、config、identity、room create/get、ws ticket、rtc token、fallback token）；REST 错误统一返回给前端。
- `src/signaling.rs`：`SignalHandle`（tokio 任务 + 通道）；连接 WS、监听消息并 emit 到前端、发送、断开。
- `src/commands.rs`：
  - identity/room/ws/token commands。
  - 屏幕分享（声网默认）：`screen_sources`、`screen_share_start`、`screen_share_stop`、`screen_share_state`、`screen_share_pause`、`screen_share_resume`、`screen_share_switch_source`、`screen_share_audio_suppress`、`screen_share_set_snapshot_allowed` 等，委托 `ScreenShareManager`。
  - 语音：`voice_join` / `voice_leave` / `voice_toggle_mute` 等（使用 `voice_extras` + `agora`）。
  - 凭据轮换在服务端/客户端逻辑：客户端拿主用 token 加入失败（额度/鉴权类错误）时调用 fallback token 命令切换；Token 到期自动续签。
- `src/agora/`：Agora C++ native 引擎（Windows `native/src/lume_agora.cpp`，Android `AgoraVoice.kt` 与 C++）；语音是主路径。
- `src/screen_share.rs`：声网屏幕分享（Windows/Android 源枚举、采集、发布）；作为默认分享路径，并暴露本地 Agora uid 供观看端匹配。
- `src/p2p_share.rs`：Piik 原生采集/编码（`piik_native::capture`；H.264 硬件 Media Foundation 优先，回退软件 H.264/VP8，`capture/adaptation.rs` 自适应码率/丢帧）+ str0m SDP answer/ICE/DTLS/SRTP 发送端；`P2PShareManager` 多路 `ActiveShare`，事件 `p2p-share-event`；命令 `p2p_sources`/`p2p_preview`/`p2p_share_start`/`p2p_share_stop`/`p2p_share_pause`/`p2p_signal`；NAT 辅助：`preferred_local_ip`（netwatch）+ `portmapper`（UPnP/PCP/NAT-PMP）端口映射与 trickle 候选；已由 `lib.rs` 注册与托管，`main.rs` 入口处理 `capture::worker_entry()` 与 `Runtime::new()`。
- 依赖与构建：`vendor/piik`、`vendor/str0m`、`vendor/net-tools`（来源见 project-memory 5.2）；Windows 构建需 vcpkg libvpx 与 `VPX_LIB_DIR`/`VPX_INCLUDE_DIR`/`VPX_VERSION`/`VPX_STATIC` 环境及 perl/nasm/cmake PATH。`cargo check`（lib+main）已通过；`cargo build` 进行中/待确认。
- 未完成/注意：Piik 自有 `peer/preparation` 组网未并入，P2P 采用标准 WebRTC SDP 与浏览器观看端互通；接收端保持 WebView2/浏览器 `RTCPeerConnection`；Android 默认走声网分享，不支持 P2P 原生发送端。
- 工具链：cargo/rustc 在 `C:\Users\Administrator\.cargo\bin`（1.100.1）；运行前设置 PATH。
- 构建验证：`cargo check --manifest-path src-tauri\Cargo.toml` 已通过（含 lib+main，仅 warnings）；完整链接/打包与真机联调待验证。

## Web 观看端（viewer/）

- `viewer/src/App.vue`：
  - 大厅：输入房间码或 URL `?room=`/`/room/<code>`；检查房间存在（`/api/rooms`）；校验后可进入。
  - 连接房间 WS（role "viewer"），接收房间状态；成员列表用 `otherPeers` 排除自己避免重复显示。**信令主机回退（2026-12-21 m00898）**：`viewer/src/api.ts` 的 `roomWsUrls()` 在同源之外，对 `watch.<apex>` 追加 `cf-origin-watch.<apex>` / `cf-origin.<apex>` 候选（阿里云 ESA 会丢弃 WebSocket Upgrade 头，源站返回 426）；`App.vue` 的 `connectSocket()` 按候选重试（6s 连接超时）、成功后用 `wsPreferredUrl` 记住可用地址，失败切换下一个。
  - 声网：`AgoraRTC.createClient({ mode: "live", codec: "vp8" })` + `setClientRole("host")`（live 模式 host 才能订阅 host 发布方的屏幕视频；重连/重新入会时重设角色），用主凭据 token 入会（join 失败按错误切换备用凭据）；订阅远端音频并播放（`setupAudio`，处理 autoplay 限制 `soundBlocked`、静音按钮）；订阅屏幕视频（`setupVideo`，按分享项 `agoraUid` **或** `sharerId` 匹配远端 uid，`agoraTrackKeyFor`/`entryMatchesAgoraUid` 兼容原生端数字 uid 与 Web 端字符串账号 uid）。
  - 语音沟通（2026-12-21 m00002）：语音面板支持「开启麦克风 / 麦克风静音 / 关闭麦克风」；`enableMic` 用 `AgoraRTC.createMicrophoneAudioTrack()` 采集并 `publish` 到频道，`toggleMic` 切换 `setEnabled`，`stopMic`/`closeLocalMic` 取消发布并释放；权限被拒/无设备/被占用等错误提示；WS 重连重新入会时自动重新发布本地麦克风。服务端观看端 token privileges 为 `{1:3600, 2:3600}`（允许发布音频、禁止视频）。
  - P2P 兜底（多路）：`syncShares()` 处理 `shares[]`，声网分享直接订阅屏幕流；`mode === "p2p"` 时每路 `ShareEntry` + `P2PRuntime`（独立 `RTCPeerConnection`、`shareId`）；向 `sharerId` 发带 `shareId` 的 offer，处理 answer/ICE 按 `shareId` 分发；9 秒未 connected → 该路 `fallbackToAgora()`；`signal-error` 也触发 fallback；暂停态显示“分享已暂停”。网格舞台同时显示多路。
  - 仍不可分享屏幕（无屏幕采集逻辑）；网页端音频与视频均由声网房间承载。
- 构建/部署：`cd viewer; pnpm build`（`vite.config.ts` 的 `outDir` 为 `../server/public-viewer`，直接写入 Worker 静态资源目录）；`cd server; pnpm exec wrangler deploy`。
- 观看端 URL：`https://watch.chimu-claw.xyz/?room=<编码后的房间码>`（当前 ESA 未切换时可用 `https://cf-origin-watch.chimu-claw.xyz/?room=...` 验证）。注意：watch 经 ESA 时不支持 WebSocket Upgrade（HTTP 426 `expected_websocket`，HTTP API 正常），观看端通过 `roomWsUrls()` 自动回退到 `cf-origin-watch.chimu-claw.xyz` / `cf-origin.chimu-claw.xyz` 建立信令；桌面端信令用 apex `chimu-claw.xyz`（WS 正常）。

## 域名 / 阿里云 ESA

- ESA 站点已创建并验证：SiteId `195308166361200`，SiteName `chimu-claw.xyz`，CnameZone `floatweed.com`，InstanceId `esa-site-c0yo2ouel7nk`，active。
- 验证 TXT：`_esaauth` = `verify_c2c62bc27841b22c8fb6103bda492baf`（CF 已添加）。
- 配置已完成（2026-12-20）：
  - ESA 记录（通过 OpenAPI 创建，使用用户提供的新 AccessKey）：`chimu-claw.xyz` → `cf-origin.chimu-claw.xyz`，`dl.chimu-claw.xyz` → `cf-origin-dl.chimu-claw.xyz`，`watch.chimu-claw.xyz` → `cf-origin-watch.chimu-claw.xyz`；均代理，RecordCname 为 `<host>.floatweed.com`。
  - Cloudflare DNS：`@`、`dl`、`watch` 均为 DNS-only CNAME 指向对应 ESA RecordCname；`cf-origin.chimu-claw.xyz`（id `656b99e135dd43e64c8183de9923fee6`）、`cf-origin-dl.chimu-claw.xyz`（id `610dd888606d32e6581f687e97c87afd`）、`cf-origin-watch.chimu-claw.xyz`（id `964c10fcc2cd021e69a9bdbc4d1bef24`）为 AAAA `100::` proxied；`_esaauth` TXT；`_acme-challenge.<host>` DNS-only CNAME → `<host>.195308166361200.dcv.aliyun-esa.com`（ESA 托管 DCV，续签必需）。
  - CF Worker routes：`chimu-claw.xyz/*` → chimu-blog；`chimu-claw.xyz/api/*`、`cf-origin.chimu-claw.xyz/api/*`、`cf-origin-watch.chimu-claw.xyz/*`、`watch.chimu-claw.xyz/*` → lume-api；`cf-origin.chimu-claw.xyz/*` → chimu-blog；`cf-origin-dl.chimu-claw.xyz/*`、`dl.chimu-claw.xyz/*` → lume-dl。无 CF custom domain 绑定。
  - 证书：Let's Encrypt 免费证书（SAN 覆盖三域，到期 2027-03-19）。
  - 验证：`https://chimu-claw.xyz/`、`https://chimu-claw.xyz/api/config`、`https://dl.chimu-claw.xyz/`、`https://watch.chimu-claw.xyz/`（含 JS/CSS 资源与 `/api/config`）全部 200。
  - 注意：ESA 回源保留客户端 Host，因此 dl/watch 必须在 CF 有对应 Worker routes，否则 CF 返回 1000（DNS points to prohibited IP）。
- 相关脚本：`%TEMP%\esa-debug.ps1`（签名调用 ESA OpenAPI）、`%TEMP%\esa-api.ps1`、`%TEMP%\esa-call.ps1`。

## 待办清单（按优先级）

1. ~~前端 `pnpm build` 类型检查/构建~~ 已通过。
2. Rust `cargo check` 确认（后台任务）；后续完整 `cargo tauri build` 与真机联调。
3. 更新 `docs/project-memory.md`、`docs/design-handoff.md`（本文件已完成）。
4. ~~ESA 记录、CNAME 切换与证书；验证 apex/dl/watch 通过 ESA~~ 已完成（2026-12-20）。
5. 真机验证：
   - 桌面 Windows：创建/加入房间（含中文长房间码）、声网语音、声网屏幕分享（默认）、声网失败切 P2P 直连兜底（Piik 原生采集 + str0m 发送）、备用凭据切换。
   - Android：同上（声网屏幕分享；不支持 P2P 原生发送端；房间码完整显示）。
   - Web 观看端：`watch` 域名进入，声网听语音 + 按 `agoraUid` 看声网屏幕，声网不可用时 P2P 观看兜底。
6. ~~把 P2P 发送端替换为 Piik 原生 Rust 采集/str0m~~ 已按 m01427 集成（待真机联调）。
7. 清理旧的 `.dev.vars` 无关项，并在 README/部署说明记录新域名与证书续签依赖（`_acme-challenge` CNAME 勿删）。

## 2026-12-20 第三轮改动（m02829 / m02830）

- 语音模块 Discord 风重构：`RoomView.vue` 语音卡片改为连接状态头（`.voice-hero`）+ 6 键控制坞（`.voice-dock`：麦克风、扬声器、降噪、音乐、共享屏幕、录音）；麦克风单击静音、hover 出音量条；扬声器/降噪/音乐 hover 出面板。
- 悬浮面板置顶：所有 hover 面板与成员右键菜单通过 `<Teleport to="body">` + `position: fixed` + z-index 900/950 渲染，不再被侧栏 overflow 裁剪。
- 成员收听音量 0–300%：成员右键滑块 `max=300 step=5`；`commands.rs` 的 `voice_set_user_volume` clamp 为 0..=300。
- 音乐共享：Rust 命令 `voice_music_apps` / `voice_music_status` / `voice_music_start` / `voice_music_stop`，事件 `voice-music-event`；Piik `AudioCapture::application(pid)` 采集单应用 loopback 或系统 loopback → PCM16 → Agora 自定义音轨（`lume_agora.cpp` 新 C API）。前端在音乐 hover 面板选择“系统音频”或某个应用。
- 屏幕分享预览：Rust 命令 `p2p_preview(source_id)` 调用 Piik `capture::preview` 返回 JPEG data URL；`P2PSourceDialog.vue` 串行/双并发加载 16:9 缩略图。
- 构建：`pnpm build`、`cargo build --release` 通过；旧 `target/release/lume.exe` 被运行中进程占用，新产物在 `target-alt/release/lume.exe` 并复制为 `target/release/lume-new.exe`。
- Piik 可继续引入的候选（后续）：快捷键与按键说话（`windows_hotkeys.rs`）、远程控制/手柄（`input/`）、摄像头/OBS WHIP。

## 2026-12-20 第四轮改动（m03739）

- 硬件 H.264 + 自适应：P2P 发送端编码顺序 H.264 硬件（Media Foundation）→ H.264 软件 → VP8 软件；`capture/adaptation.rs` 做码率/丢帧自适应；`P2PShareStart` 返回 `shareId/sourceName/fps/bitrate/codec/hardware`；`p2p-share-event` 含 `bitrate`/`share` 事件。
- 暂停/恢复 + 多路：Rust `P2PShareManager.shares: HashMap<shareId, ActiveShare>`，每路独立 `stop_tx/pause_tx/control`；命令 `p2p_share_pause(shareId?, paused)`；服务端 `room.ts` 改为 `shares[]`（最多 8 路，`shareId` 全局唯一、`share-pause`），兼容旧 `share` 字段；桌面端 `RoomView.vue` 与 Web 观看端 `viewer/src/App.vue` 支持多路网格舞台与暂停/恢复/单路停止。
- NAT 辅助：`p2p_share.rs` 用 netwatch 取默认路由网卡局域网 IP 作 host candidate；`portmapper::Client` + `netwatch::interfaces::HomeRouter` 做 UPnP/PCP/NAT-PMP 端口映射，映射地址晚到/变化时以 trickle ICE 追加候选。
- 部署：Worker `lume-api` version `e6f6b3c1-cd77-471b-89f1-299a2f5f01c9`（含多路房间逻辑与新版观看端资源）；`wrangler.toml` 补上 `watch.chimu-claw.xyz/*` 路由（之前仅通过 API 添加，`wrangler deploy` 会覆盖掉）；生产验证 `https://watch.chimu-claw.xyz/` 与 `/api/config` 200。
- 验证：viewer `pnpm build`、根目录 `pnpm run build`、`cargo check --lib`、server `pnpm test` 全部通过；`cargo build --release` 与真机联调待做。

## 2026-12-20 第五轮修复（m04536）

- toast：全局 `.toast-region` 定位改为顶部居中（`top: 18px; left: 50%; transform: translateX(-50%)`），`.toast` 改为胶囊（`border-radius: 999px`、横向 inline-flex 居中、`padding: 9px 18px`）；入场动画从上方滑入；移动端同步为顶部居中。
- 音乐应用识别：修复 `src-tauri/native/src/lume_share_ext.cpp` 的 `lume_share_ext_list_audio_apps` 计数调用提前返回导致 `voice_music_apps` 永远为空的问题；现始终枚举默认渲染设备的音频会话，按 pid/进程名去重并排除自身进程。
- 扬声器静音：`RoomView.vue` 扬声器按钮单击 `toggleSpeakerMute()`（静音存上次音量并设为 0，再点恢复；手动滑块 >0 取消静音、=0 进入静音），按钮图标/标签/危险色与 `aria-pressed` 同步。

## 2026-12-20 第六轮改动（m09220）

- 移除房间语音卡片中的「空闲 / P2P 优先，失败自动切声网」提示行（删除 `.voice-share-row` 模板与样式、`remoteShare`/`shareActiveLabel` computed）；P2P 失败自动切换声网的逻辑不变。
- 移除首页创建/加入房间表单下的小字注释。
- 开屏动画：
  - 发版前端 `src/components/SplashScreen.vue`：深色极光背景 + 光点上升 + 呼吸/扩散光环 + logo 模糊缩放进入 + 光扫 shimmer + 进度条；`App.vue` 用 `splashVisible` + `SPLASH_MIN_MS = 1750` 控制最短展示时长，`boot()` 完成后平滑淡出（缩放+模糊），5 秒兜底隐藏；`prefers-reduced-motion` 降级。
  - `index.html` 内联 `#initial-splash` 作为 WebView 首帧静态开屏（深色背景 + `lume-logo-light.png` + 「语音 · 屏幕分享」），`main.ts` 挂载后移除。
  - Android 原生层：`res/drawable/launch_screen.xml`（`@color/launch_background` + 居中应用图标）、`values-v31/themes.xml` 配置 `windowSplashScreenBackground` / `windowSplashScreenAnimatedIcon` / `windowSplashScreenAnimationDuration`，`values/themes.xml` 与 `values-night/themes.xml` 的 `Theme.lume` 设置 `android:windowBackground`。
- 构建：`pnpm exec vue-tsc --noEmit`、`pnpm run build` 通过；旧 `target/release/lume.exe` 被运行中的 Lume 进程占用（os error 5），使用 `CARGO_TARGET_DIR=src-tauri/target-alt` 执行 `pnpm tauri build --no-bundle` 生成 `src-tauri/target-alt/release/lume.exe`（46,441,472 bytes），并复制为 `src-tauri/target/release/lume-new.exe`。
- Android：`pnpm tauri android build --apk --target aarch64` 需 `ANDROID_HOME`/`NDK_HOME`/`JAVA_HOME` 与 Rust Android targets；Android 不启用 `p2p_share.rs`（经 `p2p_share_android.rs` 桩模块注册同名空/占位命令），`voice_music_apps` 在 Android 返回空列表。本地 release 签名位于 `.qa/release/lume-release.jks`（`keystore.properties` 已指向并重新生成，均被 gitignore）。产物：`src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk`（59,984,526 bytes，2026-12-20 10:59，V2 已签名）。

## 2026-12-20 第七轮改动（m09481）

- 可爱字体与糖果 UI：`package.json` 加 `@fontsource-variable/baloo-2` / `@fontsource/zcool-kuaile`（`main.ts` import），`tokens.css` 的 `--font-sans`/`--font-display` 优先这两套并补齐 `--candy-*`；浅/暗主题重做为糖果色；HomeView 加彩球/星星、渐变边框、大号标题；首屏按钮「创建房间/加入房间」字号放大。
- 开屏动画重写：`SplashScreen.vue` 奶油糖果风（彩色 blob、字符气泡、双环、`lume-logo-color.png`、渐变条），`index.html` 的 `#initial-splash` 首帧同步；`App.vue` 的 `.app-frame-inner` 加模糊+位移+缩放过渡动画。
- 屏幕共享实时预览：`RoomView.vue` 对本地发送端每 ~1.2s `invoke("p2p_preview")` 更新 `localPreviews`（暂停时显示暂停态）。
- 画质/帧率选项恢复：`P2PSourceDialog.vue` 加 QUALITY_PRESETS / FPS_PRESETS，`p2p_share_start` 增加 `width`/`height` 参数（默认 1920×1080）并传给 `capture::Settings`；`p2pShare.ts` 的 start options 扩为 `{fps,bitrate,width,height}`。
- 修复 Web 观看端加入房间：`viewer/src/App.vue` 删掉 `await client.setClientRole("audience")`（RTC 模式不支持，会抛 INVALID_OPERATION）；viewer 重建并 deploy 到 Worker（version `fa60d3d5-4ca8-41c0-82bb-5cf490a9209b`）。
- 构建：`pnpm exec vue-tsc --noEmit`、`pnpm run build`、`cd viewer && pnpm build`、`cargo check --lib` 通过。

## 2026-12-20 第八轮改动（m09916/m09917）

- UI 取色与 logo 对齐：主色 navy `#374254`、sky `#80d8e8`、mint `#80e4c7`、coral `#fca084`。`src/styles/tokens.css` 浅/暗主题与 `--candy-*` 变量重写；`base.css` 的 logo 滤镜改用 `--logo-brand-filter`；HomeView 背景/卡片/标题与 SplashScreen、`index.html` 首帧同步换色。
- Web 观看端与客户端视觉统一：`viewer/src/styles.css` 重写，`viewer/src/tokens.css` 复制桌面 tokens，`viewer/src/main.ts` 引入相同字体（MiSans + Baloo 2 + ZCOOL KuaiLe）与共享样式，`viewer/index.html` 使用同款首帧 splash 与 `lume-logo-color.png`；`viewer/src/App.vue` 加入主题切换（localStorage `lume:theme`，同桌面），大厅与房间模板/样式按客户端风格重写。
- 构建与部署：桌面 `pnpm run build` 通过；Windows release 构建（`CARGO_TARGET_DIR=src-tauri/target-alt`，旧 `lume.exe` 被运行中进程占用）复制到 `src-tauri/target/release/lume-new.exe`；Android release（`aarch64` → universal APK，62,442,126 bytes，12:06）通过；viewer 构建后 `wrangler deploy`（version `4f027802-64bf-4fcd-a02a-1615997b0c05`），生产 `https://watch.chimu-claw.xyz/` 200。

### 第九轮：降饱和、简化 UI（m10237）

- 视觉方向：用户反馈“UI 设计还是简单一些好，色彩太浓了”。整体改为中性灰白底 + 低饱和青灰单一强调色，装饰元素大幅精简。
- `src/styles/tokens.css`：浅色 bg `#f6f8fa`、accent `#4c8a99`；暗色 bg `#1f252d`、accent `#8db6c2`；`--candy-*` 与所有 `*-soft`/`--stage-*` 变量同步降低饱和度；legacy accent 阶梯更新为低饱和 rgba。
- `src/components/HomeView.vue`：删除 `.candy-blobs` 模板与全部 blob/spark CSS 和关键帧；背景改纯色 `var(--bg)`；eyebrow 改为纯文字；删除 `.hero-pop`、卡片 `::before` 彩色顶条与彩色边框，卡片改 1px 边框、14px 圆角、`--shadow-sm/md`，hover 只变边框/阴影；action-icon 改中性方块；watch-note 改 1px 边框纯 surface。
- `src/components/SplashScreen.vue`、`index.html`、`viewer/index.html`：删除 blob/字符气泡/双环/点阵/渐变条/三维阴影，只保留 logo 卡片（1px 边框、20px 圆角）+ Lume 字标 + “语音 · 屏幕分享” + 3px 进度条（单色 accent）。
- `viewer/src/tokens.css`：从桌面 `tokens.css` 复制同步；`viewer/src/styles.css`：body 纯色背景，按钮/输入/icon-btn 改 1px 边框 + `--r-md`，去掉硬阴影/渐变；`viewer/src/App.vue`：删除 candy-blobs 模板与 CSS，eyebrow 纯文字、hero 去 `.hero-pop`，card/panel/stage 改 1px 边框 + 小圆角 + 轻阴影，stage-cell/stage-empty 去径向渐变，avatar 去渐变改中性/accent-soft。
- 构建部署：`pnpm run build`、viewer `pnpm run build` 通过；`wrangler deploy` version `29e7bf85-f5dd-4498-babc-ddfdf8b057cc`；`https://watch.chimu-claw.xyz/` 返回 200 并引用新 bundle；Windows release（target-alt）通过，复制为 `src-tauri/target/release/lume-simple.exe`（48,878,080 bytes，12:18），因 `lume-new.exe` 也被运行中进程占用；Android universal APK 重新构建通过（62,442,126 bytes，12:22）。

### 第十轮：标题、观看端修复与低延迟优化（m10379 / m10468）

- 标题/品牌字样改为「天天开心！」：`AppChrome.vue` 窗口标题、`HomeView.vue` 与 `viewer/src/App.vue` 品牌字标、`tauri.conf.json` 窗口标题、`index.html` 与 `viewer/index.html` 的 `<title>`。
- 修复观看端成员列表被拉伸：`viewer/src/App.vue` 中成员头像/标签上的角色修饰类 `app` 与根容器 `.app { min-height: 100vh }` 冲突，改为 `is-app`（模板与 `.avatar.is-app` / `.tag.is-app` CSS 同步）。
- Web 观看端新增全屏：舞台 `.stage-header` 右侧加全屏按钮（`stageRef.requestFullscreen()`、`fullscreenchange` 同步状态、`:fullscreen` 样式铺满）。
- 屏幕分享延迟优化（参考 Piik）：`p2p_share.rs` 的 str0m 配置增加 `.set_bwe_smoothing(false)`、`.set_rtcp_report_interval_audio(1s)`，并在 `Event::MediaAdded` 视频流上调用 `direct_api().stream_tx_by_mid(mid, None).set_unpaced(true)`（类似 Piik 的 unpaced display）；`viewer/src/App.vue` 与 `src/lib/p2pShare.ts` 接收端 `ontrack` 对视频 receiver 设置 `jitterBufferTarget = 0` / `playoutDelayHint = 0`。
- 构建：viewer `pnpm build` 并将 `server/public-viewer` 部署到 Worker（version `1016362b-7ce2-411f-87c2-e899cf03981d`）；桌面 `vue-tsc` / `pnpm build` / `cargo check --lib` 通过。

### 第十一轮：真全屏与 Android 横屏（m10634）

- 桌面端全屏：`src/components/share/ShareStage.vue` 的 `setNativeFullscreen(on)` 调用 `getCurrentWindow().setFullscreen(on)`（Tauri 窗口层 OS 全屏），在 `enterFullscreen`/`exitFullscreen`/`onBeforeUnmount` 中切换；`isAndroidRuntime()` 时跳过（Android 窗口本身已全屏、Tauri 调用无效）。全屏舞台样式改为 `inset: 0`，删除桌面端为标题栏/窗口圆角预留的 `top` 偏移。`src-tauri/capabilities/default.json` 增加 `core:window:allow-set-fullscreen` 权限。
- Android 横屏：`enterFullscreen` 中调用 `applyViewerOrientation("landscape")`（经 `MainActivity.setScreenOrientation`，`landscape=2` 为 sensorLandscape）；`exitFullscreen` 时若仍有分享保持横屏，否则恢复 `auto`；原有「有分享即横屏」的 watch 逻辑保留。
- 构建：`pnpm exec vue-tsc --noEmit`、`pnpm run build`、`pnpm tauri build --no-bundle` 通过。
- 已知限制：Android WebView 原生 `<video>` 全屏仍被 wry `RustWebChromeClient.onShowCustomView` 立即 `onCustomViewHidden` 拦截，P2P 远端视频控件自带的原生全屏按钮在 Android 无效。

### 第十二轮：下载站改版与重新发布（m10840）

- `site/index.html` 整页重写：浅色默认 + 暗色切换（localStorage `lume:theme`，与客户端同一套 token）；字体自托管（`site/assets/fonts.css` + `site/assets/fonts/`，Baloo 2 Variable + ZCOOL KuaiLe，由 `.qa/prep-site-fonts.cjs` 从 `node_modules` 生成）；暗色主题下字标切换为 `lume-logo-light.png`；hero 用纯 CSS 模拟房间界面；`[id] { scroll-margin-top: 76px }`。
- 只发布两个包：`Lume-0.1.0-win-x64-setup.exe`（NSIS 安装包，33,705,420 bytes）与 `Lume-0.1.0-android-arm64.apk`（62,442,158 bytes）；`site/downloads/SHA256SUMS.txt` 与页面 `data-sha` 同步；旧截图、旧 x86_64 APK、旧 portable exe 从 R2 删除。
- 部署：R2 桶 `lume-dl` 上传页面/字体（97 个 woff2）/安装包/清单共 105 个对象；`site/worker/src/index.js` 增加 `woff2`/`woff` MIME；`site/worker/wrangler.toml` 改为 routes（`cf-origin-dl.chimu-claw.xyz/*`、`dl.chimu-claw.xyz/*`），避免 `custom_domain` 与 ESA CNAME 冲突导致的 100117；`wrangler deploy` 成功（version `84a3a5ff-d556-44ad-92ab-0e93ac9f3fc7`）。
- 线上验证：`https://dl.chimu-claw.xyz/`、`/assets/fonts.css`、`/assets/lume-logo*.png`、`/downloads/SHA256SUMS.txt`、两个安装包（HEAD，带 `attachment` 与 immutable）全部 200；旧 portable/x86_64 地址 404。

### 第十三轮：声网优先、Android 房间码、观看端声网匹配、弃用清理与性能（2026-12-20）

- 屏幕分享优先级改为**声网优先、P2P 兜底**：`RoomView.startShare()` 直接打开声网选源；声网启动/发布失败、语音未连接或观看端发来 `agora-unavailable` 时由 `fallbackAgoraToP2P()` 自动改用 P2P 直连（桌面 Windows，Piik 原生发送）。`isP2PCaptureSupported()` 改为仅桌面 Windows 返回 true（Android 不再误判为可 P2P 发送）。
- 观看端声网共享不显示修复：服务端 `ShareState` 新增 `agoraUid`（`share-start` 携带，`room.ts` 校验并随 `shares[]` 广播，移除旧 `share` 单对象兼容字段）；`RoomView.announceAgoraShare()` 从 `screen_share_state` 取本地 Agora uid 并上报；`viewer/src/App.vue` 的 `setupVideo`/`tryPlayAgora` 按 `entry.agoraUid` 匹配远端 uid（未登记时退回 `sharerId`）。
- Windows 声网舞台 UI 修复：`ShareStage.vue` 的 `.share-stage` 补 `flex: 1 1 auto; height: 100%; min-height: 0`，在 `.stage-item.agora-stage` 中撑满舞台格。
- Android 房间码显示不全修复：`RoomView.vue` 与 `viewer/src/App.vue` 移动端媒体查询中 `.room-code` 取消 `max-width` 截断、允许换行（`white-space: normal; word-break: break-all`）；桌面端保持单行省略。
- 弃用清理：删除 `tauri-plugin-notification` 插件（Rust/JS/Cargo/package/capabilities `notification:default` 与旧窗口 `dm`/`voice-overlay`）；删除 Android `LumeNotificationService.kt` 及 Manifest 中对应 service/权限；`MainActivity.kt` 重写，去掉旧通知/旧聊天跳转（`__lumeNativeOpen`/`__lumeNativeVoiceAction`）与 `EXTRA_*` 常量；`LumeVoiceService.kt` 移除通知 action 按钮；`api.rs` 移除旧 `{error:{code,message}}` 兼容；`Icon.vue` 移除未使用图标。
- 性能：降低 `RoomView` 本地 P2P 预览调用频率/可见性门控、`ScreenView` 轮询降频、`viewer` 定时器与重连退避清理（详见源码）。
- 文档：`docs/project-memory.md` 与 `docs/design-handoff.md` 同步声网优先/`agoraUid`/清理记录。
- 构建与部署：
  - Windows `pnpm tauri build` 通过，NSIS `src-tauri/target/release/bundle/nsis/Lume_0.1.0_x64-setup.exe` 33,551,647 bytes；Android `pnpm tauri android build --apk --target aarch64 --split-per-abi` 通过，arm64 APK 61,982,442 bytes（universal/x86_64 APK 为旧产物未重建）。
  - `server/` 下使用 `CLOUDFLARE_API_TOKEN`（来自 `C:\webflu\.qa\cf-token.txt`）并**显式**设置 `CLOUDFLARE_ACCOUNT_ID=87d323d3afb0d96f5f14b84afe02497c` 后 `wrangler deploy` 成功（不显式设置时 wrangler 会请求 `526fc44a...` 账号并报 10000）；Worker `lume-api` 新 version `4c6c322d-6c04-465c-b8ff-12c43d1d6083`，viewer 静态资源新 bundle `assets/index-C2E3TUq5.js`（1,657,163 bytes）、`assets/index-CiKf7VK1.css`。
  - 线上验证：`https://watch.chimu-claw.xyz/` 200 且引用新 bundle；`https://chimu-claw.xyz/api/health` ok；`POST /api/rooms` 创建成功，`GET /api/rooms/<code>` 返回 `{"peers":[],"shares":[]}`（无旧 `share` 字段）。
  - 下载站：`site/downloads/`、`SHA256SUMS.txt`、`site/index.html` 的大小/`data-sha`/下载链接同步并上传 R2（`lume-dl`）；因旧包在 ESA 边缘缓存且带 immutable，链接加 `?v=<hash 前 8 位>`（Windows `36b220d8`、Android `4dc95fe0`）后 HEAD 返回新长度 33,551,647 / 61,982,442。
  - ESA 检查：apex/watch/dl 均返回 `Server: ESA` 与 `via: ens-cache...`（dl 由 ESA 回源到 `lume-dl` Worker 并返回 `x-site-cache-status`），ESA 加速已生效；`watch.chimu-claw.xyz` 的 HTML 为 `CF-Cache-Status: MISS`（ESA 层返回动态），`assets` 正常缓存。
### 第十四轮：重新构建并发布 Windows / Android / Web / 下载站（2026-12-20 19:14–19:26）

- 前端 `pnpm run build` 通过（`dist/assets/index-7uwXFSzL.js` 248.72 kB、`index-BkryNQ95.css` 302.73 kB）；viewer 重新构建后内容未变（`wrangler deploy` 提示无新静态资源）；`server/` 重新部署 `lume-api` 新 version `8859265a-d2c6-470b-a8bc-89fc22820a9a`（需显式 `CLOUDFLARE_ACCOUNT_ID=87d323d3afb0d96f5f14b84afe02497c`）。
- Windows `pnpm tauri build` 通过：NSIS `Lume_0.1.0_x64-setup.exe` 33,554,731 bytes，SHA256 `374d1b6c890a241bea3f011338daf2d3e3d495cf84a9db9c6216d6a23a5c79e8`；`lume.exe` 47,973,376 bytes。注意 Windows 与 Android 构建不能并行（两者都执行 `pnpm build`，Vite 会报 "Found another Vite build process"）。
- Android `pnpm tauri android build --apk --target aarch64 --split-per-abi` 通过；Gradle 曾判定 up-to-date，删除 arm64 APK 后重打包，产物 61,982,442 bytes（与上一轮字节一致，SHA256 `4dc95fe0...`）。
- 下载站：新包覆盖 `site/downloads/`，更新 `SHA256SUMS.txt`、`site/index.html`（Windows 链接 `?v=374d1b6c`、大小 32 MB；Android `?v=4dc95fe0`、59.1 MB），上传 R2 `lume-dl` 4 个对象并重新部署 `site/worker`（version `af3c8f4d-786c-4ff0-af5b-ba95f43ac0c8`）。
- 线上验证：`https://dl.chimu-claw.xyz/` 链接/哈希为最新，两个安装包 HEAD 长度 33,554,731 / 61,982,442；`SHA256SUMS.txt` 一致；`watch.chimu-claw.xyz` 仍为 `index-C2E3TUq5.js`；`/api/health` ok。

### 第十五轮：Android 观看声网共享修复（m04798，2026-12-20 19:48–19:59）
- 现象：Android 端进入房间后看不到 Windows 端发布的声网屏幕共享。
- 根因：`src/App.vue` 的 `onMounted` 用 `if (desktop)` 守卫 `initScreenShare()`，而 `desktop = dataset.desktop === "true"` 在 Android 上恒为 false（`src/lib/theme.ts` `detectDesktopHost()` 以 `tauri && !android` 判定），导致 Android 端从未注册 `screen-event` / `screen-metrics` 监听：`src/lib/screenShare.ts` 的 `remoteShares` 永远为空 → `RoomView` 的 `agoraShares` 为空 → `ShareStage`/`ScreenView` 不挂载 → 原生 `ScreenShareOverlay` 收不到 `screen_view_sync`，因此无声网共享画面。Android 原生侧（`AgoraVoice.kt` 加入频道用 `joinChannelWithUserAccount`、`autoSubscribeVideo=true`；`screen_share.rs` Android `handle_agora_event` 的 `UserInfo`/`RemoteVideoState`/`FirstRemoteVideoFrame` → `publish_remote`；`screen_view_sync` → `ScreenShareOverlay`）链路本身完整。
- 修复：`src/App.vue` 增加 `const embedded = "__TAURI_INTERNALS__" in window;`，`onMounted` 中 `if (embedded) { await initScreenShare(); ... }`（桌面端与 Android 均初始化；桌面行为不变，Android 仅观看、仍不本地发起共享）。
- 构建与发布：`pnpm run build` 通过（`dist/assets/index-CCERR7Xn.js`、`index-DG06otKr.css`）；`pnpm tauri android build --apk --target aarch64 --split-per-abi` 通过，arm64 APK 61,982,442 bytes，SHA256 `b04d6ba09a88d7247cdb21a2e6c3357f7d450ade04dc3f0ca74c0be42bb27876`；`site/downloads/` 覆盖并更新 `SHA256SUMS.txt`、`site/index.html`（Android `?v=b04d6ba0`、`data-sha`），上传 R2 `lume-dl` 后重新部署 `site/worker`（version `96f08838-ad43-4c09-8400-cbea78cba434`）；线上验证下载页哈希、APK HEAD 长度 61,982,442、`SHA256SUMS.txt` 一致。Windows 安装包本轮未重新构建（该改动在 Windows 上等价无变化）。

### 第十六轮：ESA 不缓存 HTML、悬浮面板层级、全屏/画中画、房间号复制、移动端头部、稳定性与自定义房码复用（m05372、m05497，2026-12-20）

- ESA HTML 缓存：删除 ESA 站点 `195308166361200` 的 3 条缓存规则（`html-root-watch`、`html-root-dl`、`html-root-apex`，原 `BypassCache: cache_all`），`ListCacheRules` 归零；`site/worker/src/index.js` 对 html/txt/json 返回 `cache-control: no-cache`（安装包保持 `public, max-age=31536000, immutable`）；重新部署 `lume-dl`（version `a064453b-0eb7-4c4e-bf07-6385ac23b797`）。线上：dl HTML `Cache-Control: no-cache` + `x-site-cache-status: DYNAMIC`，watch HTML `DYNAMIC` / `CF-Cache-Status: MISS`，安装包仍 `HIT` + immutable。ESA 写操作使用 `%TEMP%\esa-post.ps1`（POST + Action/ExtraJson + 严格 RFC3986 签名）。
- Windows 悬浮面板（音量条等）被原生视频盖住：`RoomView.shareOverlaySuspended`（`openPop`/`peerMenu`/`sourcePickerOpen`/`agoraDialogMode` 打开时）传 `ShareStage :suspended`，`ScreenView` 隐藏原生叠加层；`ShareStage` 自身「更多」菜单打开时也 suspend。
- 屏幕分享按钮：`RoomView.startShare()` 在 `iAmSharing` 时改为 `stopAllShares()`（关闭自己的全部声网/P2P 分享），控制坞图标与文案切换为「停止屏幕分享/停止共享」。
- 全屏与画中画：`ShareStage` 全屏时顶栏浮层化、视频区铺满，视频下方 HUD 提供麦克风/扬声器/画中画/退出快捷控制（HUD 在原生叠加层之外，因 Windows 原生视频窗口会盖住 HTML）；`ShareStage` 新增 `micMuted`/`speakerMuted`/`voiceJoined`/`pipSupported`/`pipActive` props 与 `toggle-mute`/`toggle-speaker-mute`/`toggle-pip` emits；桌面画中画用 `WebviewWindow("lume-pip", watchUrl + "&pip=1", alwaysOnTop)`，Android 画中画用 `MainActivity.enterPictureInPicture()` + `lume-pip-change` 事件；Android 沉浸全屏用 `screen_view_fullscreen` → `MainActivity.setImmersiveFullscreen`（WindowInsetsControllerCompat 隐藏/恢复系统栏）；viewer 增加画中画（`video.requestPictureInPicture`，声网 track 转 video）与 `pip=1` 紧凑模式、全屏隐藏 header。
- 房间号：去掉独立复制按钮，`<button class="room-code" @click="copyRoomCode">` 单击复制；移动端头部换行/排版调整（房间码不截断、状态/主题/离开按钮重新排布，`share-link` 文案在窄屏隐藏）。
- 稳定性：`signaling.rs` 增加 12s 连接超时、55s 无消息心跳超时重连；viewer WS 55s 无消息主动重连、`online`/`visibilitychange` 立即重连并修复重连定时器在未 open 时不再重试的问题；声网 `connection-state-change` DISCONNECTED 时指数退避重新 `joinAgora`。
- 自定义房码复用：`RoomDO` `/internal/create` 仅当 `peers().length > 0` 才 409，否则覆盖重建（重写 meta、清空 `shares`、10 分钟 alarm）；`/ws` 连接清 alarm，最后成员断开后 10 分钟清理；`index.ts` 409 文案「该房间码正在使用中，请换一个或直接加入」。
- 构建部署：root `pnpm build` 通过（`dist/assets/index-DIEpj6ry.js` 257.30 kB、`index-CLStum2k.css` 304.36 kB）；viewer `pnpm build` 通过（`index-Bj8XVqyM.js`、`index-BGP3ujEJ.css`）；`cargo check` 与 server 测试通过。`lume-api` version `bc0ec337-a113-4d3c-b842-88f7d4e54c5f`；Windows NSIS 33,570,515 bytes（SHA256 `d607fe29d0045616742376d6d3a5d3438dc0f855cf96a8a9811c6b1e79379593`）；Android arm64 APK 61,982,466 bytes（SHA256 `6a9725207b78a165199caf14592c8d1726d87d81f817997e07068bd56e2a212a`）；下载页 `?v=d607fe29` / `?v=6a972520`、`SHA256SUMS.txt`、R2 对象已更新并验证线上长度与哈希一致。

### 第十七轮：ESA HTML 缓存恢复、Android 全屏横屏/操作栏、双指缩放、浮层挖洞、画中画、深色 logo（m06317，2026-12-20）

- **ESA HTML 缓存恢复（取代第十六轮）**：站点 `195308166361200` 重建 3 条缓存规则 `html-root-watch`、`html-root-dl`、`html-root-apex`（`EdgeCacheMode: override_origin`、`EdgeCacheTtl: 300`、`BrowserCacheMode: follow_origin`、`QueryStringMode: ignore_all`、`BypassCache: cache_all`）。线上验证 HTML `X-Site-Cache-Status: MISS → HIT`（Age 0-1，`X-Site-Cache-Time: 300`）。发版流程：上传 R2/部署 Worker → `PurgeCaches`（`%TEMP%\esa-post.ps1`，POST）→ 预热新 `?v=` 安装包 URL（首次回源 ~100 KB/s）。
- **Android 仅全屏横屏**：`ShareStage.vue` 进入全屏 `applyViewerOrientation("landscape")`，退出全屏 / 卸载恢复 `auto`；不再因存在分享而自动横屏。
- **双指缩放**：`ScreenView.vue` 增加两指 pinch 缩放与中点平移（pointer events、`applyPinch`、pointer capture），鼠标滚轮/双击/拖拽缩放保留；`touch-action: none` 仅在有缩放能力且放大时启用。
- **浮层不再隐藏视频（原生层挖洞）**：`RoomView.shareOverlaySuspended` 只保留 `sourcePickerOpen || agoraDialogMode !== null`；音量/降噪/音乐/成员菜单不再触发隐藏。`ShareStage` 的 `.share-hud` 与悬浮控件标记 `data-screen-hole`；`ScreenView.measureHoles()` 采集其视口矩形并随 `screen_view_sync` 发送 `holes`；Rust `screen_share.rs` 换算为覆盖层局部矩形（`OverlayGeom.holes`），Windows `lume_share_ext_set_overlay_region` 用 `CombineRgn(RGN_DIFF)` 从原生视频窗口区域挖洞，Android `ScreenShareOverlay.HoleFrameLayout` 用 `clipOutRect` / `clipRect(DIFFERENCE)` 裁剪。HUD 显隐/全屏切换后 `refresh()` 立即重同步。
- **Android 全屏单击显隐操作栏**：`ShareStage.onStageTap(pointerType)` 对非鼠标点击视频区切换 `barVisible`，`.share-chrome`/`.share-hud` 加 `is-idle` 自动隐藏；进入全屏自动开始隐藏计时。
- **画中画有画面**：viewer `.is-pip` 与 `.stage:fullscreen` 舞台单格占满（grid 行高/宽高修正），`pip=1` 连接前显示加载态；桌面画中画仍为 `WebviewWindow("lume-pip", watchUrl + "&pip=1", alwaysOnTop)`。
- **深色模式白色 logo**：`src/assets/lume-logo-light.png`（白色字标 + 彩色点）；`HomeView`、`SplashScreen`、`App`、`viewer/App.vue` 在 `html[data-theme="dark"]` 下切换为 logo-light。
- **构建发布**：root `pnpm build` 通过；viewer `index-CIYjwfSW.js` / `index-DDoPGVMh.css`；`lume-api` version `9617f573-5e07-4ff5-86ec-909bae05e246`；Windows NSIS 33,610,871 bytes（SHA256 `2665c61f...`）；Android arm64 APK 62,031,618 bytes（SHA256 `ee8a55fc...`）；下载页 `?v=2665c61f` / `?v=ee8a55fc` 与 `SHA256SUMS.txt` 已更新；`lume-dl` version `27caa76c-fe7f-4777-ac06-a2b54f09cd49`；线上长度/哈希/内容验证通过（HTML 缓存 MISS→HIT）。

### 第十八轮：语音浮层恢复、Android 点击交互、静音按钮变红（m07524，2026-12-20）

- **浮层恢复原悬浮样式**：`RoomView.vue` 重新使用 `Teleport to="body"` + `.voice-popover`（fixed、z-index 900、宽 220 / 音乐 280、`pop-top` 向上展开、圆角 14、阴影），由 `showPop(key, event)` 按按钮 `getBoundingClientRect()` 定位并做视口左右 clamp；保留 `data-screen-hole` 供原生视频层挖洞；删除内嵌 `.voice-panel` / `#voice-panel-slot`。
- **Android 点击交互**：`touchPopMode = isAndroidRuntime()`；触摸端忽略 hover/focus 开合与 mouseleave 延时关闭；dock 按钮点击由 `onDockButton(key, event)` 处理——第一次点击打开浮层，再次点击麦克风/扬声器执行静音切换（浮层保持打开），降噪/音乐再次点击收起；点击页面其他位置由 `onWindowClick` 关闭浮层。桌面端仍为 hover 打开、点击麦克风/扬声器直接切换静音。
- **静音按钮变红**：`.dock-btn.is-danger` 改为实心红底（`var(--danger)` + `var(--accent-contrast)`），补 hover / focus-within / active 覆盖；`ShareStage.vue` 的 `.share-btn.hud-btn.is-off` 同步红底白字（`#c8564c`）。
- **构建发布**：root `pnpm build` 通过（`index-BH_z7Db1.js` 260.23 kB / `index-kYEnq0wZ.css` 305.23 kB）；Windows NSIS 33,610,650 bytes（SHA256 `9f1bdf3574a8c5fe7723a656644d00d1d765bfbe525c7f60fca350a210287cca`）；Android arm64 APK 62,031,618 bytes（SHA256 `8d697dddcec33175ab838bf1b63c625a8c8803085e2ee4f2d87d189af4eab085`，`liblume_lib.so` 已确认内嵌新 bundle）；下载页 `?v=9f1bdf35` / `?v=8d697ddd`、`SHA256SUMS.txt`、R2 对象已更新并 purge（TaskId `1784873201172488`）；线上验证页面哈希、HEAD 长度、文件 SHA256 与 ESA 缓存 HIT 均一致。
