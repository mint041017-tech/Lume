# Lume 下载页

静态单页，无构建步骤。`index.html` 直接用浏览器打开即可（`file://` 下字体会走本机回退、SHA 复制会走展开回退，属于预期行为）。

## 本地预览

```powershell
node site/serve.mjs --port 8791
# 或
node site/serve.mjs            # 默认 8080
```

`serve.mjs` 是零依赖 Node 静态服务器，带 Range 支持与下载响应头：

- `Content-Disposition: attachment`（`.exe` / `.apk` / `.msi` / `.dmg`）
- `Accept-Ranges: bytes`，206 分段下载可用
- 路径越界防护，只服务站点根目录内的文件

## 目录

```
site/
  index.html           页面本体（内联 CSS/JS，无外部依赖）
  serve.mjs            本地预览服务器
  downloads/           发布产物 + SHA256SUMS.txt
  assets/
    fonts.css          由 @fontsource 字体包生成的 @font-face（只引 woff2）
    fonts/             Baloo 2 Variable（4 个）+ ZCOOL KuaiLe（93 个 CJK 子集）
    lume-logo.png      彩色 logo（浅色主题）
    lume-logo-light.png 白色字标（暗色主题）
    favicon.png
  worker/              线上 Worker：src/index.js + wrangler.toml
```

字体来源：`src/main.ts` 里引入的 `@fontsource-variable/baloo-2` 与 `@fontsource/zcool-kuaile`。字体需要重新生成时，用 `.qa/prep-site-fonts.cjs`（读取 `node_modules` 里的包，输出 `assets/fonts.css` 与 `assets/fonts/`）。

页面默认跟随系统明暗（`localStorage['lume:theme']` 记住手动选择），配色与桌面端 `src/styles/tokens.css` 保持同一套 token。

## 发布流程

1. 构建产物放进 `site/downloads/`：当前只发布 Windows 安装包与 Android arm64 安装包，命名 `Lume-<版本>-win-x64-setup.exe` / `Lume-<版本>-android-arm64.apk`（Windows 构建用 `pnpm tauri build`，Android 用 `pnpm tauri android build --apk --target aarch64 --split-per-abi`，artifacts 分别在 `src-tauri/target/release/bundle/nsis/`（或 `target-alt` 下）与 `src-tauri/gen/android/app/build/outputs/apk/arm64/release/`）。
2. 重新生成校验清单（PowerShell）：

   ```powershell
   cd site/downloads
   Get-ChildItem -File | Where-Object { $_.Extension -in '.exe','.apk' } |
     ForEach-Object { "{0}  {1}" -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(), $_.Name } |
     Set-Content -Encoding ascii SHA256SUMS.txt
   ```

3. 同步 `index.html` 里两个 `.sha-btn` 的 `data-sha`，以及行内的版本号、文件大小。
4. 部署到 R2 + Worker（见下节）。

二进制不进 Git（见根目录 `.gitignore`），发布时随页面一起上传。

## 部署（当前线上：https://dl.chimu-claw.xyz）

页面与安装包都放在 R2 桶 `lume-dl`，由 Worker `lume-dl`（`site/worker/`）读取并补响应头。桶里分两个前缀：`site/` 放页面与静态资源，`downloads/` 放安装包与清单。

```powershell
# 0) API Token 走环境变量（token 文件在 .qa/，不入库）
$env:CLOUDFLARE_API_TOKEN = Get-Content .qa/cf-token.txt -Raw
$env:CLOUDFLARE_ACCOUNT_ID = "87d323d3afb0d96f5f14b84afe02497c"

# 1) 首次：建桶
wrangler r2 bucket create lume-dl

# 2) 上传页面（在 site/ 目录执行）
wrangler r2 object put "lume-dl/site/index.html" --file=index.html --content-type="text/html; charset=utf-8" --remote
wrangler r2 object put "lume-dl/site/assets/fonts.css" --file=assets/fonts.css --content-type="text/css; charset=utf-8" --remote
# fonts/ 与其余 assets 逐个上传，Content-Type 分别为 font/woff2、image/png

# 3) 上传安装包
wrangler r2 object put "lume-dl/downloads/Lume-0.1.0-win-x64-setup.exe" --file=downloads/Lume-0.1.0-win-x64-setup.exe --content-type="application/vnd.microsoft.portable-executable" --remote
wrangler r2 object put "lume-dl/downloads/Lume-0.1.0-android-arm64.apk" --file=downloads/Lume-0.1.0-android-arm64.apk --content-type="application/vnd.android.package-archive" --remote
wrangler r2 object put "lume-dl/downloads/SHA256SUMS.txt" --file=downloads/SHA256SUMS.txt --content-type="text/plain; charset=utf-8" --remote

# 4) 部署 Worker（在 site/worker/ 执行）
wrangler deploy
```

Token 需要的权限：Account `Workers Scripts:Edit` + `Workers R2 Storage:Edit`，Zone（chimu-claw.xyz）`Workers Routes:Edit` + `Zone:Read`。`worker/wrangler.toml` 的 `routes` 写的是 `cf-origin-dl.chimu-claw.xyz/*` 与 `dl.chimu-claw.xyz/*`（`zone_name = "chimu-claw.xyz"`），**不要**写 `dl.chimu-claw.xyz` 的 `custom_domain = true`：该主机名已是阿里云 ESA 的 CNAME，Cloudflare 会报 100117 并让部署以非零码退出。`routes` 必须放在 `[[r2_buckets]]` 之前，否则会被当成桶字段而静默失效。

Worker 行为：`/` → `site/index.html`，`/downloads/*` → `downloads/*`，其余 → `site/*`；安装包带 `attachment` 与一年 immutable 缓存，页面 300 秒；单段 Range 回 206，ETag 命中回 304（Cloudflare 会剥掉 `If-None-Match` 里的引号，比较前两边都去引号）。MIME 表里必须有 `woff2`/`woff`，否则字体会被当二进制下发。

## 改版注意

- 页面不使用任何外部字体、图表库或 CDN；字体已随站自托管（`assets/fonts/`），新增依赖前先确认体积。
- 复制校验值的逻辑：优先 `navigator.clipboard.writeText`，失败回退 `document.execCommand('copy')`，两者都不可用时展开完整哈希供手动复制。改这段时保持三条路径都在。
- 暗色主题下字标要换成 `lume-logo-light.png`（`html[data-theme="dark"]` 的 `.logo-color/.logo-light` 切换），否则藏青色字标在深底上看不见。
