# Lume

面向游戏开黑与朋友日常语音的 Windows + Android 客户端（Tauri 2 + Vue 3 + Rust + C++）。

当前进度：第 2 步「账号与群组闭环」已完成（第 1 步工程骨架已完成：Windows 可运行、Android 可安装启动）。决策与需求唯一来源见 [`docs/project-memory.md`](docs/project-memory.md)，实现交接见 [`docs/design-handoff.md`](docs/design-handoff.md)。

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
pnpm test                    # 对本地端口运行的 13 步集成测试
```

Android 构建产物位于 `src-tauri/gen/android/app/build/outputs/apk/universal/debug/`。

## 目录结构

- `src/`：Vue 3 + TypeScript 界面（账号、群组、频道、邀请与成员管理）
- `src-tauri/`：Rust 核心、Tauri 2 配置
- `server/`：Cloudflare Worker + D1 后端（账号、群组、频道、邀请、角色权限）
- `src-tauri/native/`：C++ 补充模块（由 `build.rs` 编译并通过窄 C ABI 调用）
- `src-tauri/gen/android/`：纳入版本控制的 Android 工程
- `branding/`：Logo 原图与透明/浅色/图标资源
- `scripts/branding/build_brand_assets.py`：品牌资产可复现生成脚本
- `docs/`：持续记忆与设计交接文档
