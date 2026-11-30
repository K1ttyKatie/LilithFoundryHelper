import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { createCompanionRequestHandler } from "../server.mjs";
import { parseYouTubeVideoId, sanitizeMp3Filename } from "../youtube-extractor.mjs";

/**
 * Invoke the companion request handler in-process without binding a TCP socket.
 */
async function invokeHandler(handler, { method = "GET", url = "/", headers = {}, body = null } = {}) {
  const chunks = body == null ? [] : [Buffer.from(typeof body === "string" ? body : JSON.stringify(body))];
  const req = Readable.from(chunks);
  req.method = method;
  req.url = url;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));

  const resHeaders = new Map();
  let statusCode = 200;
  let bodyChunks = [];
  const res = new EventEmitter();
  res.headersSent = false;
  res.writableEnded = false;
  res.setHeader = (k, v) => resHeaders.set(String(k).toLowerCase(), String(v));
  res.writeHead = (code, hdrs = {}) => {
    statusCode = code;
    res.headersSent = true;
    for (const [k, v] of Object.entries(hdrs)) {
      resHeaders.set(String(k).toLowerCase(), String(v));
    }
  };
  res.end = (chunk) => {
    if (chunk !== undefined && chunk !== null) {
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    res.writableEnded = true;
    res.emit("finish");
  };

  await handler(req, res);
  const rawBuffer = Buffer.concat(bodyChunks);
  return {
    status: statusCode,
    headers: resHeaders,
    buffer: rawBuffer,
    json: () => JSON.parse(rawBuffer.toString("utf8"))
  };
}

test("companion parseYouTubeVideoId and sanitizeMp3Filename enforce strict allowlist", () => {
  assert.equal(parseYouTubeVideoId("https://youtu.be/dQw4w9WgXcQ").videoId, "dQw4w9WgXcQ");
  assert.throws(() => parseYouTubeVideoId("https://example.com/watch?v=dQw4w9WgXcQ"), /Unsupported host/);
  assert.equal(sanitizeMp3Filename("Boss: Battle?", "dQw4w9WgXcQ"), "Boss Battle.mp3");
});

test("companion handler enforces CORS/PNA preflight, token auth, URL allowlist, info, and MP3 conversion", async () => {
  const fakeMp3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x01]);
  const handler = createCompanionRequestHandler({
    token: "secret-test-token",
    getVideoInfo: async () => ({
      videoId: "dQw4w9WgXcQ",
      title: "Dungeon Ambience",
      author: "Bard",
      durationSec: 120,
      thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
      suggestedFilename: "Dungeon Ambience.mp3"
    }),
    convertYouTubeToMp3: async () => ({
      buffer: fakeMp3,
      filename: "Dungeon Ambience.mp3",
      title: "Dungeon Ambience",
      author: "Bard",
      durationSec: 120,
      videoId: "dQw4w9WgXcQ",
      bitrateKbps: 192,
      byteLength: fakeMp3.byteLength
    })
  });

  // Preflight CORS + Private Network Access
  const optRes = await invokeHandler(handler, {
    method: "OPTIONS",
    url: "/api/convert",
    headers: { Origin: "https://my-foundry.example.com" }
  });
  assert.equal(optRes.status, 204);
  assert.equal(optRes.headers.get("access-control-allow-private-network"), "true");
  assert.equal(optRes.headers.get("access-control-allow-origin"), "https://my-foundry.example.com");

  // Unauthorized without token
  const unauthRes = await invokeHandler(handler, { method: "GET", url: "/api/health" });
  assert.equal(unauthRes.status, 401);

  // Health with token
  const healthRes = await invokeHandler(handler, {
    method: "GET",
    url: "/api/health",
    headers: { "X-Companion-Token": "secret-test-token" }
  });
  assert.equal(healthRes.status, 200);
  const health = healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.tokenRequired, true);

  // Reject non-YouTube URL
  const badInfoRes = await invokeHandler(handler, {
    method: "POST",
    url: "/api/info",
    headers: { "Content-Type": "application/json", "X-Companion-Token": "secret-test-token" },
    body: { url: "https://evil.example.com/file.mp3" }
  });
  assert.equal(badInfoRes.status, 400);

  // Info success
  const infoRes = await invokeHandler(handler, {
    method: "POST",
    url: "/api/info",
    headers: { "Content-Type": "application/json", "X-Companion-Token": "secret-test-token" },
    body: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }
  });
  assert.equal(infoRes.status, 200);
  assert.equal(infoRes.json().title, "Dungeon Ambience");

  // Convert success
  const convRes = await invokeHandler(handler, {
    method: "POST",
    url: "/api/convert",
    headers: { "Content-Type": "application/json", "X-Companion-Token": "secret-test-token" },
    body: { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", bitrateKbps: 192 }
  });
  assert.equal(convRes.status, 200);
  assert.equal(convRes.headers.get("content-type"), "audio/mpeg");
  assert.equal(convRes.headers.get("x-video-id"), "dQw4w9WgXcQ");
  assert.deepEqual(convRes.buffer, fakeMp3);
});
