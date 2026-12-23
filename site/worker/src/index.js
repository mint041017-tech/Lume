/**
 * Lume 下载站 Worker。
 *
 * 用 R2 存页面与安装包，Worker 只负责取对象、补响应头：
 * - 页面与静态资源走 `site/` 前缀
 * - 安装包走 `downloads/` 前缀，带 attachment 与完整 Range 支持
 *
 * 绑定：[[r2_buckets]] binding = "SITE", bucket_name = "lume-dl"
 */

const MIME = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff2: "font/woff2",
  woff: "font/woff",
  exe: "application/vnd.microsoft.portable-executable",
  apk: "application/vnd.android.package-archive",
  msi: "application/x-msi",
  dmg: "application/x-apple-diskimage",
  zip: "application/zip",
};

const DOWNLOAD_EXT = new Set(["exe", "apk", "msi", "dmg", "zip"]);

function extOf(key) {
  const name = key.slice(key.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

/** 单段 Range 解析：`bytes=start-end` / `bytes=start-` / `bytes=-suffix` */
function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (rawStart === "" && rawEnd === "") return null;

  if (rawStart === "") {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    const length = Math.min(suffix, size);
    return { offset: size - length, length };
  }

  const start = Number(rawStart);
  const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) return "invalid";
  return { offset: start, length: end - start + 1 };
}

function contentDisposition(key) {
  const name = key.slice(key.lastIndexOf("/") + 1);
  return `attachment; filename="${name.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export default {
  async fetch(request, env) {
    const method = request.method;
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }

    const url = new URL(request.url);
    if (url.pathname === "/favicon.ico") return Response.redirect(url.origin + "/assets/favicon.png", 301);

    // 页面走 site/ 前缀，安装包走 downloads/ 前缀（两者在同一个桶里分开存放）
    let key;
    if (url.pathname === "/") key = "site/index.html";
    else if (url.pathname.startsWith("/downloads/")) key = url.pathname.slice(1);
    else key = "site" + url.pathname;
    if (key.endsWith("/")) key += "index.html";

    const ext = extOf(key);
    const isDownload = DOWNLOAD_EXT.has(ext);
    const head = method === "HEAD";

    // 先用 head() 拿到大小与 ETag：304、Range、HEAD 都只看元数据，不用整对象
    const meta = await env.SITE.head(key);
    if (!meta) return new Response("Not Found", { status: 404 });

    const size = meta.size;
    const etag = meta.httpEtag;
    const baseHeaders = () => {
      const headers = new Headers();
      headers.set("content-type", MIME[ext] || "application/octet-stream");
      headers.set("accept-ranges", "bytes");
      headers.set("etag", etag);
      // 安装包文件名带版本、内容不变，可长缓存；HTML / 文本清单必须每次回源校验，
      // 否则发版后 ESA / 边缘缓存会把旧页面继续发给用户。
      const noCache = ext === "html" || ext === "txt" || ext === "json";
      headers.set(
        "cache-control",
        isDownload ? "public, max-age=31536000, immutable" : noCache ? "no-cache" : "public, max-age=300",
      );
      headers.set("x-content-type-options", "nosniff");
      if (isDownload) headers.set("content-disposition", contentDisposition(key));
      return headers;
    };

    // Cloudflare 边缘会把 ETag 头里的引号去掉，比较时两边都归一化
    const unquote = (value) => value.trim().replace(/^"|"$/g, "");
    const ifNoneMatch = request.headers.get("if-none-match");
    if (
      ifNoneMatch &&
      (ifNoneMatch.trim() === "*" || ifNoneMatch.split(",").some((tag) => unquote(tag) === unquote(etag)))
    ) {
      return new Response(null, { status: 304, headers: baseHeaders() });
    }

    const rangeHeader = request.headers.get("range");
    const range = rangeHeader ? parseRange(rangeHeader, size) : null;
    if (range === "invalid") {
      return new Response("Range Not Satisfiable", { status: 416, headers: { "content-range": `bytes */${size}` } });
    }

    const object = head ? null : await env.SITE.get(key, range ? { range } : undefined);
    if (!head && !object) return new Response("Not Found", { status: 404 });

    const headers = baseHeaders();

    if (range) {
      const start = range.offset;
      const end = range.offset + range.length - 1;
      headers.set("content-range", `bytes ${start}-${end}/${size}`);
      headers.set("content-length", String(range.length));
      return new Response(head ? null : object.body, { status: 206, headers });
    }

    headers.set("content-length", String(size));
    return new Response(head ? null : object.body, { status: 200, headers });
  },
};
