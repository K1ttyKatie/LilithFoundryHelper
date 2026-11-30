/**
 * Foundry VTT v14 audio storage (FilePicker.upload) and native Playlist / PlaylistSound helpers.
 */
import { normalizeAudioFolderPath } from "../models/youtube-music-model.mjs";
import { logger } from "./logger.mjs";

function getFilePickerImpl() {
  return (
    globalThis.foundry?.applications?.apps?.FilePicker?.implementation ??
    globalThis.FilePicker
  );
}

/**
 * Recursively ensure every segment of targetDir exists under Foundry's "data" source.
 */
export async function ensureAudioDirectory(targetDir) {
  const cleanDir = normalizeAudioFolderPath(targetDir);
  const FilePickerImpl = getFilePickerImpl();
  if (!FilePickerImpl?.browse || !FilePickerImpl?.createDirectory) {
    throw new Error("Foundry FilePicker API is unavailable.");
  }

  const segments = cleanDir.split("/").filter(Boolean);
  let current = "";
  for (const seg of segments) {
    current = current ? `${current}/${seg}` : seg;
    try {
      await FilePickerImpl.browse("data", current);
    } catch {
      try {
        await FilePickerImpl.createDirectory("data", current);
      } catch (createErr) {
        // Ignore race or "already exists" responses from server
        const msg = String(createErr?.message ?? createErr ?? "").toLowerCase();
        if (!msg.includes("exist")) {
          logger.warn("Directory creation warning", { current, message: msg });
        }
      }
    }
  }

  return cleanDir;
}

/**
 * Upload an MP3 Blob into Foundry's data storage using FilePicker.upload.
 */
export async function uploadMp3Blob(blob, filename, targetDir) {
  const cleanDir = await ensureAudioDirectory(targetDir);
  const FilePickerImpl = getFilePickerImpl();
  if (!FilePickerImpl?.upload) {
    throw new Error("Foundry FilePicker.upload API is unavailable.");
  }

  const file = new File([blob], filename, { type: "audio/mpeg" });
  const response = await FilePickerImpl.upload("data", cleanDir, file, {}, { notify: false });
  const uploadedPath = response?.path || `${cleanDir}/${filename}`;
  return { path: uploadedPath, dir: cleanDir, filename };
}

/**
 * Resolve an existing Foundry Playlist by ID or create a new world Playlist.
 */
export async function resolveOrCreatePlaylist({ existingPlaylistId = "", newPlaylistName = "YouTube Music" }) {
  if (existingPlaylistId) {
    const existing = game.playlists?.get(existingPlaylistId);
    if (existing) return { playlist: existing, created: false };
  }

  const cleanName = String(newPlaylistName ?? "").trim() || "YouTube Music";
  const byName = game.playlists?.find((p) => p.name.toLowerCase() === cleanName.toLowerCase());
  if (byName) return { playlist: byName, created: false };

  const mode = globalThis.CONST?.PLAYLIST_MODES?.SIMULTANEOUS ?? 2;
  const created = await Playlist.create({
    name: cleanName,
    mode
  });
  return { playlist: created, created: true };
}

/**
 * Add a PlaylistSound embedded document to a Foundry Playlist.
 */
export async function createPlaylistSound(playlist, soundData) {
  const created = await playlist.createEmbeddedDocuments("PlaylistSound", [soundData]);
  const sound = created?.[0] ?? null;
  if (!sound) throw new Error("Foundry did not return the created PlaylistSound.");
  return sound;
}

/**
 * Play a native Foundry PlaylistSound (optionally stopping other sounds in that playlist).
 */
export async function playTrack(playlist, sound, { stopOthers = false } = {}) {
  if (!playlist || !sound) return;
  if (stopOthers && typeof playlist.stopAll === "function") {
    await playlist.stopAll();
  }
  await playlist.playSound(sound);
}

/**
 * Stop a native Foundry PlaylistSound.
 */
export async function stopTrack(playlist, sound) {
  if (!playlist || !sound) return;
  await playlist.stopSound(sound);
}
