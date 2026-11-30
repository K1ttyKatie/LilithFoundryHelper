/**
 * Local-only HTTP companion server for Lilith Helper Module (Foundry VTT v14).
 * Listens on 127.0.0.1:38421 by default, enforces YouTube URL allowlisting,
 * bounded concurrency, CORS + Private Network Access headers, and optional token auth.
 */
import http from "node:http";
import { fileURLToPath } from "node:url";
import {
  CompanionError,
  convertYouTubeToMp3,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_DURATION_SEC,
  getVideoInfo,
  parseYouTubeVideoId
} from "./youtube-extractor.mjs";

const COMPANION_VERSION = "1.0.0";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 38421;
const MAX_JSON_BODY_BYTES = 16 * 1024;
const MAX_CONCURRENT_JOBS = 2;

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  res.setHeader("Access-Control-Allow-Origin", origin || "*");
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Companion-Token");
  res.setHeader(
    "Access-Control-Expose-Headers",
    "Content-Disposition, X-Track-Title, X-Track-Author, X-Track-Duration, X-Video-Id, X-Track-Filename"
  );
  // Required by Chromium Private Network Access when remote HTTPS Foundry calls localhost
  res.setHeader("Access-Control-Allow-Private-Network", "true");
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new CompanionError("PAYLOAD_TOO_LARGE", "Request body exceeds limit.", 413);
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new CompanionError("INVALID_JSON", "Request body must be valid JSON.", 400);
  }
}

function encodeHeaderValue(val) {
  return encodeURIComponent(String(val ?? ""));
}

/**
 * Create the local companion HTTP request handler with injectable extractor dependencies.
 */
export function createCompanionRequestHandler(options = {}) {
  const token = options.token ?? process.env.COMPANION_TOKEN ?? "";
  const maxConcurrentJobs = options.maxConcurrentJobs ?? MAX_CONCURRENT_JOBS;
  const maxDurationSec = options.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const infoFn = options.getVideoInfo ?? getVideoInfo;
  const convertFn = options.convertYouTubeToMp3 ?? convertYouTubeToMp3;

  let activeJobs = 0;

  return async (req, res) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = reqUrl.pathname;

    // Optional token check on all API routes
    if (token) {
      const provided = String(req.headers["x-companion-token"] ?? "");
      if (provided !== token) {
        sendJson(res, 401, {
          ok: false,
          code: "UNAUTHORIZED",
          error: "Invalid or missing X-Companion-Token header."
        });
        return;
      }
    }

    try {
      if (req.method === "GET" && pathname === "/api/health") {
        sendJson(res, 200, {
          ok: true,
          version: COMPANION_VERSION,
          engine: "youtubei.js+ytdl-core+ffmpeg-static",
          maxDurationSec,
          maxBytes,
          activeJobs,
          maxConcurrentJobs,
          tokenRequired: Boolean(token)
        });
        return;
      }

      if (req.method === "POST" && pathname === "/api/info") {
        const body = await readJsonBody(req);
        parseYouTubeVideoId(body?.url);
        const info = await infoFn(body.url);
        sendJson(res, 200, { ok: true, ...info });
        return;
      }

      if (req.method === "POST" && pathname === "/api/convert") {
        const body = await readJsonBody(req);
        parseYouTubeVideoId(body?.url);

        if (activeJobs >= maxConcurrentJobs) {
          sendJson(res, 429, {
            ok: false,
            code: "BUSY",
            error: `Companion is busy (${activeJobs}/${maxConcurrentJobs} conversions running). Try again shortly.`
          });
          return;
        }

        activeJobs += 1;
        const abortController = new AbortController();
        const onClientClose = () => {
          if (!res.writableEnded) abortController.abort();
        };
        req.on("close", onClientClose);

        try {
          const result = await convertFn({
            url: body.url,
            bitrateKbps: body.bitrateKbps,
            titleOverride: body.title,
            signal: abortController.signal,
            maxDurationSec,
            maxBytes
          });

          const safeAsciiFilename = result.filename.replace(/[^\x20-\x7E]/g, "_").replace(/"/g, "");
          res.writeHead(200, {
            "Content-Type": "audio/mpeg",
            "Content-Length": result.buffer.byteLength,
            "Content-Disposition": `attachment; filename="${safeAsciiFilename}"; filename*=UTF-8''${encodeHeaderValue(result.filename)}`,
            "X-Track-Title": encodeHeaderValue(result.title),
            "X-Track-Author": encodeHeaderValue(result.author ?? ""),
            "X-Track-Duration": String(result.durationSec ?? 0),
            "X-Track-Filename": encodeHeaderValue(result.filename),
            "X-Video-Id": result.videoId
          });
          res.end(result.buffer);
        } finally {
          req.off("close", onClientClose);
          activeJobs = Math.max(0, activeJobs - 1);
        }
        return;
      }

      sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: "Endpoint not found." });
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof CompanionError) {
        sendJson(res, err.statusCode, { ok: false, code: err.code, error: err.message });
        return;
      }
      sendJson(res, 500, {
        ok: false,
        code: "INTERNAL_ERROR",
        error: err?.message ?? "Unexpected companion server error."
      });
    }
  };
}

/**
 * Create the local companion HTTP server with injectable extractor dependencies.
 */
export function createCompanionServer(options = {}) {
  return http.createServer(createCompanionRequestHandler(options));
}

// Start server when run directly via `node server.mjs`
const isDirectRun = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isDirectRun) {
  const host = process.env.HOST || DEFAULT_HOST;
  const port = Number(process.env.PORT) || DEFAULT_PORT;
  const server = createCompanionServer();
  server.listen(port, host, () => {
    console.log(`[Lilith YouTube Companion v${COMPANION_VERSION}] Listening on http://${host}:${port}`);
    console.log("Local-only loopback mode. Press Ctrl+C to stop.");
  });
}
