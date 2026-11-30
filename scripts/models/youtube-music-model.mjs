/**
 * Pure data model for YouTube Music to MP3 & Foundry Playlist integration.
 * Zero Foundry runtime globals so all logic is directly unit-testable.
 */
import { MODULE_ID } from "../core/constants.mjs";

const ALLOWED_YT_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be"
]);

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
export const ALLOWED_BITRATES = Object.freeze(["128", "192", "256"]);

/**
 * Parse and strictly validate a YouTube video URL.
 */
export function parseYouTubeUrl(input) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed) {
    return { ok: false, videoId: "", canonicalUrl: "", reason: "Enter a YouTube URL." };
  }
  if (trimmed.length > 512) {
    return { ok: false, videoId: "", canonicalUrl: "", reason: "URL is too long." };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, videoId: "", canonicalUrl: "", reason: "Enter a valid URL starting with https://." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, videoId: "", canonicalUrl: "", reason: "Only http(s) YouTube URLs are supported." };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YT_HOSTS.has(host)) {
    return { ok: false, videoId: "", canonicalUrl: "", reason: `Unsupported host "${host}". Use a youtube.com or youtu.be link.` };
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
    return {
      ok: false,
      videoId: "",
      canonicalUrl: "",
      reason: "Could not find a valid 11-character YouTube video ID in that link."
    };
  }

  return {
    ok: true,
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    reason: ""
  };
}

/**
 * Sanitize a track title into a safe .mp3 filename for Foundry storage.
 */
export function sanitizeAudioFilename(title, videoId = "track") {
  const cleaned = String(title ?? "")
    .normalize("NFKD")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/g, "")
    .slice(0, 80)
    .trim();
  const base = cleaned || `youtube-${videoId || "track"}`;
  return base.toLowerCase().endsWith(".mp3") ? base : `${base}.mp3`;
}

/**
 * Normalize a Foundry Data audio folder path and reject parent-directory traversal.
 */
export function normalizeAudioFolderPath(folderPath, fallback = "music/youtube") {
  const raw = String(folderPath ?? "").trim().replace(/\\/g, "/");
  if (!raw) return fallback;
  const segments = raw
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s && s !== ".");
  if (segments.some((s) => s === "..")) {
    return fallback;
  }
  return segments.join("/") || fallback;
}

/**
 * Validate and normalize the configured companion base URL.
 */
export function validateCompanionUrl(rawUrl, fallback = "http://127.0.0.1:38421") {
  const trimmed = String(rawUrl ?? "").trim() || fallback;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, url: "", isLoopback: false, reason: "Invalid companion URL." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, url: "", isLoopback: false, reason: "Companion URL must use http:// or https://." };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  const cleanUrl = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  return { ok: true, url: cleanUrl, isLoopback, reason: "" };
}

/**
 * Format duration in seconds into M:SS or H:MM:SS.
 */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (!total) return "--:--";
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return hrs > 0 ? `${hrs}:${pad(mins)}:${pad(secs)}` : `${mins}:${pad(secs)}`;
}

/**
 * Clamp and normalize audio volume into Foundry's 0.0..1.0 range.
 */
export function clampVolume(val, fallback = 0.7) {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(1, Math.max(0, Math.round(num * 100) / 100));
}

/**
 * Build a Foundry v14 PlaylistSound creation payload with module source flags.
 */
export function buildPlaylistSoundData({
  name,
  path,
  repeat = true,
  volume = 0.7,
  description = "",
  videoId = "",
  author = "",
  durationSec = 0,
  bitrateKbps = 192
}) {
  const cleanName = String(name ?? "").trim() || `YouTube Track (${videoId || "audio"})`;
  const cleanPath = String(path ?? "").trim();
  const cleanDesc =
    String(description ?? "").trim() ||
    [author ? `Channel: ${author}` : "", videoId ? `YouTube ID: ${videoId}` : ""].filter(Boolean).join(" • ");

  return {
    name: cleanName,
    path: cleanPath,
    repeat: Boolean(repeat),
    volume: clampVolume(volume, 0.7),
    description: cleanDesc,
    flags: {
      [MODULE_ID]: {
        source: "youtube",
        videoId: String(videoId ?? ""),
        author: String(author ?? ""),
        durationSec: Number(durationSec) || 0,
        bitrateKbps: Number(bitrateKbps) || 192,
        importedAt: new Date().toISOString()
      }
    }
  };
}

/**
 * Collect all YouTube-imported tracks across a collection of Foundry Playlists.
 */
export function collectStoredYoutubeTracks(playlists = []) {
  const tracks = [];
  for (const playlist of playlists) {
    if (!playlist) continue;
    const sounds = playlist.sounds ?? [];
    for (const sound of sounds) {
      const meta = sound?.flags?.[MODULE_ID];
      if (!meta || meta.source !== "youtube") continue;
      tracks.push({
        playlistId: playlist.id,
        playlistName: playlist.name ?? "Playlist",
        soundId: sound.id,
        name: sound.name ?? "Untitled Track",
        path: sound.path ?? "",
        playing: Boolean(sound.playing),
        repeat: Boolean(sound.repeat),
        volume: clampVolume(sound.volume, 0.7),
        volumePercent: Math.round(clampVolume(sound.volume, 0.7) * 100),
        videoId: String(meta.videoId ?? ""),
        author: String(meta.author ?? ""),
        durationSec: Number(meta.durationSec) || 0,
        durationLabel: formatDuration(meta.durationSec),
        importedAt: String(meta.importedAt ?? "")
      });
    }
  }
  return tracks.sort((a, b) => String(b.importedAt).localeCompare(String(a.importedAt)));
}

/**
 * Find an existing stored YouTube track by videoId across world Playlists.
 */
export function findTrackByVideoId(playlists = [], videoId = "") {
  const target = String(videoId ?? "").trim();
  if (!target) return null;
  const tracks = collectStoredYoutubeTracks(playlists);
  return tracks.find((t) => t.videoId === target) ?? null;
}
