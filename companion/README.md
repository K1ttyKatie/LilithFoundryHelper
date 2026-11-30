# Lilith YouTube-to-MP3 Local Companion

A tiny, 100% local Node.js service that converts YouTube links into `.mp3` files on your own machine—**zero third-party converter websites**—for the **YouTube Music** tab in **Lilith Helper Workbench** (Foundry VTT v14).

## Why a Local Companion?

Foundry VTT modules run inside the web browser, and browsers block direct cross-origin downloads from `youtube.com` / `googlevideo.com` via CORS. Running this tiny local server on `127.0.0.1:38421` handles the YouTube audio extraction (`youtubei.js` with `@distube/ytdl-core` fallback) and MP3 encoding (`ffmpeg-static`) entirely on your PC or Foundry host, then hands the finished `.mp3` to the Foundry module to upload into your world's audio folder and `Playlist`.

## Quick Start

Requires **Node.js 20+**.

```bash
cd companion
npm install
npm start
```

On Windows, you can also double-click `start-companion.bat`.

When running, you should see:
```text
[Lilith YouTube Companion v1.0.0] Listening on http://127.0.0.1:38421
Local-only loopback mode. Press Ctrl+C to stop.
```

Then open **Lilith Helper Workbench → Audio & Music → YouTube Music** in Foundry VTT.

## Optional Environment Variables

| Variable | Default | Description |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind address (keep `127.0.0.1` for local-only security) |
| `PORT` | `38421` | Listening port (update **YouTube Companion URL** in Foundry module settings if changed) |
| `COMPANION_TOKEN` | *(empty)* | Optional shared secret required in the `X-Companion-Token` header |
| `MAX_DURATION_SEC` | `3600` | Maximum allowed video duration in seconds (default 60 minutes) |
| `MAX_BYTES` | `67108864` | Maximum converted MP3 file size in bytes (default 64 MB) |

## Remote HTTPS Foundry Notes

- **Chrome / Edge / Brave**: Allows an `https://` Foundry server to call your local `http://127.0.0.1:38421` companion automatically (this server sends `Access-Control-Allow-Private-Network: true`). If prompted by Chrome to allow local network access, click **Allow**.
- **Firefox**: Blocks mixed-content calls from `https://` pages to `http://127.0.0.1` unless Foundry is accessed over `http://localhost` or the companion is placed behind an HTTPS reverse proxy.
