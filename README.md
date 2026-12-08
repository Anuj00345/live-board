# LiveBoard

A lightweight, real-time collaborative annotation board built with **Vanilla HTML/CSS/JS** and an embedded **Node.js + WebSocket (`ws`)** server.

## Features
- **Instant Room Links**: Open the page, click **Copy Invite Link**, and send the `?room=...` URL to your friend.
- **Live Streaming Strokes & Cursors**: See each other's cursors, names, and strokes as they are drawn.
- **Annotation Tools**: Pen, Highlighter, Arrow, Rectangle, Text Notes (click to create, click with Text tool to edit), Eraser, Pan (`Space` + drag), and Zoom.
- **Shared Image Background**: Upload a screenshot or diagram (`+ Image`) to annotate together on top of it.
- **Per-User Undo/Redo**: `Ctrl+Z` / `Ctrl+Y` undoes only your own actions without erasing your friend's work.
- **Export PNG & Auto-Save**: Room state saves to `data/rooms/<room>.json`, and you can export the current view as PNG anytime.

## Run Locally

```bash
npm install
npm start
```

Open `http://localhost:3000` in two browser tabs (using the same `?room=...` URL) to test live collaboration.

## Deploy on a Free Tier (so your friend at another location can join)

Because LiveBoard uses persistent WebSockets, deploy it to a Node.js host that supports WebSockets (not static-only hosts):

- **Render (Free Web Service)**:
  1. Push this folder to GitHub.
  2. Create a new **Web Service** on [render.com](https://render.com) connected to your repo.
  3. Build command: `npm install`
  4. Start command: `npm start`
  5. Open your `https://<app>.onrender.com` URL and share the invite link!

- **Glitch / Railway / Fly.io**:
  - Any Node 18+ host works out of the box—the server automatically reads `process.env.PORT` and switches to `wss://` when served over HTTPS.
