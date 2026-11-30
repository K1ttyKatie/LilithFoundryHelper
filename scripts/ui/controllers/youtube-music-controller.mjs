/**
 * Controller: YouTube Music to MP3 & Foundry Playlist Importer.
 * Talks to the local Node.js companion (127.0.0.1:38421) to convert YouTube links to real .mp3 files,
 * uploads them into Foundry VTT v14 storage via FilePicker.upload, and plays or stores them in native Playlists.
 */
import { isAuthorizedGM } from "../../core/authority.mjs";
import { MODULE_ID, SETTINGS } from "../../core/constants.mjs";
import {
  createPlaylistSound,
  playTrack,
  resolveOrCreatePlaylist,
  stopTrack,
  uploadMp3Blob
} from "../../core/foundry-audio-store.mjs";
import { logger, makeRunId } from "../../core/logger.mjs";
import { sessionRollback } from "../../core/rollback.mjs";
import { getSetting } from "../../core/settings.mjs";
import {
  checkCompanionHealth,
  convertYouTubeToMp3,
  fetchYouTubeInfo
} from "../../core/youtube-companion-client.mjs";
import {
  ALLOWED_BITRATES,
  buildPlaylistSoundData,
  clampVolume,
  collectStoredYoutubeTracks,
  findTrackByVideoId,
  formatDuration,
  normalizeAudioFolderPath,
  parseYouTubeUrl,
  sanitizeAudioFilename
} from "../../models/youtube-music-model.mjs";

export class YoutubeMusicController {
  constructor() {
    this.id = "youtube-music";
    this.loaded = false;

    // Companion status (token stays in memory only — never written to world settings)
    this.companionStatus = "unknown"; // unknown | checking | online | offline
    this.companionInfo = null;
    this.companionError = "";
    this.companionToken = "";

    // Input & preview state
    this.youtubeUrl = "";
    this.preview = null; // { videoId, title, author, durationSec, thumbnailUrl, suggestedFilename }
    this.trackName = "";
    this.audioFolder = "";
    this.existingPlaylistId = "";
    this.newPlaylistName = "";
    this.bitrateKbps = "192";
    this.volume = 0.7;
    this.repeat = true;
    this.stopOthers = true;

    // Activity & feedback
    this.isBusy = false;
    this.busyStage = "";
    this.statusMessage = "";
    this.errorMessage = "";
    this.abortController = null;
    this._playlistHookIds = [];
  }

  _syncDefaultsFromSettings() {
    if (!this.audioFolder) {
      this.audioFolder = normalizeAudioFolderPath(getSetting(SETTINGS.YOUTUBE_AUDIO_FOLDER, "music/youtube"));
    }
    if (!this.newPlaylistName) {
      this.newPlaylistName = String(getSetting(SETTINGS.YOUTUBE_DEFAULT_PLAYLIST, "YouTube Music") || "YouTube Music");
    }
    if (!ALLOWED_BITRATES.includes(String(this.bitrateKbps))) {
      this.bitrateKbps = String(getSetting(SETTINGS.YOUTUBE_DEFAULT_BITRATE, "192") || "192");
    }
  }

  _getCompanionUrl() {
    return String(getSetting(SETTINGS.YOUTUBE_COMPANION_URL, "http://127.0.0.1:38421") || "http://127.0.0.1:38421");
  }

  async ensureLoaded() {
    this._syncDefaultsFromSettings();
    if (this.loaded) return;
    this.loaded = true;
    await this._checkConnection(null, { silent: true });
  }

  getContext() {
    this._syncDefaultsFromSettings();
    const playlists = Array.from(game.playlists ?? []).sort((a, b) => a.name.localeCompare(b.name));
    const storedTracks = collectStoredYoutubeTracks(playlists);
    const parsedUrl = this.youtubeUrl.trim() ? parseYouTubeUrl(this.youtubeUrl) : null;
    const duplicateTrack = parsedUrl?.ok ? findTrackByVideoId(playlists, parsedUrl.videoId) : null;

    const effectiveTitle = this.trackName.trim() || this.preview?.title || "";
    const effectiveFilename =
      effectiveTitle || parsedUrl?.videoId
        ? sanitizeAudioFilename(effectiveTitle, parsedUrl?.videoId || this.preview?.videoId || "track")
        : "";

    const companionUrl = this._getCompanionUrl();
    const canConvert =
      !this.isBusy &&
      this.companionStatus === "online" &&
      Boolean(parsedUrl?.ok);

    return {
      companionUrl,
      companionStatus: this.companionStatus,
      isCompanionOnline: this.companionStatus === "online",
      isCompanionOffline: this.companionStatus === "offline",
      isCompanionChecking: this.companionStatus === "checking",
      companionInfo: this.companionInfo,
      companionError: this.companionError,
      companionToken: this.companionToken,
      showTokenField: Boolean(this.companionInfo?.tokenRequired || this.companionError.toLowerCase().includes("token")),
      youtubeUrl: this.youtubeUrl,
      urlValid: Boolean(parsedUrl?.ok),
      urlError: parsedUrl && !parsedUrl.ok ? parsedUrl.reason : "",
      preview: this.preview
        ? {
            ...this.preview,
            durationLabel: formatDuration(this.preview.durationSec)
          }
        : null,
      duplicateTrack,
      trackName: this.trackName,
      effectiveFilename,
      audioFolder: this.audioFolder,
      existingPlaylistId: this.existingPlaylistId,
      newPlaylistName: this.newPlaylistName,
      playlists: playlists.map((p) => ({
        id: p.id,
        name: p.name,
        count: p.sounds?.size ?? 0,
        selected: p.id === this.existingPlaylistId
      })),
      bitrates: ALLOWED_BITRATES.map((b) => ({
        value: b,
        label: `${b} kbps`,
        selected: String(this.bitrateKbps) === b
      })),
      volume: this.volume,
      volumePercent: Math.round(clampVolume(this.volume, 0.7) * 100),
      repeat: this.repeat,
      stopOthers: this.stopOthers,
      canFetchInfo: !this.isBusy && this.companionStatus === "online" && Boolean(parsedUrl?.ok),
      canConvert,
      isBusy: this.isBusy,
      busyStage: this.busyStage,
      statusMessage: this.statusMessage,
      errorMessage: this.errorMessage,
      storedTracks,
      hasStoredTracks: storedTracks.length > 0
    };
  }

  onRender(_root, app) {
    if (this._playlistHookIds.length === 0 && typeof Hooks?.on === "function") {
      const refresh = () => {
        if (app?.rendered && app.activeToolId === this.id) {
          app.renderWorkspace();
        }
      };
      this._playlistHookIds = [
        ["updatePlaylist", Hooks.on("updatePlaylist", refresh)],
        ["updatePlaylistSound", Hooks.on("updatePlaylistSound", refresh)],
        ["createPlaylistSound", Hooks.on("createPlaylistSound", refresh)],
        ["deletePlaylistSound", Hooks.on("deletePlaylistSound", refresh)]
      ];
    }
  }

  handleChange(_event, target, app) {
    const field = target.dataset.field;
    if (!field) return;

    if (field === "youtubeUrl") {
      const next = target.value;
      const prevParsed = parseYouTubeUrl(this.youtubeUrl);
      const nextParsed = parseYouTubeUrl(next);
      this.youtubeUrl = next;
      if (prevParsed.videoId !== nextParsed.videoId) {
        this.preview = null;
        this.trackName = "";
        this.errorMessage = "";
      }
      app.renderWorkspace();
    } else if (field === "trackName") {
      this.trackName = target.value;
    } else if (field === "audioFolder") {
      this.audioFolder = target.value;
    } else if (field === "existingPlaylistId") {
      this.existingPlaylistId = target.value;
      app.renderWorkspace();
    } else if (field === "newPlaylistName") {
      this.newPlaylistName = target.value;
    } else if (field === "bitrateKbps") {
      this.bitrateKbps = target.value;
    } else if (field === "volume") {
      this.volume = clampVolume(Number(target.value) / 100, 0.7);
      app.renderWorkspace();
    } else if (field === "repeat") {
      this.repeat = target.checked;
    } else if (field === "stopOthers") {
      this.stopOthers = target.checked;
    } else if (field === "companionToken") {
      this.companionToken = target.value;
    }
  }

  async handleAction(action, _event, target, app) {
    switch (action) {
      case "checkConnection":
        return this._checkConnection(app, { silent: false });
      case "fetchInfo":
        return this._fetchInfo(app);
      case "browseFolder":
        return this._browseFolder(app);
      case "convertAndPlay":
        return this._convertAndImport(app, { playImmediately: true });
      case "convertAndSave":
        return this._convertAndImport(app, { playImmediately: false });
      case "cancelJob":
        this.abortController?.abort();
        return;
      case "playStoredTrack":
        return this._playStoredTrack(target.dataset.playlistId, target.dataset.soundId, app);
      case "stopStoredTrack":
        return this._stopStoredTrack(target.dataset.playlistId, target.dataset.soundId, app);
      case "toggleStoredLoop":
        return this._toggleStoredLoop(target.dataset.playlistId, target.dataset.soundId, app);
      case "removeStoredTrack":
        return this._removeStoredTrack(target.dataset.playlistId, target.dataset.soundId, app);
      case "refreshLibrary":
        return app.renderWorkspace();
    }
  }

  async _checkConnection(app, { silent = false } = {}) {
    this.companionStatus = "checking";
    this.companionError = "";
    if (app) await app.renderWorkspace();

    const health = await checkCompanionHealth(this._getCompanionUrl(), {
      token: this.companionToken
    });

    if (health.online) {
      this.companionStatus = "online";
      this.companionInfo = health;
      this.companionError = "";
      if (!silent) ui.notifications.info(`Connected to Lilith YouTube Companion v${health.version}.`);
    } else {
      this.companionStatus = "offline";
      this.companionInfo = null;
      this.companionError = health.error || "Local companion is offline.";
      if (!silent) ui.notifications.warn(this.companionError);
    }

    if (app) await app.renderWorkspace();
  }

  _browseFolder(app) {
    const FilePickerImpl = foundry.applications.apps.FilePicker.implementation;
    new FilePickerImpl({
      type: "folder",
      current: normalizeAudioFolderPath(this.audioFolder),
      callback: (path) => {
        this.audioFolder = normalizeAudioFolderPath(path);
        app.renderWorkspace();
      }
    }).browse();
  }

  async _fetchInfo(app) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const parsed = parseYouTubeUrl(this.youtubeUrl);
    if (!parsed.ok) {
      ui.notifications.warn(parsed.reason);
      return;
    }

    this.isBusy = true;
    this.busyStage = "Fetching YouTube video details...";
    this.errorMessage = "";
    this.abortController = new AbortController();
    app.updateLiveStatus(this.busyStage);
    await app.renderWorkspace();

    try {
      const info = await fetchYouTubeInfo(this._getCompanionUrl(), parsed.canonicalUrl, {
        token: this.companionToken,
        signal: this.abortController.signal
      });
      this.preview = info;
      if (!this.trackName.trim()) {
        this.trackName = info.title;
      }
      this.statusMessage = `Loaded "${info.title}" (${formatDuration(info.durationSec)}). Ready to convert to MP3.`;
    } catch (err) {
      logger.error("Failed fetching YouTube video info", err);
      this.errorMessage = err?.message ?? "Failed to fetch YouTube info.";
      if (err?.code === "OFFLINE") this.companionStatus = "offline";
      ui.notifications.error(this.errorMessage);
    } finally {
      this.isBusy = false;
      this.busyStage = "";
      this.abortController = null;
      await app.renderWorkspace();
    }
  }

  async _convertAndImport(app, { playImmediately = false } = {}) {
    if (this.isBusy || !isAuthorizedGM()) return;
    const parsed = parseYouTubeUrl(this.youtubeUrl);
    if (!parsed.ok) {
      ui.notifications.warn(parsed.reason);
      return;
    }
    if (this.companionStatus !== "online") {
      ui.notifications.warn("Start the local YouTube companion before converting.");
      return;
    }

    this.isBusy = true;
    this.errorMessage = "";
    this.statusMessage = "";
    this.abortController = new AbortController();

    try {
      this.busyStage = "Converting YouTube audio to MP3 locally...";
      app.updateLiveStatus(this.busyStage);
      await app.renderWorkspace();

      const converted = await convertYouTubeToMp3(
        this._getCompanionUrl(),
        {
          url: parsed.canonicalUrl,
          bitrateKbps: Number(this.bitrateKbps) || 192,
          title: this.trackName.trim() || this.preview?.title || ""
        },
        {
          token: this.companionToken,
          signal: this.abortController.signal
        }
      );

      const finalTitle = this.trackName.trim() || converted.title || `YouTube Track (${parsed.videoId})`;
      const filename = sanitizeAudioFilename(finalTitle, parsed.videoId);
      const targetDir = normalizeAudioFolderPath(this.audioFolder);

      this.busyStage = `Uploading ${filename} (${(converted.byteLength / (1024 * 1024)).toFixed(1)} MB) to Foundry...`;
      app.updateLiveStatus(this.busyStage);
      await app.renderWorkspace();

      const uploaded = await uploadMp3Blob(converted.blob, filename, targetDir);

      this.busyStage = "Saving track to Foundry Playlist...";
      app.updateLiveStatus(this.busyStage);
      await app.renderWorkspace();

      const { playlist, created: playlistCreated } = await resolveOrCreatePlaylist({
        existingPlaylistId: this.existingPlaylistId,
        newPlaylistName: this.newPlaylistName
      });
      this.existingPlaylistId = playlist.id;

      const soundPayload = buildPlaylistSoundData({
        name: finalTitle,
        path: uploaded.path,
        repeat: this.repeat,
        volume: this.volume,
        videoId: parsed.videoId,
        author: converted.author || this.preview?.author || "",
        durationSec: converted.durationSec || this.preview?.durationSec || 0,
        bitrateKbps: Number(this.bitrateKbps) || 192
      });

      const sound = await createPlaylistSound(playlist, soundPayload);

      const ops = [];
      if (playlistCreated) {
        ops.push({
          kind: "deletePlaylistIfEmpty",
          playlistId: playlist.id,
          label: `Remove empty playlist "${playlist.name}"`
        });
      }
      ops.push({
        kind: "deletePlaylistSounds",
        playlistId: playlist.id,
        soundIds: [sound.id],
        label: `Remove "${sound.name}" from "${playlist.name}"`
      });

      if (playImmediately) {
        await playTrack(playlist, sound, { stopOthers: this.stopOthers });
      }

      const actionVerb = playImmediately ? "Converted, saved, and playing" : "Converted and saved";
      this.statusMessage = `${actionVerb} "${sound.name}" in playlist "${playlist.name}" (${uploaded.path}).`;

      sessionRollback.record({
        runId: makeRunId(this.id),
        toolId: this.id,
        toolTitle: "YouTube Music Importer",
        summary: this.statusMessage,
        operations: ops
      });

      ui.notifications.info(this.statusMessage);
    } catch (err) {
      if (err?.code === "ABORTED") {
        this.statusMessage = "Conversion cancelled.";
        ui.notifications.info(this.statusMessage);
      } else {
        logger.error("YouTube-to-MP3 import failed", err);
        this.errorMessage = err?.message ?? "Failed to convert or upload YouTube audio.";
        if (err?.code === "OFFLINE") this.companionStatus = "offline";
        ui.notifications.error(this.errorMessage);
      }
    } finally {
      this.isBusy = false;
      this.busyStage = "";
      this.abortController = null;
      await app.renderAll();
    }
  }

  async _playStoredTrack(playlistId, soundId, app) {
    if (!isAuthorizedGM()) return;
    const playlist = game.playlists?.get(playlistId);
    const sound = playlist?.sounds?.get(soundId);
    if (!playlist || !sound) {
      ui.notifications.warn("Track or playlist could not be found.");
      return;
    }
    await playTrack(playlist, sound, { stopOthers: this.stopOthers });
    this.statusMessage = `Playing "${sound.name}" from "${playlist.name}".`;
    await app.renderWorkspace();
  }

  async _stopStoredTrack(playlistId, soundId, app) {
    if (!isAuthorizedGM()) return;
    const playlist = game.playlists?.get(playlistId);
    const sound = playlist?.sounds?.get(soundId);
    if (!playlist || !sound) return;
    await stopTrack(playlist, sound);
    this.statusMessage = `Stopped "${sound.name}".`;
    await app.renderWorkspace();
  }

  async _toggleStoredLoop(playlistId, soundId, app) {
    if (!isAuthorizedGM()) return;
    const playlist = game.playlists?.get(playlistId);
    const sound = playlist?.sounds?.get(soundId);
    if (!playlist || !sound) return;
    await sound.update({ repeat: !sound.repeat });
    await app.renderWorkspace();
  }

  async _removeStoredTrack(playlistId, soundId, app) {
    if (!isAuthorizedGM()) return;
    const playlist = game.playlists?.get(playlistId);
    const sound = playlist?.sounds?.get(soundId);
    if (!playlist || !sound) return;
    const name = sound.name;
    await playlist.deleteEmbeddedDocuments("PlaylistSound", [soundId]);
    this.statusMessage = `Removed "${name}" from "${playlist.name}" (MP3 file remains in Foundry data folder).`;
    await app.renderWorkspace();
  }

  dispose() {
    this.abortController?.abort();
    for (const [hookName, id] of this._playlistHookIds) {
      if (typeof Hooks?.off === "function") Hooks.off(hookName, id);
    }
    this._playlistHookIds = [];
  }
}
