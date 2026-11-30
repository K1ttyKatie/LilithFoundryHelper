/**
 * Pure Node.js YouTube audio extractor and MP3 transcoder.
 * Primary extractor: youtubei.js (Innertube)
 * Automatic fallback: @distube/ytdl-core
 * Transcoder: ffmpeg-static (libmp3lame) via node:child_process
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const ALLOWED_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be"
]);

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const ALLOWED_BITRATES = new Set([128, 192, 256]);

export const DEFAULT_MAX_DURATION_SEC = Number(process.env.MAX_DURATION_SEC) || 3600;
export const DEFAULT_MAX_BYTES = Number(process.env.MAX_BYTES) || 64 * 1024 * 1024;
export const DEFAULT_CONVERT_TIMEOUT_MS = Number(process.env.CONVERT_TIMEOUT_MS) || 180_000;

export class CompanionError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = "CompanionError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Strictly validate and parse a YouTube video URL to an 11-character videoId.
 * Rejects non-YouTube hosts, file paths, and malformed inputs.
 */
export function parseYouTubeVideoId(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new CompanionError("INVALID_URL", "A YouTube URL is required.", 400);
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > 512) {
    throw new CompanionError("INVALID_URL", "YouTube URL is too long.", 400);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CompanionError("INVALID_URL", "Invalid URL format.", 400);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new CompanionError("INVALID_URL", "Only http(s) YouTube URLs are allowed.", 400);
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    throw new CompanionError("INVALID_URL", `Unsupported host "${host}". Only YouTube URLs are allowed.`, 400);
  }

  let videoId = "";
  if (host === "youtu.be") {
    videoId = parsed.pathname.split("/").filter(Boolean)[0] ?? "";
  } else {
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments[0] === "watch") {
      videoId = parsed.searchParams.get("v") ?? "";
    } else if (segments[0] === "shorts" || segments[0] === "embed" || segments[0] === "live") {
      videoId = segments[1] ?? "";
    } else if (parsed.searchParams.has("v")) {
      videoId = parsed.searchParams.get("v") ?? "";
    }
  }

  if (!VIDEO_ID_RE.test(videoId)) {
    throw new CompanionError("INVALID_URL", "Could not extract a valid 11-character YouTube video ID.", 400);
  }

  return {
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`
  };
}

/**
 * Sanitize a track title into a safe .mp3 filename.
 */
export function sanitizeMp3Filename(title, videoId = "track") {
  const cleaned = String(title ?? "")
    .normalize("NFKD")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/g, "")
    .slice(0, 80)
    .trim();
  const base = cleaned || `youtube-${videoId}`;
  return base.toLowerCase().endsWith(".mp3") ? base : `${base}.mp3`;
}

export function normalizeBitrate(bitrateKbps) {
  const num = Number(bitrateKbps);
  if (ALLOWED_BITRATES.has(num)) return num;
  return 192;
}

let cachedInnertube = null;
async function getInnertube() {
  if (cachedInnertube) return cachedInnertube;
  const { Innertube } = await import("youtubei.js");
  // retrieve_player: false skips web player JS signature parsing (IOS client returns direct audio URLs)
  cachedInnertube = await Innertube.create({ retrieve_player: false });
  return cachedInnertube;
}

let cachedYtdl = null;
async function getYtdlClient() {
  if (cachedYtdl) return cachedYtdl;
  const { Ytdl } = await import("@distube/ytdl-core");
  cachedYtdl = new Ytdl();
  return cachedYtdl;
}

async function getFfmpegPath() {
  const mod = await import("ffmpeg-static");
  const binPath = mod.default ?? mod;
  if (typeof binPath !== "string" || !binPath) {
    throw new CompanionError("FFMPEG_MISSING", "ffmpeg-static binary path could not be resolved.", 500);
  }
  return binPath;
}

async function fetchInfoViaInnertube(videoId) {
  const yt = await getInnertube();
  const info = await yt.getBasicInfo(videoId, { client: "IOS" });
  const details = info?.basic_info;
  if (!details?.title) {
    throw new Error("Innertube returned empty video details");
  }
  const thumbs = Array.isArray(details.thumbnail) ? details.thumbnail : [];
  const bestThumb = thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return {
    videoId,
    title: String(details.title).trim(),
    author: String(details.author ?? details.channel?.name ?? "YouTube").trim(),
    durationSec: Number(details.duration) || 0,
    thumbnailUrl: bestThumb,
    suggestedFilename: sanitizeMp3Filename(details.title, videoId),
    extractor: "youtubei.js"
  };
}

async function fetchInfoViaYtdl(canonicalUrl, videoId) {
  const ytdl = await getYtdlClient();
  const info = await ytdl.getInfo(canonicalUrl);
  const title = info?.title ?? info?.videoDetails?.title ?? "";
  if (!title) {
    throw new Error("ytdl-core returned empty video details");
  }
  const thumbs = Array.isArray(info?.thumbnails)
    ? info.thumbnails
    : Array.isArray(info?.videoDetails?.thumbnails)
      ? info.videoDetails.thumbnails
      : [];
  const bestThumb = thumbs[thumbs.length - 1]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return {
    videoId,
    title: String(title).trim(),
    author: String(info?.author?.name ?? info?.channel?.name ?? info?.videoDetails?.author?.name ?? "YouTube").trim(),
    durationSec: Number(info?.duration ?? info?.lengthSeconds ?? info?.videoDetails?.lengthSeconds) || 0,
    thumbnailUrl: bestThumb,
    suggestedFilename: sanitizeMp3Filename(title, videoId),
    extractor: "ytdl-core"
  };
}

/**
 * Fetch metadata for a YouTube video using youtubei.js with @distube/ytdl-core fallback.
 */
export async function getVideoInfo(rawUrl) {
  const { videoId, canonicalUrl } = parseYouTubeVideoId(rawUrl);

  const errors = [];
  try {
    return await fetchInfoViaInnertube(videoId);
  } catch (err) {
    errors.push(`youtubei.js: ${err?.message ?? err}`);
  }

  try {
    return await fetchInfoViaYtdl(canonicalUrl, videoId);
  } catch (err) {
    errors.push(`ytdl-core: ${err?.message ?? err}`);
  }

  throw new CompanionError(
    "INFO_FAILED",
    `Failed to fetch YouTube video metadata (${errors.join(" | ")})`,
    502
  );
}

async function openAudioStreamViaInnertube(videoId, signal) {
  const yt = await getInnertube();
  const info = await yt.getBasicInfo(videoId, { client: "IOS" });
  const format = info.chooseFormat({ type: "audio", quality: "best" });
  const url = format?.url;
  if (!url) {
    throw new Error("IOS client did not return a direct audio stream URL");
  }
  const res = await fetch(url, { signal });
  if (!res.ok || !res.body) {
    throw new Error(`Audio stream HTTP ${res.status}`);
  }
  return Readable.fromWeb(res.body);
}

async function openAudioStreamViaYtdl(canonicalUrl) {
  const ytdl = await getYtdlClient();
  const stream = await ytdl.download(canonicalUrl, { quality: "highestaudio" });
  if (stream && typeof stream.getReader === "function") {
    return Readable.fromWeb(stream);
  }
  return stream;
}

function transcodeStreamToMp3File(inputStream, outputPath, { ffmpegPath, bitrateKbps, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const args = [
      "-y",
      "-hide_banner",
      "-loglevel", "error",
      "-i", "pipe:0",
      "-vn",
      "-c:a", "libmp3lame",
      "-b:a", `${bitrateKbps}k`,
      "-f", "mp3",
      outputPath
    ];

    const proc = spawn(ffmpegPath, args, { stdio: ["pipe", "ignore", "pipe"] });
    let stderr = "";
    let settled = false;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        inputStream.destroy();
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(err);
    };

    const onAbort = () => {
      fail(new CompanionError("ABORTED", "Conversion cancelled by client.", 499));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      fail(new CompanionError("TIMEOUT", `Conversion timed out after ${Math.round(timeoutMs / 1000)}s.`, 504));
    }, timeoutMs);

    proc.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });

    proc.on("error", (err) => {
      fail(new CompanionError("FFMPEG_ERROR", `ffmpeg failed to start: ${err.message}`, 500));
    });

    proc.stdin.on("error", (err) => {
      // EPIPE can happen when ffmpeg exits early; proc close handler reports real error
      if (err?.code !== "EPIPE") {
        fail(new CompanionError("STREAM_ERROR", `Failed piping audio to ffmpeg: ${err.message}`, 502));
      }
    });

    inputStream.on("error", (err) => {
      fail(new CompanionError("STREAM_ERROR", `YouTube audio stream error: ${err.message}`, 502));
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) {
        resolve();
      } else {
        reject(
          new CompanionError(
            "CONVERSION_FAILED",
            `ffmpeg exited with code ${code}${stderr ? `: ${stderr.trim()}` : ""}`,
            502
          )
        );
      }
    });

    inputStream.pipe(proc.stdin);
  });
}

/**
 * Download audio from YouTube and convert locally to an MP3 Buffer.
 */
export async function convertYouTubeToMp3({
  url,
  bitrateKbps = 192,
  titleOverride = "",
  signal = null,
  maxDurationSec = DEFAULT_MAX_DURATION_SEC,
  maxBytes = DEFAULT_MAX_BYTES,
  timeoutMs = DEFAULT_CONVERT_TIMEOUT_MS
}) {
  const { videoId, canonicalUrl } = parseYouTubeVideoId(url);
  const bitrate = normalizeBitrate(bitrateKbps);
  const info = await getVideoInfo(canonicalUrl);

  if (info.durationSec > 0 && info.durationSec > maxDurationSec) {
    throw new CompanionError(
      "DURATION_EXCEEDED",
      `Video duration (${info.durationSec}s) exceeds maximum allowed (${maxDurationSec}s).`,
      413
    );
  }

  const ffmpegPath = await getFfmpegPath();
  const tempDir = await mkdtemp(join(tmpdir(), "lilith-yt-"));
  const outPath = join(tempDir, `${randomUUID()}.mp3`);

  try {
    const attemptErrors = [];
    const strategies = [
      { name: "youtubei.js", open: () => openAudioStreamViaInnertube(videoId, signal) },
      { name: "ytdl-core", open: () => openAudioStreamViaYtdl(canonicalUrl) }
    ];

    let converted = false;
    for (const strategy of strategies) {
      if (signal?.aborted) {
        throw new CompanionError("ABORTED", "Conversion cancelled by client.", 499);
      }
      try {
        const audioStream = await strategy.open();
        await transcodeStreamToMp3File(audioStream, outPath, {
          ffmpegPath,
          bitrateKbps: bitrate,
          signal,
          timeoutMs
        });
        converted = true;
        break;
      } catch (err) {
        if (err instanceof CompanionError && (err.code === "ABORTED" || err.code === "TIMEOUT")) {
          throw err;
        }
        attemptErrors.push(`${strategy.name}: ${err?.message ?? err}`);
      }
    }

    if (!converted) {
      throw new CompanionError(
        "CONVERSION_FAILED",
        `Could not extract and convert YouTube audio (${attemptErrors.join(" | ")})`,
        502
      );
    }

    const fileStats = await stat(outPath);
    if (fileStats.size <= 0) {
      throw new CompanionError("CONVERSION_FAILED", "Converted MP3 file is empty.", 502);
    }
    if (fileStats.size > maxBytes) {
      throw new CompanionError(
        "TOO_LARGE",
        `Converted MP3 (${Math.round(fileStats.size / (1024 * 1024))} MB) exceeds size limit (${Math.round(maxBytes / (1024 * 1024))} MB).`,
        413
      );
    }

    const buffer = await readFile(outPath);
    const finalTitle = String(titleOverride ?? "").trim() || info.title;
    const filename = sanitizeMp3Filename(finalTitle, videoId);

    return {
      buffer,
      filename,
      title: finalTitle,
      author: info.author,
      durationSec: info.durationSec,
      videoId,
      bitrateKbps: bitrate,
      byteLength: buffer.byteLength
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
