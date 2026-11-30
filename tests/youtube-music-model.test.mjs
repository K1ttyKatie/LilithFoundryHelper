import test from "node:test";
import assert from "node:assert/strict";
import { MODULE_ID, OUTCOME_STATUS } from "../scripts/core/constants.mjs";
import { createFoundryRollbackAdapter, RollbackStore } from "../scripts/core/rollback.mjs";
import {
  checkCompanionHealth,
  convertYouTubeToMp3,
  fetchYouTubeInfo
} from "../scripts/core/youtube-companion-client.mjs";
import {
  buildPlaylistSoundData,
  clampVolume,
  collectStoredYoutubeTracks,
  findTrackByVideoId,
  formatDuration,
  normalizeAudioFolderPath,
  parseYouTubeUrl,
  sanitizeAudioFilename,
  validateCompanionUrl
} from "../scripts/models/youtube-music-model.mjs";

test("parseYouTubeUrl accepts standard YouTube URL variants and rejects unsafe/non-YouTube URLs", () => {
  const validCases = [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?t=42",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ"
  ];
  for (const url of validCases) {
    const res = parseYouTubeUrl(url);
    assert.equal(res.ok, true, `Expected valid for ${url}`);
    assert.equal(res.videoId, "dQw4w9WgXcQ");
    assert.equal(res.canonicalUrl, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  }

  const invalidCases = [
    "",
    "not-a-url",
    "file:///etc/passwd",
    "https://evil.example.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com/watch?v=short",
    "http://127.0.0.1:38421/api/health"
  ];
  for (const url of invalidCases) {
    const res = parseYouTubeUrl(url);
    assert.equal(res.ok, false, `Expected invalid for ${url}`);
  }
});

test("sanitizeAudioFilename and normalizeAudioFolderPath prevent unsafe characters and traversal", () => {
  assert.equal(sanitizeAudioFilename('Boss Fight: "Dragon" / Theme?*', "abc12345678"), "Boss Fight Dragon Theme.mp3");
  assert.equal(sanitizeAudioFilename("   ", "abc12345678"), "youtube-abc12345678.mp3");
  assert.equal(sanitizeAudioFilename("Already.mp3", "abc12345678"), "Already.mp3");

  assert.equal(normalizeAudioFolderPath("/music/boss-themes/"), "music/boss-themes");
  assert.equal(normalizeAudioFolderPath("music\\combat\\"), "music/combat");
  assert.equal(normalizeAudioFolderPath("../secret/path"), "music/youtube");
  assert.equal(normalizeAudioFolderPath(""), "music/youtube");
});

test("validateCompanionUrl, formatDuration, clampVolume, and PlaylistSound helpers work accurately", () => {
  assert.equal(validateCompanionUrl("http://127.0.0.1:38421/").url, "http://127.0.0.1:38421");
  assert.equal(validateCompanionUrl("http://127.0.0.1:38421/").isLoopback, true);
  assert.equal(validateCompanionUrl("ftp://127.0.0.1:38421").ok, false);

  assert.equal(formatDuration(0), "--:--");
  assert.equal(formatDuration(65), "1:05");
  assert.equal(formatDuration(3661), "1:01:01");

  assert.equal(clampVolume(1.5), 1);
  assert.equal(clampVolume(-0.2), 0);
  assert.equal(clampVolume(0.75), 0.75);

  const payload = buildPlaylistSoundData({
    name: "Tavern Ambience",
    path: "music/youtube/Tavern Ambience.mp3",
    repeat: true,
    volume: 0.65,
    videoId: "dQw4w9WgXcQ",
    author: "Bard",
    durationSec: 210
  });
  assert.equal(payload.name, "Tavern Ambience");
  assert.equal(payload.flags[MODULE_ID].source, "youtube");
  assert.equal(payload.flags[MODULE_ID].videoId, "dQw4w9WgXcQ");

  const mockPlaylists = [
    {
      id: "pl-1",
      name: "YouTube Music",
      sounds: [
        { id: "s-1", name: "Regular Track", path: "music/a.mp3", flags: {} },
        {
          id: "s-2",
          name: "Tavern Ambience",
          path: "music/youtube/Tavern Ambience.mp3",
          playing: true,
          repeat: true,
          volume: 0.65,
          flags: { [MODULE_ID]: { source: "youtube", videoId: "dQw4w9WgXcQ", durationSec: 210, importedAt: "2026-11-30T10:00:00Z" } }
        }
      ]
    }
  ];
  const stored = collectStoredYoutubeTracks(mockPlaylists);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].playing, true);
  assert.equal(findTrackByVideoId(mockPlaylists, "dQw4w9WgXcQ")?.soundId, "s-2");
  assert.equal(findTrackByVideoId(mockPlaylists, "missing1234"), null);
});

test("youtube-companion-client handles health, info, MP3 conversion, and error states with mocked fetch", async () => {
  const healthFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { ok: true, version: "1.0.0", engine: "youtubei.js+ffmpeg-static", maxDurationSec: 3600 };
    }
  });
  const health = await checkCompanionHealth("http://127.0.0.1:38421", { fetchImpl: healthFetch });
  assert.equal(health.online, true);
  assert.equal(health.version, "1.0.0");

  const offlineHealth = await checkCompanionHealth("http://127.0.0.1:38421", {
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    }
  });
  assert.equal(offlineHealth.online, false);
  assert.equal(offlineHealth.code, "OFFLINE");

  const info = await fetchYouTubeInfo("http://127.0.0.1:38421", "https://www.youtube.com/watch?v=dQw4w9WgXcQ", {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          videoId: "dQw4w9WgXcQ",
          title: "Epic Battle",
          author: "Composer",
          durationSec: 185,
          thumbnailUrl: "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg",
          suggestedFilename: "Epic Battle.mp3"
        };
      }
    })
  });
  assert.equal(info.title, "Epic Battle");
  assert.equal(info.durationSec, 185);

  const mp3Bytes = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x01, 0x02]);
  const converted = await convertYouTubeToMp3(
    "http://127.0.0.1:38421",
    { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", bitrateKbps: 192 },
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "audio/mpeg",
          "content-length": String(mp3Bytes.byteLength),
          "x-track-title": encodeURIComponent("Epic Battle"),
          "x-track-filename": encodeURIComponent("Epic Battle.mp3"),
          "x-track-duration": "185",
          "x-video-id": "dQw4w9WgXcQ"
        }),
        async arrayBuffer() {
          return mp3Bytes.buffer;
        }
      })
    }
  );
  assert.equal(converted.filename, "Epic Battle.mp3");
  assert.equal(converted.byteLength, mp3Bytes.byteLength);
  assert.equal(converted.videoId, "dQw4w9WgXcQ");

  await assert.rejects(
    () =>
      convertYouTubeToMp3(
        "http://127.0.0.1:38421",
        { url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
        {
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ "content-type": "text/html" }),
            async arrayBuffer() {
              return new ArrayBuffer(10);
            }
          })
        }
      ),
    /Expected audio\/mpeg/
  );
});

test("RollbackStore supports deletePlaylistSounds and deletePlaylistIfEmpty", async () => {
  const prevGame = globalThis.game;
  const soundsMap = new Map([["snd-1", { id: "snd-1", name: "Battle Theme" }]]);
  let deletedPlaylist = false;
  const mockPlaylist = {
    id: "pl-1",
    name: "YouTube Music",
    sounds: soundsMap,
    async deleteEmbeddedDocuments(type, ids) {
      assert.equal(type, "PlaylistSound");
      for (const id of ids) soundsMap.delete(id);
    },
    async delete() {
      deletedPlaylist = true;
    }
  };

  globalThis.game = {
    playlists: new Map([["pl-1", mockPlaylist]])
  };

  try {
    const store = new RollbackStore();
    store.record({
      runId: "yt-run-1",
      toolId: "youtube-music",
      toolTitle: "YouTube Music Importer",
      summary: "Imported Battle Theme",
      operations: [
        { kind: "deletePlaylistIfEmpty", playlistId: "pl-1", label: "Remove empty playlist" },
        { kind: "deletePlaylistSounds", playlistId: "pl-1", soundIds: ["snd-1"], label: "Remove track" }
      ]
    });

    const entry = await store.undo("yt-run-1", createFoundryRollbackAdapter());
    assert.equal(entry.status, "rolled-back");
    assert.equal(entry.rollbackResults[0].status, OUTCOME_STATUS.APPLIED);
    assert.equal(entry.rollbackResults[1].status, OUTCOME_STATUS.APPLIED);
    assert.equal(soundsMap.size, 0);
    assert.equal(deletedPlaylist, true);
  } finally {
    globalThis.game = prevGame;
  }
});
