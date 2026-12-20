"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "0.0.0.0";
const API_KEY = process.env.CB_API_KEY || "";
const PROVIDER_TIMEOUT_MS = Number(process.env.PROVIDER_TIMEOUT_MS || 45000);
const ROOT = __dirname;

// Load enabled providers from the repository manifest instead of maintaining
// a second, incomplete hardcoded provider list.
const MANIFEST_PATH = path.join(ROOT, "manifest.json");
let manifestProviders = [];
try {
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  manifestProviders = Array.isArray(manifest.providers) ? manifest.providers : [];
} catch (error) {
  console.error("[startup] could not read manifest.json:", error.message);
}

const loadedProviders = new Map();
for (const entry of manifestProviders) {
  if (entry.enabled !== true) continue;

  const provider = {
    id: String(entry.id || "").trim().toLowerCase(),
    name: String(entry.name || entry.id || "Unknown provider"),
    file: String(entry.filename || ""),
    supportedTypes: Array.isArray(entry.supportedTypes)
      ? entry.supportedTypes.map(type => String(type).toLowerCase())
      : ["movie", "tv"]
  };

  if (!provider.id || !provider.file) {
    console.warn("[startup] skipping provider with missing id or filename");
    continue;
  }

  try {
    const modulePath = path.resolve(ROOT, provider.file);
    if (!modulePath.startsWith(path.join(ROOT, "providers") + path.sep)) {
      throw new Error("Provider filename is outside providers directory");
    }
    const loaded = require(modulePath);
    if (typeof loaded.getStreams !== "function") {
      throw new Error("Provider does not export getStreams()");
    }
    loadedProviders.set(provider.id, { ...provider, getStreams: loaded.getStreams });
    console.log("[startup] loaded provider:", provider.id);
  } catch (error) {
    console.error("[startup] provider unavailable:", provider.id, error.message);
  }
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key"
  });
  res.end(JSON.stringify(data, null, 2));
}

function isAuthorized(req, url) {
  if (!API_KEY) return true;
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const supplied = req.headers["x-api-key"] || bearer;
  return supplied === API_KEY || url.searchParams.get("api_key") === API_KEY;
}

function getStreamFormat(stream) {
  const rawUrl = typeof stream.url === "string" ? stream.url.trim() : "";
  if (!rawUrl) return null;

  let pathname = rawUrl;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch (_) {
    return null;
  }

  const extension = path.extname(pathname).toLowerCase();
  if (extension === ".mp4") return "mp4";
  if (extension === ".m3u8") return "m3u8";

  const declared = String(stream.format || stream.container || stream.mimeType || stream.mime_type || stream.type || "").toLowerCase();
  if (declared.includes("mpegurl") || declared.includes("m3u8") || declared === "hls") return "m3u8";
  if (declared.includes("video/mp4") || declared === "mp4") return "mp4";
  return null;
}

function normalizeStream(stream, provider) {
  if (!stream || typeof stream !== "object") return null;
  const format = getStreamFormat(stream);
  if (!format) return null;

  const headers =
    stream.headers ||
    stream.requestHeaders ||
    (stream.behaviorHints && stream.behaviorHints.proxyHeaders && stream.behaviorHints.proxyHeaders.request) ||
    {};

  return {
    provider: String(stream.provider || provider.id),
    url: stream.url,
    type: format,
    quality: stream.quality || stream.resolution || null,
    language: stream.language || stream.language_name || null,
    subtitles: Array.isArray(stream.subtitles) ? stream.subtitles : [],
    headers: headers && typeof headers === "object" ? headers : {},
    title: stream.title || stream.name || null
  };
}

async function runProvider(provider, tmdbId, mediaType, season, episode) {
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("Provider timed out")), PROVIDER_TIMEOUT_MS)
  );
  try {
    const result = await Promise.race([
      provider.getStreams(tmdbId, mediaType, season, episode),
      timeout
    ]);
    const items = Array.isArray(result) ? result : [];
    const streams = items.map(item => normalizeStream(item, provider)).filter(Boolean);
    return { provider: provider.id, success: true, streams };
  } catch (error) {
    console.warn("[provider] failed:", provider.id, error.message);
    return { provider: provider.id, success: false, error: error.message, streams: [] };
  }
}

function parseRequest(pathname) {
  let match = pathname.match(/^\/api\/stream\/movie\/(\d+)\/?$/);
  if (match) return { mediaType: "movie", tmdbId: match[1], season: null, episode: null };

  match = pathname.match(/^\/api\/stream\/tv\/(\d+)\/(\d+)\/(\d+)\/?$/);
  if (match) return {
    mediaType: "tv",
    tmdbId: match[1],
    season: Number(match[2]),
    episode: Number(match[3])
  };
  return null;
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon"
};

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");

  if (req.method === "OPTIONS") return sendJson(res, 204, {});
  if (req.method !== "GET") return sendJson(res, 405, { success: false, error: "Method not allowed" });

  if (url.pathname === "/health" || url.pathname === "/api/health") {
    return sendJson(res, 200, {
      success: true,
      service: "cb-providers-lumina",
      status: "ok",
      loaded_providers: [...loadedProviders.keys()]
    });
  }

  if (url.pathname === "/api/providers") {
    return sendJson(res, 200, {
      success: true,
      providers: [...loadedProviders.values()].map(({ id, name }) => ({ id, name }))
    });
  }

  const request = parseRequest(url.pathname);
  if (request) {
    if (!isAuthorized(req, url)) {
      return sendJson(res, 401, { success: false, error: "Unauthorized" });
    }
    if (request.mediaType === "tv" && (request.season < 1 || request.episode < 1)) {
      return sendJson(res, 400, { success: false, error: "Season and episode must be positive integers" });
    }

    const requested = (url.searchParams.get("providers") || "")
      .split(",").map(value => value.trim().toLowerCase()).filter(Boolean);
    const selected = [...loadedProviders.values()].filter(provider =>
      provider.supportedTypes.includes(request.mediaType) &&
      (!requested.length || requested.includes(provider.id))
    );

    if (selected.length === 0) {
      return sendJson(res, 400, { success: false, error: "No matching providers are available" });
    }

    const results = await Promise.all(selected.map(provider =>
      runProvider(provider, request.tmdbId, request.mediaType, request.season, request.episode)
    ));
    const seen = new Set();
    const streams = [];
    for (const result of results) {
      for (const stream of result.streams) {
        const key = stream.url;
        if (!seen.has(key)) {
          seen.add(key);
          streams.push(stream);
        }
      }
    }

    return sendJson(res, 200, {
      success: true,
      media_type: request.mediaType,
      tmdb_id: Number(request.tmdbId),
      season: request.season,
      episode: request.episode,
      providers_checked: results.length,
      providers_succeeded: results.filter(result => result.success).length,
      streams_count: streams.length,
      streams,
      provider_results: results.map(({ provider, success, error, streams: found }) => ({
        provider, success, ...(error ? { error } : {}), streams_count: found.length
      }))
    });
  }

  // Preserve the original repository's static manifest/provider hosting behavior.
  const relative = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
  const filePath = path.resolve(ROOT, "." + relative);
  if (!filePath.startsWith(ROOT + path.sep) && filePath !== ROOT) {
    return sendJson(res, 403, { success: false, error: "Forbidden" });
  }
  fs.readFile(filePath, (error, data) => {
    if (error) {
      if (url.pathname === "/") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        return res.end("CB Providers Lumina API is running. Try /health or /api/providers.");
      }
      return sendJson(res, 404, { success: false, error: "Not found" });
    }
    res.writeHead(200, { "Content-Type": mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream" });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    console.error("[server] request failed:", error);
    if (!res.headersSent) sendJson(res, 500, { success: false, error: "Internal server error" });
    else res.end();
  });
});

server.listen(PORT, HOST, () => {
  console.log("CB Providers Lumina API listening on", HOST + ":" + PORT);
  console.log("Loaded providers:", [...loadedProviders.keys()].join(", ") || "none");
});
