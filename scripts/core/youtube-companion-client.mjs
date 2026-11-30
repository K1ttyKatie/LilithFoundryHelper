/**
 * Mockable HTTP client for the local Lilith YouTube-to-MP3 Companion server.
 * Enforces timeouts, AbortSignal propagation, Content-Type validation, and max byte limits.
 */
import { validateCompanionUrl } from "../models/youtube-music-model.mjs";

const DEFAULT_HEALTH_TIMEOUT_MS = 4000;
const DEFAULT_INFO_TIMEOUT_MS = 25_000;
const DEFAULT_CONVERT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_MP3_BYTES = 64 * 1024 * 1024;

export class CompanionClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CompanionClientError";
    this.code = code;
  }
}

function buildHeaders(token, extra = {}) {
  const headers = { ...extra };
  if (token) headers["X-Companion-Token"] = token;
  return headers;
}

function createCombinedSignal(userSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const onUserAbort = () => controller.abort();
  if (userSignal) {
    if (userSignal.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else {
      userSignal.addEventListener("abort", onUserAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    wasTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (userSignal) userSignal.removeEventListener("abort", onUserAbort);
    }
  };
}

function decodeHeader(headers, name, fallback = "") {
  const raw = headers?.get?.(name);
  if (!raw) return fallback;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function parseErrorResponse(res) {
  let data = null;
  try {
    data = await res.json();
  } catch {
    // ignore non-JSON body
  }
  const code = data?.code || (res.status === 401 ? "UNAUTHORIZED" : res.status === 413 ? "TOO_LARGE" : "COMPANION_ERROR");
  const message = data?.error || `Companion responded with HTTP ${res.status}.`;
  return new CompanionClientError(code, message);
}

/**
 * Check whether the local companion server is reachable and healthy.
 */
export async function checkCompanionHealth(
  baseUrl,
  { token = "", signal = null, timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}
) {
  const urlCheck = validateCompanionUrl(baseUrl);
  if (!urlCheck.ok) {
    return { online: false, code: "INVALID_COMPANION_URL", error: urlCheck.reason };
  }

  const combined = createCombinedSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(`${urlCheck.url}/api/health`, {
      method: "GET",
      headers: buildHeaders(token),
      signal: combined.signal
    });
    if (!res.ok) {
      const err = await parseErrorResponse(res);
      return { online: false, code: err.code, error: err.message };
    }
    const data = await res.json();
    if (!data?.ok) {
      return { online: false, code: "UNHEALTHY", error: "Companion returned unexpected health payload." };
    }
    return {
      online: true,
      version: String(data.version ?? ""),
      engine: String(data.engine ?? ""),
      maxDurationSec: Number(data.maxDurationSec) || 3600,
      maxBytes: Number(data.maxBytes) || DEFAULT_MAX_MP3_BYTES,
      activeJobs: Number(data.activeJobs) || 0,
      tokenRequired: Boolean(data.tokenRequired)
    };
  } catch (err) {
    if (signal?.aborted) {
      return { online: false, code: "ABORTED", error: "Health check cancelled." };
    }
    if (combined.wasTimedOut()) {
      return { online: false, code: "OFFLINE", error: "Companion timed out (not running or unreachable)." };
    }
    return {
      online: false,
      code: "OFFLINE",
      error: "Local companion is offline. Start it with `npm start` inside the companion/ folder."
    };
  } finally {
    combined.cleanup();
  }
}

/**
 * Fetch metadata for a YouTube URL via the local companion.
 */
export async function fetchYouTubeInfo(
  baseUrl,
  youtubeUrl,
  { token = "", signal = null, timeoutMs = DEFAULT_INFO_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}
) {
  const urlCheck = validateCompanionUrl(baseUrl);
  if (!urlCheck.ok) throw new CompanionClientError("INVALID_COMPANION_URL", urlCheck.reason);

  const combined = createCombinedSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(`${urlCheck.url}/api/info`, {
      method: "POST",
      headers: buildHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ url: youtubeUrl }),
      signal: combined.signal
    });
    if (!res.ok) throw await parseErrorResponse(res);
    const data = await res.json();
    if (!data?.ok || !data?.videoId) {
      throw new CompanionClientError("INFO_FAILED", "Companion returned incomplete video metadata.");
    }
    return {
      videoId: String(data.videoId),
      title: String(data.title ?? "").trim(),
      author: String(data.author ?? "YouTube").trim(),
      durationSec: Number(data.durationSec) || 0,
      thumbnailUrl: String(data.thumbnailUrl ?? ""),
      suggestedFilename: String(data.suggestedFilename ?? `${data.videoId}.mp3`)
    };
  } catch (err) {
    if (err instanceof CompanionClientError) throw err;
    if (signal?.aborted) throw new CompanionClientError("ABORTED", "Metadata lookup cancelled.");
    if (combined.wasTimedOut()) throw new CompanionClientError("TIMEOUT", "Metadata lookup timed out.");
    throw new CompanionClientError("OFFLINE", "Could not reach local companion server.");
  } finally {
    combined.cleanup();
  }
}

/**
 * Request local YouTube-to-MP3 conversion and return the MP3 Blob + metadata.
 */
export async function convertYouTubeToMp3(
  baseUrl,
  { url, bitrateKbps = 192, title = "" },
  {
    token = "",
    signal = null,
    timeoutMs = DEFAULT_CONVERT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_MP3_BYTES,
    fetchImpl = globalThis.fetch
  } = {}
) {
  const urlCheck = validateCompanionUrl(baseUrl);
  if (!urlCheck.ok) throw new CompanionClientError("INVALID_COMPANION_URL", urlCheck.reason);

  const combined = createCombinedSignal(signal, timeoutMs);
  try {
    const res = await fetchImpl(`${urlCheck.url}/api/convert`, {
      method: "POST",
      headers: buildHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ url, bitrateKbps: Number(bitrateKbps) || 192, title }),
      signal: combined.signal
    });
    if (!res.ok) throw await parseErrorResponse(res);

    const contentType = String(res.headers?.get?.("content-type") ?? "").toLowerCase();
    if (!contentType.includes("audio/mpeg")) {
      throw new CompanionClientError("INVALID_RESPONSE", `Expected audio/mpeg response, got "${contentType || "unknown"}".`);
    }

    const declaredLength = Number(res.headers?.get?.("content-length") ?? 0);
    if (declaredLength > maxBytes) {
      throw new CompanionClientError("TOO_LARGE", "Converted MP3 exceeds allowed size limit.");
    }

    const arrayBuffer = await res.arrayBuffer();
    if (!arrayBuffer || arrayBuffer.byteLength <= 0) {
      throw new CompanionClientError("CONVERSION_FAILED", "Companion returned an empty MP3 file.");
    }
    if (arrayBuffer.byteLength > maxBytes) {
      throw new CompanionClientError("TOO_LARGE", "Converted MP3 exceeds allowed size limit.");
    }

    const blob = new Blob([arrayBuffer], { type: "audio/mpeg" });
    const videoId = decodeHeader(res.headers, "x-video-id", "");
    const resolvedTitle = decodeHeader(res.headers, "x-track-title", title || videoId || "YouTube Track");
    const author = decodeHeader(res.headers, "x-track-author", "");
    const durationSec = Number(res.headers?.get?.("x-track-duration") ?? 0) || 0;
    const filename = decodeHeader(res.headers, "x-track-filename", `${videoId || "track"}.mp3`);

    return {
      blob,
      filename,
      title: resolvedTitle,
      author,
      durationSec,
      videoId,
      byteLength: arrayBuffer.byteLength
    };
  } catch (err) {
    if (err instanceof CompanionClientError) throw err;
    if (signal?.aborted) throw new CompanionClientError("ABORTED", "MP3 conversion cancelled.");
    if (combined.wasTimedOut()) throw new CompanionClientError("TIMEOUT", "MP3 conversion timed out.");
    throw new CompanionClientError("OFFLINE", "Could not reach local companion server during conversion.");
  } finally {
    combined.cleanup();
  }
}
