import http from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(ROOT, "index.html");
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";

class PublicError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new PublicError("BODY_TOO_LARGE", "请求内容过大", 413));
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function extractSharedUrl(input) {
  const text = String(input || "").trim();
  const match = text.match(/https?:\/\/[^\s<>"'，。！？）)】]+/i);
  if (!match) throw new PublicError("NO_URL", "没有在这段文字里找到链接");
  const url = new URL(match[0].replace(/[),.;!?]+$/, ""));
  const allowed = [
    "xhslink.com",
    "xiaohongshu.com",
    "rednote.com",
  ];
  if (!allowed.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))) {
    throw new PublicError("UNSUPPORTED_HOST", "目前只支持小红书分享链接");
  }
  url.protocol = "https:";
  return url.href;
}

async function fetchUpstream(url, options = {}) {
  const response = await fetch(url, {
    redirect: "follow",
    signal: AbortSignal.timeout(options.timeout || 20_000),
    headers: {
      "User-Agent": options.mobile ? MOBILE_UA : DESKTOP_UA,
      Accept: options.accept || "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8",
      "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.6",
      Referer: "https://www.xiaohongshu.com/",
      ...options.headers,
    },
  });
  return response;
}

function noteIdFromUrl(url) {
  try {
    const parsed = new URL(url);
    const match = parsed.pathname.match(/\/(?:explore|discovery\/item|search_result)\/([a-f0-9]{20,32})/i);
    return match?.[1] || null;
  } catch {
    return null;
  }
}

function extractAssignment(html, marker) {
  const start = html.indexOf(marker);
  if (start < 0) return null;
  let cursor = start + marker.length;
  while (/\s/.test(html[cursor])) cursor += 1;
  if (html[cursor] !== "=") return null;
  cursor += 1;
  while (/\s/.test(html[cursor])) cursor += 1;
  const open = html[cursor];
  const close = open === "{" ? "}" : open === "[" ? "]" : null;
  if (!close) return null;
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let index = cursor; index < html.length; index += 1) {
    const char = html[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === open) depth += 1;
    if (char === close) depth -= 1;
    if (depth === 0) return html.slice(cursor, index + 1);
  }
  return null;
}

function parseJsonLoose(source) {
  try {
    return JSON.parse(source);
  } catch {
    try {
      // XHS hydration state occasionally contains literal undefined values.
      return JSON.parse(
        source
          .replace(/([:\[,])\s*undefined(?=\s*[,}\]])/g, "$1null")
          .replace(/NaN(?=\s*[,}\]])/g, "null"),
      );
    } catch {
      return null;
    }
  }
}

function collectNotes(value, found = [], seen = new Set(), depth = 0) {
  if (!value || typeof value !== "object" || depth > 12 || seen.has(value)) return found;
  seen.add(value);
  if (
    (typeof value.noteId === "string" || typeof value.note_id === "string") &&
    (value.video || value.imageList || value.image_list) &&
    (value.title !== undefined || value.desc !== undefined)
  ) {
    found.push(value);
  }
  for (const child of Object.values(value)) collectNotes(child, found, seen, depth + 1);
  return found;
}

function chooseNote(state, noteId) {
  const candidates = collectNotes(state);
  return (
    candidates.find((note) => (note.noteId || note.note_id) === noteId) ||
    candidates.find((note) => note.video) ||
    candidates[0] ||
    null
  );
}

function normalizeStreams(note) {
  const media = note?.video?.media || note?.video?.consumer || {};
  const streamGroups = media.stream || {};
  const streams = [];
  for (const codec of ["h264", "h265", "av1"]) {
    for (const item of streamGroups[codec] || []) {
      const urls = [item.masterUrl, ...(item.backupUrls || [])].filter(Boolean);
      for (const url of urls) {
        streams.push({
          // XHS often serializes playable URLs as http even though the same CDN
          // endpoint serves them over https.
          url: url.replace(/^http:\/\//i, "https://"),
          codec,
          quality: item.qualityType || item.quality || "",
          width: item.width || note?.video?.width || 0,
          height: item.height || note?.video?.height || 0,
          bitrate: item.avgBitrate || item.videoBitrate || 0,
          size: item.size || item.videoSize || 0,
        });
      }
    }
  }
  const originKey = media.originVideoKey || note?.video?.consumer?.originVideoKey;
  if (originKey) {
    streams.push({
      url: `https://sns-video-bd.xhscdn.com/${originKey}`,
      codec: "origin",
      quality: "origin",
      width: note?.video?.width || 0,
      height: note?.video?.height || 0,
    });
  }
  const unique = [];
  const seen = new Set();
  for (const item of streams) {
    try {
      const parsed = new URL(item.url);
      if (!/(^|\.)xhscdn\.(com|net)$/i.test(parsed.hostname)) continue;
      if (!seen.has(item.url)) {
        seen.add(item.url);
        unique.push(item);
      }
    } catch {
      // Ignore malformed upstream URLs.
    }
  }
  return unique.sort((a, b) => {
    if (a.codec === "h264" && b.codec !== "h264") return -1;
    if (b.codec === "h264" && a.codec !== "h264") return 1;
    return (b.size || b.bitrate || 0) - (a.size || a.bitrate || 0);
  });
}

function pickImage(images) {
  if (!Array.isArray(images) || !images.length) return "";
  const image = images[0];
  if (typeof image === "string") return image;
  return (
    image.urlDefault ||
    image.urlPre ||
    image.url ||
    image.infoList?.[0]?.url ||
    image.info_list?.[0]?.url ||
    ""
  );
}

function normalizeNote(note, sourceUrl, noteId) {
  const video = note.video || {};
  const streams = normalizeStreams(note);
  const durationSeconds = Number(video.duration || video.capa?.duration || 0);
  return {
    noteId: note.noteId || note.note_id || noteId || "",
    title: String(note.title || note.displayTitle || note.display_title || "未命名笔记").trim(),
    description: String(note.desc || "").trim(),
    author: {
      name: note.user?.nickname || note.user?.nickName || note.user?.name || "小红书作者",
      avatar: note.user?.avatar || note.user?.image || "",
    },
    cover: pickImage(note.imageList || note.image_list) || video.image?.firstFrame || video.image?.thumbnail || "",
    duration: Number.isFinite(durationSeconds) ? Math.round(durationSeconds * 1000) : 0,
    type: video.media || video.consumer || streams.length ? "video" : "images",
    streams,
    videoUrl: streams[0]?.url || "",
    images: (note.imageList || note.image_list || []).map(pickImage).filter(Boolean),
    sourceUrl,
  };
}

async function resolveNote(input) {
  const sharedUrl = extractSharedUrl(input);
  let response;
  try {
    // The mobile entry serves share links without requiring a login. A desktop
    // user-agent redirects this same URL to /login.
    response = await fetchUpstream(sharedUrl, { timeout: 25_000, mobile: true });
  } catch (error) {
    throw new PublicError("UPSTREAM_UNREACHABLE", `连接小红书失败：${error.message}`, 502);
  }
  const finalUrl = response.url;
  const html = await response.text();
  const noteId = noteIdFromUrl(finalUrl) || noteIdFromUrl(html);
  const isBlocked =
    /\/login(?:\?|$)/.test(finalUrl) ||
    /\/404(?:\?|$)/.test(finalUrl) ||
    /当前笔记暂时无法浏览|你访问的页面不见了|请登录后查看/.test(html);

  if (isBlocked) {
    throw new PublicError(
      "NOTE_UNAVAILABLE",
      /\/login/.test(finalUrl)
        ? "链接已跳到登录页。请重新复制一条带完整分享参数的视频链接。"
        : "小红书没有向未登录访客返回这条笔记，链接可能失效或需要新的分享参数。",
    );
  }
  if (!response.ok) {
    throw new PublicError("UPSTREAM_HTTP", `小红书返回了 ${response.status}`, 502);
  }

  const markers = [
    "window.__INITIAL_STATE__",
    "window.__INITIAL_SSR_STATE__",
    "window.__PRELOADED_STATE__",
  ];
  let state = null;
  for (const marker of markers) {
    const source = extractAssignment(html, marker);
    if (source) {
      state = parseJsonLoose(source);
      if (state) break;
    }
  }

  if (!state) {
    // Some page variants expose structured note data in plain JSON script tags.
    for (const match of html.matchAll(/<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      const candidate = parseJsonLoose(match[1]);
      if (candidate && collectNotes(candidate).length) {
        state = candidate;
        break;
      }
    }
  }

  const note = chooseNote(state, noteId);
  if (!note) {
    throw new PublicError(
      "PAGE_FORMAT",
      "页面里没有找到可读取的笔记数据。小红书可能更新了页面结构。",
    );
  }
  const result = normalizeNote(note, finalUrl, noteId);
  if (result.type === "video" && !result.videoUrl) {
    throw new PublicError("NO_PLAYABLE_STREAM", "找到了视频笔记，但没有读到可播放的视频流");
  }
  return { ...result, diagnostics: { transport: "server-relay", finalUrl } };
}

function allowedMediaUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new PublicError("BAD_MEDIA_URL", "媒体地址无效", 400);
  }
  if (url.protocol !== "https:" || !/(^|\.)xhscdn\.(com|net)$/i.test(url.hostname)) {
    throw new PublicError("MEDIA_HOST_NOT_ALLOWED", "只允许中转小红书媒体域名", 403);
  }
  return url;
}

function safeFilename(value, fallback) {
  const cleaned = String(value || "")
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return cleaned || fallback;
}

async function streamMedia(req, res, requestUrl) {
  const rawTarget = requestUrl.searchParams.get("url");
  const filename = safeFilename(requestUrl.searchParams.get("name"), "小红书视频.mp4");
  const download = requestUrl.searchParams.get("download") === "1";
  const target = allowedMediaUrl(rawTarget);
  const headers = {
    "User-Agent": DESKTOP_UA,
    Referer: "https://www.xiaohongshu.com/",
    Accept: "*/*",
  };
  if (req.headers.range) headers.Range = req.headers.range;

  let upstream;
  try {
    upstream = await fetch(target, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    throw new PublicError("MEDIA_UNREACHABLE", `媒体源连接失败：${error.message}`, 502);
  }
  if (!upstream.ok && upstream.status !== 206) {
    throw new PublicError("MEDIA_HTTP_ERROR", `媒体源返回了 ${upstream.status}`, 502);
  }

  const outHeaders = {
    "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
    "Accept-Ranges": upstream.headers.get("accept-ranges") || "bytes",
    "Cache-Control": "no-store",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(filename)}`,
  };
  for (const key of ["content-length", "content-range"]) {
    const value = upstream.headers.get(key);
    if (value) outHeaders[key] = value;
  }
  res.writeHead(upstream.status, outHeaders);
  if (!upstream.body) {
    res.end();
    return;
  }
  const reader = upstream.body.getReader();
  req.on("close", () => {
    reader.cancel().catch(() => {});
  });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise((resolve) => res.once("drain", resolve));
    }
    res.end();
  } catch {
    res.destroy();
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const requestUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && (requestUrl.pathname === "/" || requestUrl.pathname === "/index.html")) {
      const html = await readFile(PAGE);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Length": html.length,
        "Cache-Control": "no-store",
      });
      res.end(html);
      return;
    }
    if (req.method === "GET" && requestUrl.pathname === "/api/health") {
      sendJson(res, 200, { ok: true, mode: "stateless-relay" });
      return;
    }
    if (req.method === "POST" && requestUrl.pathname === "/api/resolve") {
      const body = JSON.parse((await readBody(req)) || "{}");
      sendJson(res, 200, { ok: true, data: await resolveNote(body.url) });
      return;
    }
    if (req.method === "GET" && requestUrl.pathname === "/api/media") {
      await streamMedia(req, res, requestUrl);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (!(error instanceof PublicError)) console.error(error);
    const status = error instanceof PublicError ? error.status : 500;
    const code = error instanceof PublicError ? error.code : "INTERNAL_ERROR";
    const message = error instanceof PublicError ? error.message : "解析服务出现了意外错误";
    sendJson(res, status, { ok: false, error: { code, message } });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`xhsVideos: http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`);
});
