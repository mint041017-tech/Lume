# Lume

面向游戏开黑与朋友日常语音的 Windows + Android 客户端（Tauri 2 + Vue 3 + Rust + C++）。

当前进度：第 1 步工程骨架、第 2 步「账号与群组闭环」、在线状态（在线/空闲/勿扰/隐身与隐藏“语音中”）、账号注销（密码确认、群主前置校验与关联数据清理）、群组禁言（§2.4 固定时长禁言与消息/语音拦截）、群组举报与处理记录（§2.4 举报、处理备注、处理记录与处理决定）、群组解散预告与本机完整归档（§2.4 预告倒计时/仅可撤销一次/到期清理/群主本机归档导出）、第 2.5 步「好友与私聊」（含桌面独立私聊窗口、好友语音房邀请、私聊拉黑/举报与管理员处理）、第 4 步语音会话租约、第 7 步「文字聊天与文件」、§2.6「头像与群组图标」（用户头像、群组图标上传/移除与本地缓存）与「群组消息提醒与未读红点」（跨群频道/私聊/好友申请应用内可点击提醒、频道红点、正在查看不提醒、勿扰屏蔽提醒、Windows 系统级通知）、好友语音房邀请（语音面板邀请好友、顶部邀请卡片加入/忽略）、入群上限提示与最不活跃群组直接退出、按设备本地关闭勿扰同步、§2.10「本机设置与数据」（清除本地偏好与内存图片缓存、保留云端消息、退出登录需二次确认）已完成；第 3 步「Agora 语音闭环」进行中（Token 签发、Windows 与 Android 原生 Agora SDK 接入、Android 前台服务与 Discord 风格界面已落地，尚待真实 Agora 凭据完成真实通话验证）。决策与需求唯一来源见 [`docs/project-memory.md`](docs/project-memory.md)，实现交接见 [`docs/design-handoff.md`](docs/design-handoff.md)。

## 环境要求

- Node.js + pnpm
- Rust（stable，含 `x86_64-pc-windows-msvc`；Android 需 `rustup target add x86_64-linux-android` 等目标）
- Windows：Visual Studio Build Tools（MSVC C++ 工具链）
- Android（可选）：JDK 17、Android SDK、NDK、`ANDROID_HOME` / `NDK_HOME` / `JAVA_HOME`
- 本机网络环境如访问 crates.io 较慢，`.cargo/config.toml` 已配置 rsproxy 稀疏索引

## 常用命令

```bash
pnpm install                 # 安装前端依赖
pnpm dev                     # 仅启动 Vite 前端开发服务器
pnpm tauri dev               # 启动 Windows 桌面端（开发模式）
pnpm tauri build             # 构建 Windows 安装包
pnpm build                   # 前端类型检查 + 生产构建
cargo test --manifest-path src-tauri/Cargo.toml
pnpm tauri android build --debug --apk --target x86_64   # Android 调试 APK

# 后端（Cloudflare Worker + D1，本地开发）
cd server
pnpm install
pnpm db:migrate              # 应用本地 D1 迁移
pnpm dev                     # 启动本地 Worker：http://127.0.0.1:8787
pnpm test                    # 对本地端口运行的 30 步集成测试
pnpm test:unit               # Agora Token 生成与官方库比对测试
```

Android 构建产物位于 `src-tauri/gen/android/app/build/outputs/apk/universal/debug/`。

### Agora 配置

第 3 步语音功能需要真实的 Agora App ID 与 App Certificate。在 `server/.dev.vars`（不提交）或 Cloudflare 密钥中配置：

```
AGORA_APP_ID=你的 App ID
AGORA_APP_CERTIFICATE=你的 App Certificate
# 可选，默认 3600 秒，上限 86400
AGORA_TOKEN_TTL_SECONDS=3600
```

未配置时 `POST /api/channels/:id/token` 返回 `503 agora_not_configured`，不会用占位凭据伪装可用。

### 聊天与文件配置

- 本地开发时 `wrangler dev` 会自动模拟 `wrangler.toml` 里的 R2 绑定 `FILES`（桶 `lume-files`），附件默认存放在该 R2 桶。
- 部署到 Cloudflare 前需先创建 R2 桶（如 `wrangler r2 bucket create lume-files`），并通过 `wrangler secret put` 配置 `AGORA_APP_ID`、`AGORA_APP_CERTIFICATE`。
- 单条消息（文本 + 附件）默认上限 25 MiB，可通过服务端变量 `MESSAGE_MAX_BYTES` 覆盖；文本上限 4000 字符。
- 消息保留期限默认「永久」，群主/管理员可在群组内切换为 30 天或 90 天；过期消息的正文、附件记录、R2 对象及其引用会被清理，定时任务（`scheduled`，每 30 分钟运行一次）同时清理到期保留消息与到期解散群组。
- 群组解散预告（1 小时/24 小时/7 天）由群主发起并需二次确认，预告仅可撤销一次；到期后群组、消息、附件与频道结构从云端永久清理。群主可在群组管理弹窗将完整归档导出到本机 `Downloads/Lume-Archive-<群名>-<时间戳>/`（Android 上为应用外部目录 `Android/data/com.lume.client.debug/files/Download/Lume-Archive-<群名>-<时间戳>/`；`lume-group-archive.json` + `attachments/`），服务端不保存归档。
- 账号注销在个人资料与隐私设置底部进行，需输入当前密码确认；仍拥有群组时需先转让或解散，注销后账号、消息、附件（含 R2 对象）、好友关系、举报/处理记录、会话与在线状态永久删除并退回登录页。
- 应用内消息提醒与未读：登录后每 4 秒轮询跨群消息活动（`GET /api/channels/activity`）；频道列表中他人新消息显示未读红点（本地按用户保存已看时间）；正在前台查看的频道/私聊不弹提醒；跨群频道消息、私聊消息与好友申请显示可点击 Toast，点击跳转对应频道/独立私聊窗口/待处理列表；勿扰状态屏蔽所有提醒但保留未读。Windows 桌面在应用内 Toast 之外，最小化/未聚焦时通过 Tauri 通知插件发送系统级通知（使用安装版应用身份，点击通知恢复并聚焦主窗口）；Android 后台系统通知、悬浮层通知入口留待后续步骤。
- 好友语音房邀请：先加入一个语音频道，再在频道侧栏语音面板点击「邀请好友」搜索好友并发送邀请（仅好友、10 分钟有效、跨群可邀请）；被邀请人在应用顶部看到邀请卡片，可「加入」（接受后加入邀请者所在语音频道并跳转到对应群组/频道）或「忽略」，邀请通过活动接口轮询下发，接受后自动清理。
- 私聊拉黑与举报：私聊头部「…」安全菜单支持拉黑/解除拉黑与举报对方，消息操作支持举报单条消息；拉黑后输入框禁用并显示提示。举报提交后由管理员在个人资料与隐私设置中的「打开私聊安全后台」查看处理（警告、限制私聊 1 小时/1 天/7 天或忽略），处理结果通过顶部横幅通知当事人；被限制期间无法发送私聊消息。
- 本机设置与数据：在个人资料与隐私设置（群组/私聊侧栏左下角齿轮）中找到「本机设置与数据」，点击「清除本机设置…」可一次清除全部本地偏好与内存图片缓存（`lume:` 前缀的本地设置、勿扰本机同步、未读/通知游标等，以及头像/图标内存缓存）；不删除服务器上的文字消息与附件，也不删除用户主动保存到本机的文件。默认保持登录，「同时退出登录」默认不勾选，勾选后需二次确认才会清除本机会话并退出登录；清除后页面会自动刷新以应用干净的本地状态。
- Android 硬件返回键：弹窗打开时先关闭弹窗，移动端聊天/好友会话视图返回频道或好友列表，列表根页面再返回退出应用（与 Android 系统返回手势一致）；Android 当前仅请求麦克风权限，不请求通知权限（应用内提醒与 Windows 系统级通知不受影响）。

## 目录结构

- `src/`：Vue 3 + TypeScript 界面（Discord 风格布局：群组栏、频道侧栏、语音/聊天主区、成员列表；`ChatPanel.vue` 负责聊天、筛选、回复与附件；`GroupPanel.vue` 负责群组管理、解散预告、本机归档导出与成员/举报等弹窗）
- `src-tauri/`：Rust 核心、Tauri 2 配置（`api.rs` 对接 HTTP API，`commands.rs` 暴露 Tauri 命令，`agora/` 封装 Windows/Android 原生 Agora）
- `server/`：Cloudflare Worker + D1 + R2 后端（账号、群组、频道、邀请、角色权限、语音会话租约、聊天与附件、保留期限清理、解散预告与到期清理、归档导出数据）
- `src-tauri/native/`：C++ 补充模块（由 `build.rs` 编译并通过窄 C ABI 调用）
- `src-tauri/gen/android/`：纳入版本控制的 Android 工程
- `branding/`：Logo 原图与透明/浅色/图标资源
- `scripts/branding/build_brand_assets.py`：品牌资产可复现生成脚本
- `docs/`：持续记忆与设计交接文档
