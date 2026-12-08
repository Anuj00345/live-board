(() => {
  const canvas = document.getElementById("boardCanvas");
  const ctx = canvas.getContext("2d");
  const cursorsLayer = document.getElementById("cursorsLayer");

  const roomBadge = document.getElementById("roomBadge");
  const copyLinkBtn = document.getElementById("copyLinkBtn");
  const newRoomBtn = document.getElementById("newRoomBtn");
  const nameInput = document.getElementById("nameInput");
  const presenceList = document.getElementById("presenceList");
  const statusPill = document.getElementById("statusPill");

  const bgUploadInput = document.getElementById("bgUploadInput");
  const bgUploadBtn = document.getElementById("bgUploadBtn");
  const bgClearBtn = document.getElementById("bgClearBtn");
  const exportBtn = document.getElementById("exportBtn");
  const clearBtn = document.getElementById("clearBtn");

  const moodBoardToggleBtn = document.getElementById("moodBoardToggleBtn");
  const moodBoardPanel = document.getElementById("moodBoardPanel");
  const moodPanelCloseBtn = document.getElementById("moodPanelCloseBtn");
  const brandTitleInput = document.getElementById("brandTitleInput");
  const insertMoodTemplateBtn = document.getElementById("insertMoodTemplateBtn");
  const frameTitleInput = document.getElementById("frameTitleInput");
  const addFrameBtn = document.getElementById("addFrameBtn");
  const swatchColorInput = document.getElementById("swatchColorInput");
  const swatchLabelInput = document.getElementById("swatchLabelInput");
  const addSwatchBtn = document.getElementById("addSwatchBtn");
  const moodImageInput = document.getElementById("moodImageInput");
  const addMoodImageBtn = document.getElementById("addMoodImageBtn");

  const undoBtn = document.getElementById("undoBtn");
  const redoBtn = document.getElementById("redoBtn");
  const zoomOutBtn = document.getElementById("zoomOutBtn");
  const zoomResetBtn = document.getElementById("zoomResetBtn");
  const zoomInBtn = document.getElementById("zoomInBtn");
  const colorPicker = document.getElementById("colorPicker");

  const noteEditor = document.getElementById("noteEditor");
  const noteTextarea = document.getElementById("noteTextarea");
  const noteCancelBtn = document.getElementById("noteCancelBtn");
  const noteSaveBtn = document.getElementById("noteSaveBtn");
  const toastEl = document.getElementById("toast");

  // --- Room & Identity ---
  function generateRoomId() {
    return "board-" + Math.random().toString(36).slice(2, 8);
  }

  const params = new URLSearchParams(window.location.search);
  let roomId = params.get("room");
  if (!roomId) {
    roomId = generateRoomId();
    params.set("room", roomId);
    window.history.replaceState({}, "", `${window.location.pathname}?${params.toString()}`);
  }
  roomBadge.textContent = roomId;

  const savedName = localStorage.getItem("liveboard_name") || "";
  if (savedName) nameInput.value = savedName;

  // --- State ---
  let ws = null;
  let selfUser = null;
  let reconnectAttempts = 0;
  let reconnectTimer = null;

  let items = [];
  let background = null; // { dataUrl, width, height, x, y }
  let backgroundImg = null;
  const activeRemoteStrokes = new Map();
  const remoteCursors = new Map();
  const imageCache = new Map();

  let currentTool = "pen";
  let currentColor = "#1e293b";
  let currentSize = 4;
  let spacePressed = false;
  let selectedItemId = null;

  const camera = { x: 0, y: 0, zoom: 1 };
  let isPointerDown = false;
  let isPanning = false;
  let panStart = { x: 0, y: 0 };
  let activeDraft = null;
  let dragAction = null; // { mode: 'move' | 'resize', item, startX, startY, origX, origY, origW, origH, lastSyncAt }
  let erasedDuringDrag = new Set();
  let editingNote = null; // { id?, x, y }

  const undoStack = [];
  const redoStack = [];

  let lastCursorSentAt = 0;
  let toastTimer = null;
  let renderScheduled = false;

  // --- Utilities ---
  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 2200);
  }

  function screenToWorld(sx, sy) {
    return {
      x: (sx - camera.x) / camera.zoom,
      y: (sy - camera.y) / camera.zoom,
    };
  }

  function worldToScreen(wx, wy) {
    return {
      x: wx * camera.zoom + camera.x,
      y: wy * camera.zoom + camera.y,
    };
  }

  function sendWs(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function updateHistoryButtons() {
    undoBtn.disabled = undoStack.length === 0;
    redoBtn.disabled = redoStack.length === 0;
  }

  function setStatus(state, label) {
    statusPill.className = `status-pill ${state}`;
    statusPill.textContent = label;
  }

  function setBackground(bg) {
    background = bg;
    if (!bg) {
      backgroundImg = null;
      bgClearBtn.classList.add("hidden");
      requestRender();
      return;
    }
    const img = new Image();
    img.onload = () => {
      backgroundImg = img;
      bgClearBtn.classList.remove("hidden");
      requestRender();
    };
    img.src = bg.dataUrl;
  }

  // --- Browser Local Storage (IndexedDB per room, auto-restores after free-tier sleep) ---
  const DB_NAME = "liveboard_db";
  const DB_STORE = "rooms";
  let localSaveTimer = null;
  let localCachePromise = Promise.resolve(null);

  function openBoardDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(DB_STORE)) {
          db.createObjectStore(DB_STORE, { keyPath: "roomId" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function loadRoomLocally(id) {
    try {
      const db = await openBoardDb();
      return await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, "readonly");
        const req = tx.objectStore(DB_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function saveRoomLocally(id, roomItems, roomBg) {
    try {
      const db = await openBoardDb();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).put({
          roomId: id,
          items: roomItems,
          background: roomBg,
          updatedAt: Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // Ignore storage quota / private mode errors
    }
  }

  async function clearRoomLocally(id) {
    clearTimeout(localSaveTimer);
    try {
      const db = await openBoardDb();
      await new Promise((resolve) => {
        const tx = db.transaction(DB_STORE, "readwrite");
        tx.objectStore(DB_STORE).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // Ignore
    }
  }

  function scheduleLocalSave() {
    clearTimeout(localSaveTimer);
    localSaveTimer = setTimeout(() => {
      saveRoomLocally(roomId, items, background);
    }, 350);
  }

  async function initLocalCache() {
    const cached = await loadRoomLocally(roomId);
    if (cached && ((Array.isArray(cached.items) && cached.items.length > 0) || cached.background)) {
      if (items.length === 0 && !background) {
        items = Array.isArray(cached.items) ? cached.items : [];
        setBackground(cached.background || null);
        requestRender();
      }
      return cached;
    }
    return null;
  }

  // --- Canvas Sizing & Rendering ---
  function resizeCanvas() {
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    requestRender();
  }

  function requestRender() {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      render();
    });
  }

  function drawGrid(width, height) {
    const step = 28 * camera.zoom;
    if (step < 8) return;

    const offsetX = ((camera.x % step) + step) % step;
    const offsetY = ((camera.y % step) + step) % step;

    ctx.fillStyle = "#cbd5e1";
    for (let x = offsetX; x < width; x += step) {
      for (let y = offsetY; y < height; y += step) {
        ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
      }
    }
  }

  function drawStroke(targetCtx, item) {
    const pts = item.points;
    if (!pts || pts.length === 0) return;

    targetCtx.save();
    targetCtx.lineCap = "round";
    targetCtx.lineJoin = "round";
    targetCtx.strokeStyle = item.color;
    targetCtx.lineWidth = item.tool === "highlighter" ? item.size * 3.2 : item.size;
    targetCtx.globalAlpha = item.tool === "highlighter" ? 0.35 : 1;

    targetCtx.beginPath();
    if (pts.length === 1) {
      targetCtx.fillStyle = item.color;
      targetCtx.arc(pts[0][0], pts[0][1], targetCtx.lineWidth / 2, 0, Math.PI * 2);
      targetCtx.fill();
      targetCtx.restore();
      return;
    }

    targetCtx.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length - 1; i++) {
      const midX = (pts[i][0] + pts[i + 1][0]) / 2;
      const midY = (pts[i][1] + pts[i + 1][1]) / 2;
      targetCtx.quadraticCurveTo(pts[i][0], pts[i][1], midX, midY);
    }
    const last = pts[pts.length - 1];
    targetCtx.lineTo(last[0], last[1]);
    targetCtx.stroke();
    targetCtx.restore();
  }

  function drawArrow(targetCtx, item) {
    const { x1, y1, x2, y2, color, size } = item;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const headLen = Math.max(12, size * 3.5);

    targetCtx.save();
    targetCtx.strokeStyle = color;
    targetCtx.fillStyle = color;
    targetCtx.lineWidth = size;
    targetCtx.lineCap = "round";
    targetCtx.lineJoin = "round";

    targetCtx.beginPath();
    targetCtx.moveTo(x1, y1);
    targetCtx.lineTo(x2, y2);
    targetCtx.stroke();

    targetCtx.beginPath();
    targetCtx.moveTo(x2, y2);
    targetCtx.lineTo(
      x2 - headLen * Math.cos(angle - Math.PI / 6),
      y2 - headLen * Math.sin(angle - Math.PI / 6)
    );
    targetCtx.lineTo(
      x2 - headLen * Math.cos(angle + Math.PI / 6),
      y2 - headLen * Math.sin(angle + Math.PI / 6)
    );
    targetCtx.closePath();
    targetCtx.fill();
    targetCtx.restore();
  }

  function drawRect(targetCtx, item) {
    targetCtx.save();
    targetCtx.strokeStyle = item.color;
    targetCtx.lineWidth = item.size;
    targetCtx.lineJoin = "round";
    targetCtx.strokeRect(item.x, item.y, item.w, item.h);
    targetCtx.restore();
  }

  function drawTextNote(targetCtx, item) {
    const lines = String(item.text || "").split("\n");
    const fontSize = Math.max(14, 12 + item.size * 1.2);
    const lineHeight = fontSize * 1.3;
    const padX = 10;
    const padY = 8;

    targetCtx.save();
    targetCtx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    let maxW = 60;
    for (const line of lines) {
      maxW = Math.max(maxW, targetCtx.measureText(line).width);
    }

    const boxW = maxW + padX * 2;
    const boxH = lines.length * lineHeight + padY * 2;

    targetCtx.fillStyle = "rgba(255, 253, 231, 0.96)";
    targetCtx.strokeStyle = item.color;
    targetCtx.lineWidth = 1.5;

    targetCtx.beginPath();
    targetCtx.roundRect(item.x, item.y, boxW, boxH, 8);
    targetCtx.fill();
    targetCtx.stroke();

    targetCtx.fillStyle = item.color;
    targetCtx.textBaseline = "top";
    lines.forEach((line, i) => {
      targetCtx.fillText(line, item.x + padX, item.y + padY + i * lineHeight);
    });
    targetCtx.restore();
  }

  function getCachedImage(dataUrl) {
    let entry = imageCache.get(dataUrl);
    if (entry) return entry.loaded ? entry.img : null;

    const img = new Image();
    entry = { img, loaded: false };
    imageCache.set(dataUrl, entry);
    img.onload = () => {
      entry.loaded = true;
      requestRender();
    };
    img.src = dataUrl;
    return null;
  }

  function drawFrame(targetCtx, item) {
    targetCtx.save();
    targetCtx.fillStyle = "rgba(255, 255, 255, 0.72)";
    targetCtx.strokeStyle = item.color || "#94a3b8";
    targetCtx.lineWidth = 2;
    targetCtx.setLineDash([6, 5]);
    targetCtx.beginPath();
    targetCtx.roundRect(item.x, item.y, item.w, item.h, 14);
    targetCtx.fill();
    targetCtx.stroke();
    targetCtx.setLineDash([]);

    // Section title pill
    const title = String(item.title || "Section");
    targetCtx.font = '600 13px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const textW = targetCtx.measureText(title).width;
    targetCtx.fillStyle = item.color || "#334155";
    targetCtx.beginPath();
    targetCtx.roundRect(item.x + 12, item.y + 10, textW + 18, 26, 999);
    targetCtx.fill();

    targetCtx.fillStyle = "#ffffff";
    targetCtx.textBaseline = "middle";
    targetCtx.fillText(title, item.x + 21, item.y + 23);
    targetCtx.restore();
  }

  function drawImageCard(targetCtx, item) {
    targetCtx.save();
    targetCtx.fillStyle = "#ffffff";
    targetCtx.strokeStyle = "#cbd5e1";
    targetCtx.lineWidth = 1.5;
    targetCtx.beginPath();
    targetCtx.roundRect(item.x, item.y, item.w, item.h, 10);
    targetCtx.fill();
    targetCtx.stroke();

    const img = getCachedImage(item.dataUrl);
    if (img) {
      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.roundRect(item.x + 4, item.y + 4, Math.max(1, item.w - 8), Math.max(1, item.h - 8), 7);
      targetCtx.clip();
      targetCtx.drawImage(img, item.x + 4, item.y + 4, Math.max(1, item.w - 8), Math.max(1, item.h - 8));
      targetCtx.restore();
    } else {
      targetCtx.fillStyle = "#94a3b8";
      targetCtx.font = '500 12px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      targetCtx.fillText("Loading image...", item.x + 14, item.y + 26);
    }
    targetCtx.restore();
  }

  function drawPaletteCard(targetCtx, item) {
    const w = item.w || 128;
    const h = item.h || 148;
    const swatchH = h - 46;

    targetCtx.save();
    targetCtx.fillStyle = "#ffffff";
    targetCtx.strokeStyle = "#cbd5e1";
    targetCtx.lineWidth = 1.5;
    targetCtx.beginPath();
    targetCtx.roundRect(item.x, item.y, w, h, 10);
    targetCtx.fill();
    targetCtx.stroke();

    targetCtx.fillStyle = item.color || "#2563eb";
    targetCtx.beginPath();
    targetCtx.roundRect(item.x + 6, item.y + 6, w - 12, swatchH, 7);
    targetCtx.fill();

    targetCtx.fillStyle = "#0f172a";
    targetCtx.textBaseline = "top";
    targetCtx.font = '700 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    targetCtx.fillText(String(item.color || "").toUpperCase(), item.x + 10, item.y + swatchH + 12);

    targetCtx.fillStyle = "#64748b";
    targetCtx.font = '500 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    targetCtx.fillText(String(item.label || "Brand Color"), item.x + 10, item.y + swatchH + 27);
    targetCtx.restore();
  }

  function drawItem(targetCtx, item) {
    if (!item) return;
    switch (item.type) {
      case "frame":
        drawFrame(targetCtx, item);
        break;
      case "imageCard":
        drawImageCard(targetCtx, item);
        break;
      case "paletteCard":
        drawPaletteCard(targetCtx, item);
        break;
      case "stroke":
        drawStroke(targetCtx, item);
        break;
      case "arrow":
        drawArrow(targetCtx, item);
        break;
      case "rect":
        drawRect(targetCtx, item);
        break;
      case "text":
        drawTextNote(targetCtx, item);
        break;
    }
  }

  function renderLayeredItems(targetCtx) {
    for (const item of items) {
      if (item.type === "frame") drawItem(targetCtx, item);
    }
    for (const item of items) {
      if (item.type === "imageCard" || item.type === "paletteCard") drawItem(targetCtx, item);
    }
    for (const item of items) {
      if (item.type !== "frame" && item.type !== "imageCard" && item.type !== "paletteCard") {
        drawItem(targetCtx, item);
      }
    }
  }

  function drawSelectionBox(targetCtx, item) {
    const b = getMovableBounds(item);
    if (!b) return;
    targetCtx.save();
    targetCtx.strokeStyle = "#2563eb";
    targetCtx.lineWidth = 2 / camera.zoom;
    targetCtx.setLineDash([5 / camera.zoom, 4 / camera.zoom]);
    targetCtx.strokeRect(b.x - 3, b.y - 3, b.w + 6, b.h + 6);
    targetCtx.setLineDash([]);

    if (item.type === "frame" || item.type === "imageCard") {
      const hs = 10 / camera.zoom;
      targetCtx.fillStyle = "#2563eb";
      targetCtx.strokeStyle = "#ffffff";
      targetCtx.lineWidth = 1.5 / camera.zoom;
      targetCtx.fillRect(b.x + b.w - hs / 2, b.y + b.h - hs / 2, hs, hs);
      targetCtx.strokeRect(b.x + b.w - hs / 2, b.y + b.h - hs / 2, hs, hs);
    }
    targetCtx.restore();
  }

  function render() {
    const dpr = window.devicePixelRatio || 1;
    const w = window.innerWidth;
    const h = window.innerHeight;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    drawGrid(w, h);

    ctx.save();
    ctx.translate(camera.x, camera.y);
    ctx.scale(camera.zoom, camera.zoom);

    if (background && backgroundImg) {
      ctx.drawImage(
        backgroundImg,
        background.x,
        background.y,
        background.width,
        background.height
      );
    }

    renderLayeredItems(ctx);

    for (const remoteStroke of activeRemoteStrokes.values()) {
      drawItem(ctx, remoteStroke);
    }

    if (activeDraft) {
      drawItem(ctx, activeDraft);
    }

    if (currentTool === "select" && selectedItemId) {
      const sel = items.find((i) => i.id === selectedItemId);
      if (sel) drawSelectionBox(ctx, sel);
    }

    ctx.restore();
    updateRemoteCursorPositions();
  }

  // --- Remote Cursors & Presence ---
  function renderPresence(users) {
    presenceList.innerHTML = "";
    for (const u of users) {
      const chip = document.createElement("span");
      chip.className = "presence-chip";
      const isSelf = selfUser && u.id === selfUser.id;
      chip.innerHTML = `<span class="presence-dot" style="background:${u.color}"></span>`;
      const label = document.createElement("span");
      label.textContent = isSelf ? `${u.name} (you)` : u.name;
      chip.appendChild(label);
      presenceList.appendChild(chip);
    }
  }

  function updateRemoteCursor(msg) {
    let entry = remoteCursors.get(msg.userId);
    if (!entry) {
      const el = document.createElement("div");
      el.className = "remote-cursor";
      el.innerHTML = `
        <div class="remote-cursor-pointer" style="background:${msg.color}"></div>
        <div class="remote-cursor-label" style="background:${msg.color}"></div>
      `;
      cursorsLayer.appendChild(el);
      entry = { el, x: msg.x, y: msg.y, name: msg.name, color: msg.color };
      remoteCursors.set(msg.userId, entry);
    }
    entry.x = msg.x;
    entry.y = msg.y;
    entry.name = msg.name;
    entry.color = msg.color;

    const labelEl = entry.el.querySelector(".remote-cursor-label");
    const pointerEl = entry.el.querySelector(".remote-cursor-pointer");
    labelEl.textContent = msg.name || "Friend";
    labelEl.style.background = msg.color;
    pointerEl.style.background = msg.color;

    const pos = worldToScreen(entry.x, entry.y);
    entry.el.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
  }

  function updateRemoteCursorPositions() {
    for (const entry of remoteCursors.values()) {
      const pos = worldToScreen(entry.x, entry.y);
      entry.el.style.transform = `translate3d(${pos.x}px, ${pos.y}px, 0)`;
    }
  }

  function removeRemoteCursor(userId) {
    const entry = remoteCursors.get(userId);
    if (entry) {
      entry.el.remove();
      remoteCursors.delete(userId);
    }
  }

  // --- Hit Testing for Eraser & Text Editing ---
  function distToSegment(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - x1, py - y1);
    let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }

  function getTextBounds(item) {
    const lines = String(item.text || "").split("\n");
    const fontSize = Math.max(14, 12 + item.size * 1.2);
    const lineHeight = fontSize * 1.3;
    ctx.save();
    ctx.font = `500 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
    let maxW = 60;
    for (const line of lines) {
      maxW = Math.max(maxW, ctx.measureText(line).width);
    }
    ctx.restore();
    return {
      x: item.x,
      y: item.y,
      w: maxW + 20,
      h: lines.length * lineHeight + 16,
    };
  }

  function getMovableBounds(item) {
    if (!item) return null;
    if (item.type === "text") return getTextBounds(item);
    if (item.type === "imageCard" || item.type === "frame") {
      return { x: item.x, y: item.y, w: item.w, h: item.h };
    }
    if (item.type === "paletteCard") {
      return { x: item.x, y: item.y, w: item.w || 128, h: item.h || 148 };
    }
    return null;
  }

  function isOnResizeHandle(item, wx, wy) {
    if (item.type !== "frame" && item.type !== "imageCard") return false;
    const b = getMovableBounds(item);
    const tol = 12 / camera.zoom;
    return Math.abs(wx - (b.x + b.w)) <= tol && Math.abs(wy - (b.y + b.h)) <= tol;
  }

  function findMovableAt(wx, wy) {
    // Check top layers first: text -> imageCard / paletteCard -> frame (header/border)
    const order = ["text", "imageCard", "paletteCard", "frame"];
    for (const type of order) {
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i];
        if (item.type !== type) continue;
        const b = getMovableBounds(item);
        if (!b) continue;
        if (type === "frame") {
          const onHeader = wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + 44;
          const onBorder =
            distToSegment(wx, wy, b.x, b.y, b.x + b.w, b.y) <= 10 / camera.zoom ||
            distToSegment(wx, wy, b.x + b.w, b.y, b.x + b.w, b.y + b.h) <= 10 / camera.zoom ||
            distToSegment(wx, wy, b.x + b.w, b.y + b.h, b.x, b.y + b.h) <= 10 / camera.zoom ||
            distToSegment(wx, wy, b.x, b.y + b.h, b.x, b.y) <= 10 / camera.zoom;
          if (onHeader || onBorder) return item;
        } else if (wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + b.h) {
          return item;
        }
      }
    }
    return null;
  }

  function hitTestItem(item, wx, wy, tolerance) {
    if (item.type === "stroke") {
      const r = tolerance + (item.tool === "highlighter" ? item.size * 1.6 : item.size / 2);
      const pts = item.points;
      if (!pts || pts.length === 0) return false;
      if (pts.length === 1) {
        return Math.hypot(wx - pts[0][0], wy - pts[0][1]) <= r;
      }
      for (let i = 0; i < pts.length - 1; i++) {
        if (distToSegment(wx, wy, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= r) {
          return true;
        }
      }
      return false;
    }

    if (item.type === "arrow") {
      return distToSegment(wx, wy, item.x1, item.y1, item.x2, item.y2) <= tolerance + item.size;
    }

    if (item.type === "rect") {
      const minX = Math.min(item.x, item.x + item.w);
      const maxX = Math.max(item.x, item.x + item.w);
      const minY = Math.min(item.y, item.y + item.h);
      const maxY = Math.max(item.y, item.y + item.h);
      const r = tolerance + item.size / 2;
      return (
        distToSegment(wx, wy, minX, minY, maxX, minY) <= r ||
        distToSegment(wx, wy, maxX, minY, maxX, maxY) <= r ||
        distToSegment(wx, wy, maxX, maxY, minX, maxY) <= r ||
        distToSegment(wx, wy, minX, maxY, minX, minY) <= r
      );
    }

    if (item.type === "text" || item.type === "imageCard" || item.type === "paletteCard") {
      const b = getMovableBounds(item);
      return wx >= b.x - 4 && wx <= b.x + b.w + 4 && wy >= b.y - 4 && wy <= b.y + b.h + 4;
    }

    if (item.type === "frame") {
      const b = getMovableBounds(item);
      const onHeader = wx >= b.x && wx <= b.x + b.w && wy >= b.y && wy <= b.y + 42;
      const onBorder =
        distToSegment(wx, wy, b.x, b.y, b.x + b.w, b.y) <= tolerance + 4 ||
        distToSegment(wx, wy, b.x + b.w, b.y, b.x + b.w, b.y + b.h) <= tolerance + 4 ||
        distToSegment(wx, wy, b.x + b.w, b.y + b.h, b.x, b.y + b.h) <= tolerance + 4 ||
        distToSegment(wx, wy, b.x, b.y + b.h, b.x, b.y) <= tolerance + 4;
      return onHeader || onBorder;
    }

    return false;
  }

  function eraseAt(wx, wy) {
    const tol = 10 / camera.zoom;
    const toDelete = [];
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (!erasedDuringDrag.has(item.id) && hitTestItem(item, wx, wy, tol)) {
        erasedDuringDrag.add(item.id);
        toDelete.push(item);
      }
    }
    if (toDelete.length === 0) return;

    const ids = toDelete.map((i) => i.id);
    const idSet = new Set(ids);
    items = items.filter((i) => !idSet.has(i.id));

    for (const item of toDelete) {
      undoStack.push({ type: "delete", item });
    }
    redoStack.length = 0;
    updateHistoryButtons();
    sendWs({ type: "item:delete", ids });
    scheduleLocalSave();
    requestRender();
  }

  // --- WebSocket Connection ---
  function connect() {
    clearTimeout(reconnectTimer);
    setStatus("connecting", "Connecting...");

    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const nameParam = encodeURIComponent(nameInput.value.trim());
    const wsUrl = `${protocol}//${window.location.host}/?room=${encodeURIComponent(roomId)}&name=${nameParam}`;

    ws = new WebSocket(wsUrl);

    ws.addEventListener("open", () => {
      reconnectAttempts = 0;
      setStatus("connected", "Live");
    });

    ws.addEventListener("message", async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      switch (msg.type) {
        case "room:init": {
          selfUser = msg.self;
          if (!nameInput.value.trim() && selfUser?.name) {
            nameInput.value = selfUser.name;
          }
          renderPresence(msg.users || []);

          const cached = await localCachePromise;
          const serverHasData =
            (Array.isArray(msg.items) && msg.items.length > 0) || Boolean(msg.background);

          if (serverHasData) {
            items = msg.items || [];
            setBackground(msg.background || null);
            scheduleLocalSave();
          } else if (
            cached &&
            ((Array.isArray(cached.items) && cached.items.length > 0) || cached.background)
          ) {
            items = Array.isArray(cached.items) ? cached.items : [];
            setBackground(cached.background || null);
            sendWs({ type: "room:restore", items, background });
            showToast("Restored saved board from your browser");
          } else {
            items = [];
            setBackground(null);
          }

          requestRender();
          break;
        }

        case "room:restored":
          items = Array.isArray(msg.items) ? msg.items : [];
          setBackground(msg.background || null);
          scheduleLocalSave();
          requestRender();
          break;

        case "presence:update":
          renderPresence(msg.users || []);
          break;

        case "cursor:move":
          updateRemoteCursor(msg);
          break;

        case "cursor:leave":
          removeRemoteCursor(msg.userId);
          break;

        case "stroke:start":
          if (msg.item) {
            activeRemoteStrokes.set(msg.item.id, msg.item);
            requestRender();
          }
          break;

        case "stroke:point": {
          const stroke = activeRemoteStrokes.get(msg.id);
          if (stroke && Array.isArray(msg.point)) {
            stroke.points.push(msg.point);
            requestRender();
          }
          break;
        }

        case "item:add":
          if (msg.item) {
            activeRemoteStrokes.delete(msg.item.id);
            const idx = items.findIndex((i) => i.id === msg.item.id);
            if (idx >= 0) items[idx] = msg.item;
            else items.push(msg.item);
            scheduleLocalSave();
            requestRender();
          }
          break;

        case "item:update":
          if (msg.item) {
            const idx = items.findIndex((i) => i.id === msg.item.id);
            if (idx >= 0) {
              items[idx] = msg.item;
              scheduleLocalSave();
              requestRender();
            }
          }
          break;

        case "item:delete": {
          const idSet = new Set(msg.ids || []);
          items = items.filter((i) => !idSet.has(i.id));
          if (selectedItemId && idSet.has(selectedItemId)) selectedItemId = null;
          scheduleLocalSave();
          requestRender();
          break;
        }

        case "background:set":
          setBackground(msg.background || null);
          scheduleLocalSave();
          break;

        case "background:clear":
          setBackground(null);
          scheduleLocalSave();
          break;

        case "board:clear":
          items = [];
          activeRemoteStrokes.clear();
          selectedItemId = null;
          undoStack.length = 0;
          redoStack.length = 0;
          setBackground(null);
          clearRoomLocally(roomId);
          updateHistoryButtons();
          showToast("Board cleared");
          break;
      }
    });

    ws.addEventListener("close", () => {
      setStatus("disconnected", "Reconnecting...");
      remoteCursors.forEach((entry) => entry.el.remove());
      remoteCursors.clear();
      activeRemoteStrokes.clear();

      const delay = Math.min(8000, 700 * Math.pow(1.6, reconnectAttempts++));
      reconnectTimer = setTimeout(connect, delay);
    });
  }

  // --- Note Editor ---
  function openNoteEditor(screenX, screenY, worldX, worldY, existingItem = null) {
    editingNote = existingItem
      ? { id: existingItem.id, x: existingItem.x, y: existingItem.y }
      : { id: null, x: worldX, y: worldY };

    noteTextarea.value = existingItem ? existingItem.text : "";
    const left = Math.min(window.innerWidth - 250, Math.max(12, screenX));
    const top = Math.min(window.innerHeight - 180, Math.max(70, screenY));
    noteEditor.style.left = `${left}px`;
    noteEditor.style.top = `${top}px`;
    noteEditor.classList.remove("hidden");
    setTimeout(() => noteTextarea.focus(), 0);
  }

  function closeNoteEditor() {
    noteEditor.classList.add("hidden");
    editingNote = null;
  }

  function saveNoteEditor() {
    if (!editingNote) return;
    const text = noteTextarea.value.trim();
    if (!text) {
      closeNoteEditor();
      return;
    }

    if (editingNote.id) {
      const idx = items.findIndex((i) => i.id === editingNote.id);
      if (idx >= 0) {
        items[idx] = { ...items[idx], text, color: currentColor, size: currentSize };
        sendWs({ type: "item:update", item: items[idx] });
      }
    } else {
      const newItem = {
        id: uuid(),
        type: "text",
        x: editingNote.x,
        y: editingNote.y,
        text,
        color: currentColor,
        size: currentSize,
        authorId: selfUser?.id,
      };
      items.push(newItem);
      undoStack.push({ type: "add", item: newItem });
      redoStack.length = 0;
      updateHistoryButtons();
      sendWs({ type: "item:add", item: newItem });
    }

    scheduleLocalSave();
    closeNoteEditor();
    requestRender();
  }

  noteCancelBtn.addEventListener("click", closeNoteEditor);
  noteSaveBtn.addEventListener("click", saveNoteEditor);
  noteTextarea.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      saveNoteEditor();
    } else if (e.key === "Escape") {
      closeNoteEditor();
    }
  });

  // --- Pointer Events on Canvas ---
  function updateCanvasCursor() {
    if (isPanning || spacePressed || currentTool === "pan") {
      canvas.style.cursor = isPanning ? "grabbing" : "grab";
    } else if (currentTool === "select") {
      canvas.style.cursor = dragAction
        ? dragAction.mode === "resize"
          ? "nwse-resize"
          : "grabbing"
        : "default";
    } else if (currentTool === "text") {
      canvas.style.cursor = "text";
    } else if (currentTool === "eraser") {
      canvas.style.cursor = "cell";
    } else {
      canvas.style.cursor = "crosshair";
    }
  }

  canvas.addEventListener("pointerdown", (e) => {
    if (!noteEditor.classList.contains("hidden")) {
      closeNoteEditor();
    }

    canvas.setPointerCapture(e.pointerId);
    const sx = e.clientX;
    const sy = e.clientY;
    const world = screenToWorld(sx, sy);

    // Middle-click, Space+Drag, or Pan tool
    if (e.button === 1 || spacePressed || currentTool === "pan") {
      isPanning = true;
      panStart = { x: sx - camera.x, y: sy - camera.y };
      updateCanvasCursor();
      return;
    }

    if (e.button !== 0) return;

    if (currentTool === "select") {
      isPointerDown = true;
      const currentSel = selectedItemId ? items.find((i) => i.id === selectedItemId) : null;
      if (currentSel && isOnResizeHandle(currentSel, world.x, world.y)) {
        dragAction = {
          mode: "resize",
          item: currentSel,
          before: { ...currentSel },
          startX: world.x,
          startY: world.y,
          origW: currentSel.w,
          origH: currentSel.h,
          lastSyncAt: 0,
        };
        updateCanvasCursor();
        requestRender();
        return;
      }

      const hit = findMovableAt(world.x, world.y);
      selectedItemId = hit ? hit.id : null;
      if (hit) {
        dragAction = {
          mode: "move",
          item: hit,
          before: { ...hit },
          startX: world.x,
          startY: world.y,
          origX: hit.x,
          origY: hit.y,
          lastSyncAt: 0,
        };
      }
      updateCanvasCursor();
      requestRender();
      return;
    }

    if (currentTool === "text") {
      // Check if clicking an existing note to edit it
      const existing = [...items]
        .reverse()
        .find((item) => item.type === "text" && hitTestItem(item, world.x, world.y, 4));
      openNoteEditor(sx, sy, world.x, world.y, existing || null);
      return;
    }

    isPointerDown = true;

    if (currentTool === "eraser") {
      erasedDuringDrag.clear();
      eraseAt(world.x, world.y);
      return;
    }

    if (currentTool === "pen" || currentTool === "highlighter") {
      activeDraft = {
        id: uuid(),
        type: "stroke",
        tool: currentTool,
        color: currentColor,
        size: currentSize,
        points: [[world.x, world.y]],
        authorId: selfUser?.id,
      };
      sendWs({ type: "stroke:start", item: activeDraft });
      requestRender();
      return;
    }

    if (currentTool === "arrow") {
      activeDraft = {
        id: uuid(),
        type: "arrow",
        color: currentColor,
        size: currentSize,
        x1: world.x,
        y1: world.y,
        x2: world.x,
        y2: world.y,
        authorId: selfUser?.id,
      };
      requestRender();
      return;
    }

    if (currentTool === "rect") {
      activeDraft = {
        id: uuid(),
        type: "rect",
        color: currentColor,
        size: currentSize,
        x: world.x,
        y: world.y,
        w: 0,
        h: 0,
        originX: world.x,
        originY: world.y,
        authorId: selfUser?.id,
      };
      requestRender();
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    const sx = e.clientX;
    const sy = e.clientY;
    const world = screenToWorld(sx, sy);

    // Throttled live cursor broadcast (~25fps)
    const now = performance.now();
    if (now - lastCursorSentAt > 40) {
      lastCursorSentAt = now;
      sendWs({ type: "cursor:move", x: world.x, y: world.y });
    }

    if (isPanning) {
      camera.x = sx - panStart.x;
      camera.y = sy - panStart.y;
      requestRender();
      return;
    }

    if (!isPointerDown) return;

    if (currentTool === "select" && dragAction) {
      const dx = world.x - dragAction.startX;
      const dy = world.y - dragAction.startY;
      const item = dragAction.item;

      if (dragAction.mode === "move") {
        item.x = Math.round(dragAction.origX + dx);
        item.y = Math.round(dragAction.origY + dy);
      } else if (dragAction.mode === "resize") {
        const minSize = item.type === "frame" ? 140 : 60;
        let nextW = Math.max(minSize, Math.round(dragAction.origW + dx));
        let nextH = Math.max(minSize, Math.round(dragAction.origH + dy));
        if (item.type === "imageCard" && !e.shiftKey) {
          const ratio = dragAction.origH / dragAction.origW;
          nextH = Math.max(minSize, Math.round(nextW * ratio));
        }
        item.w = nextW;
        item.h = nextH;
      }

      if (now - dragAction.lastSyncAt > 45) {
        dragAction.lastSyncAt = now;
        sendWs({ type: "item:update", item });
      }
      requestRender();
      return;
    }

    if (currentTool === "eraser") {
      eraseAt(world.x, world.y);
      return;
    }

    if (!activeDraft) return;

    if (activeDraft.type === "stroke") {
      const pts = activeDraft.points;
      const prev = pts[pts.length - 1];
      if (Math.hypot(world.x - prev[0], world.y - prev[1]) >= 1.5 / camera.zoom) {
        const pt = [Math.round(world.x * 10) / 10, Math.round(world.y * 10) / 10];
        pts.push(pt);
        sendWs({ type: "stroke:point", id: activeDraft.id, point: pt });
        requestRender();
      }
    } else if (activeDraft.type === "arrow") {
      activeDraft.x2 = world.x;
      activeDraft.y2 = world.y;
      requestRender();
    } else if (activeDraft.type === "rect") {
      activeDraft.x = Math.min(activeDraft.originX, world.x);
      activeDraft.y = Math.min(activeDraft.originY, world.y);
      activeDraft.w = Math.abs(world.x - activeDraft.originX);
      activeDraft.h = Math.abs(world.y - activeDraft.originY);
      requestRender();
    }
  });

  function finishPointer(e) {
    if (isPanning) {
      isPanning = false;
      updateCanvasCursor();
      return;
    }

    if (!isPointerDown) return;
    isPointerDown = false;
    erasedDuringDrag.clear();

    if (dragAction) {
      const { item, before } = dragAction;
      dragAction = null;
      updateCanvasCursor();
      if (
        item.x !== before.x ||
        item.y !== before.y ||
        item.w !== before.w ||
        item.h !== before.h
      ) {
        undoStack.push({ type: "update", before, after: { ...item } });
        redoStack.length = 0;
        updateHistoryButtons();
        sendWs({ type: "item:update", item });
        scheduleLocalSave();
      }
      requestRender();
      return;
    }

    if (!activeDraft) return;

    let shouldCommit = true;
    if (activeDraft.type === "arrow") {
      shouldCommit = Math.hypot(activeDraft.x2 - activeDraft.x1, activeDraft.y2 - activeDraft.y1) > 4;
    } else if (activeDraft.type === "rect") {
      shouldCommit = activeDraft.w > 4 || activeDraft.h > 4;
      delete activeDraft.originX;
      delete activeDraft.originY;
    }

    if (shouldCommit) {
      items.push(activeDraft);
      undoStack.push({ type: "add", item: activeDraft });
      redoStack.length = 0;
      updateHistoryButtons();
      sendWs({
        type: activeDraft.type === "stroke" ? "stroke:end" : "item:add",
        item: activeDraft,
      });
      scheduleLocalSave();
    } else if (activeDraft.type === "stroke") {
      sendWs({ type: "item:delete", ids: [activeDraft.id] });
    }

    activeDraft = null;
    requestRender();
  }

  canvas.addEventListener("pointerup", finishPointer);
  canvas.addEventListener("pointercancel", finishPointer);

  // Zoom via wheel around cursor
  function zoomAt(factor, centerX, centerY) {
    const nextZoom = Math.max(0.2, Math.min(4, camera.zoom * factor));
    const scale = nextZoom / camera.zoom;
    camera.x = centerX - (centerX - camera.x) * scale;
    camera.y = centerY - (centerY - camera.y) * scale;
    camera.zoom = nextZoom;
    zoomResetBtn.textContent = `${Math.round(camera.zoom * 100)}%`;
    requestRender();
  }

  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.1 : 0.9;
      zoomAt(factor, e.clientX, e.clientY);
    },
    { passive: false }
  );

  zoomInBtn.addEventListener("click", () =>
    zoomAt(1.2, window.innerWidth / 2, window.innerHeight / 2)
  );
  zoomOutBtn.addEventListener("click", () =>
    zoomAt(0.83, window.innerWidth / 2, window.innerHeight / 2)
  );
  zoomResetBtn.addEventListener("click", () => {
    camera.x = 0;
    camera.y = 0;
    camera.zoom = 1;
    zoomResetBtn.textContent = "100%";
    requestRender();
  });

  // --- Undo / Redo ---
  function undo() {
    const action = undoStack.pop();
    if (!action) return;

    if (action.type === "add") {
      items = items.filter((i) => i.id !== action.item.id);
      if (selectedItemId === action.item.id) selectedItemId = null;
      sendWs({ type: "item:delete", ids: [action.item.id] });
      redoStack.push(action);
    } else if (action.type === "delete") {
      items.push(action.item);
      sendWs({ type: "item:add", item: action.item });
      redoStack.push(action);
    } else if (action.type === "update") {
      const idx = items.findIndex((i) => i.id === action.before.id);
      if (idx >= 0) {
        items[idx] = { ...action.before };
        sendWs({ type: "item:update", item: items[idx] });
      }
      redoStack.push(action);
    }

    updateHistoryButtons();
    scheduleLocalSave();
    requestRender();
  }

  function redo() {
    const action = redoStack.pop();
    if (!action) return;

    if (action.type === "add") {
      items.push(action.item);
      sendWs({ type: "item:add", item: action.item });
      undoStack.push(action);
    } else if (action.type === "delete") {
      items = items.filter((i) => i.id !== action.item.id);
      if (selectedItemId === action.item.id) selectedItemId = null;
      sendWs({ type: "item:delete", ids: [action.item.id] });
      undoStack.push(action);
    } else if (action.type === "update") {
      const idx = items.findIndex((i) => i.id === action.after.id);
      if (idx >= 0) {
        items[idx] = { ...action.after };
        sendWs({ type: "item:update", item: items[idx] });
      }
      undoStack.push(action);
    }

    updateHistoryButtons();
    scheduleLocalSave();
    requestRender();
  }

  undoBtn.addEventListener("click", undo);
  redoBtn.addEventListener("click", redo);

  // --- Toolbar Controls ---
  function selectTool(tool) {
    currentTool = tool;
    document.querySelectorAll(".tool-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tool === tool);
    });
    updateCanvasCursor();
  }

  document.querySelectorAll(".tool-btn").forEach((btn) => {
    btn.addEventListener("click", () => selectTool(btn.dataset.tool));
  });

  document.querySelectorAll(".swatch").forEach((swatch) => {
    swatch.addEventListener("click", () => {
      currentColor = swatch.dataset.color;
      colorPicker.value = currentColor;
      document.querySelectorAll(".swatch").forEach((s) => s.classList.remove("active"));
      swatch.classList.add("active");
    });
  });

  colorPicker.addEventListener("input", () => {
    currentColor = colorPicker.value;
    document.querySelectorAll(".swatch").forEach((s) => s.classList.remove("active"));
  });

  document.querySelectorAll(".size-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentSize = Number(btn.dataset.size);
      document.querySelectorAll(".size-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
    });
  });

  // --- Top Bar Actions ---
  copyLinkBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      showToast("Invite link copied — send it to your friend!");
    } catch {
      window.prompt("Copy this invite link:", window.location.href);
    }
  });

  newRoomBtn.addEventListener("click", () => {
    const nextRoom = generateRoomId();
    window.location.href = `${window.location.pathname}?room=${encodeURIComponent(nextRoom)}`;
  });

  nameInput.addEventListener("change", () => {
    const cleaned = nameInput.value.trim().slice(0, 24);
    localStorage.setItem("liveboard_name", cleaned);
    if (cleaned) {
      sendWs({ type: "user:rename", name: cleaned });
    }
  });

  clearBtn.addEventListener("click", () => {
    if (items.length === 0 && !background) return;
    if (!window.confirm("Clear the board for everyone in this room?")) return;
    items = [];
    selectedItemId = null;
    undoStack.length = 0;
    redoStack.length = 0;
    setBackground(null);
    clearRoomLocally(roomId);
    updateHistoryButtons();
    sendWs({ type: "board:clear" });
    requestRender();
  });

  // Shared helper to resize & encode uploaded/pasted/dropped images
  function encodeImageFile(file, maxDim, callback) {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let w = img.width;
        let h = img.height;
        if (w > maxDim || h > maxDim) {
          const ratio = Math.min(maxDim / w, maxDim / h);
          w = Math.round(w * ratio);
          h = Math.round(h * ratio);
        }
        const off = document.createElement("canvas");
        off.width = w;
        off.height = h;
        const offCtx = off.getContext("2d");
        offCtx.drawImage(img, 0, 0, w, h);
        const isPng = file.type === "image/png";
        const dataUrl = isPng ? off.toDataURL("image/png") : off.toDataURL("image/jpeg", 0.85);
        callback({ dataUrl, width: w, height: h });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  }

  function addCommittedItem(item) {
    items.push(item);
    undoStack.push({ type: "add", item });
    redoStack.length = 0;
    updateHistoryButtons();
    sendWs({ type: "item:add", item });
    scheduleLocalSave();
    requestRender();
  }

  function addImageCardFromFile(file, worldCenter, displayScaleMax = 340) {
    if (!file || !file.type.startsWith("image/")) return;
    encodeImageFile(file, 900, ({ dataUrl, width, height }) => {
      const scale = Math.min(1, displayScaleMax / Math.max(width, height));
      const cardW = Math.max(90, Math.round(width * scale));
      const cardH = Math.max(90, Math.round(height * scale));
      const card = {
        id: uuid(),
        type: "imageCard",
        x: Math.round(worldCenter.x - cardW / 2),
        y: Math.round(worldCenter.y - cardH / 2),
        w: cardW,
        h: cardH,
        dataUrl,
        authorId: selfUser?.id,
      };
      addCommittedItem(card);
      selectedItemId = card.id;
      selectTool("select");
      showToast("Image card added — drag or resize with Move (V)");
    });
  }

  // Background Image Upload (resized client-side so WS payload stays fast)
  bgUploadBtn.addEventListener("click", () => bgUploadInput.click());
  bgClearBtn.addEventListener("click", () => {
    setBackground(null);
    scheduleLocalSave();
    sendWs({ type: "background:clear" });
  });

  bgUploadInput.addEventListener("change", () => {
    const file = bgUploadInput.files?.[0];
    bgUploadInput.value = "";
    if (!file) return;

    encodeImageFile(file, 1400, ({ dataUrl, width, height }) => {
      const center = screenToWorld(window.innerWidth / 2, window.innerHeight / 2);
      const bg = {
        dataUrl,
        width,
        height,
        x: Math.round(center.x - width / 2),
        y: Math.round(center.y - height / 2),
      };
      setBackground(bg);
      scheduleLocalSave();
      sendWs({ type: "background:set", background: bg });
      showToast("Background image shared");
    });
  });

  // --- Brand Mood Board Controls ---
  moodBoardToggleBtn.addEventListener("click", () => {
    moodBoardPanel.classList.toggle("hidden");
  });

  moodPanelCloseBtn.addEventListener("click", () => {
    moodBoardPanel.classList.add("hidden");
  });

  insertMoodTemplateBtn.addEventListener("click", () => {
    const center = screenToWorld(window.innerWidth / 2, window.innerHeight / 2);
    const brandName = brandTitleInput.value.trim();
    const prefix = brandName ? `${brandName} — ` : "";
    const frameW = 380;
    const frameH = 260;
    const gap = 24;
    const startX = Math.round(center.x - frameW - gap / 2);
    const startY = Math.round(center.y - frameH - gap / 2);

    const sections = [
      { title: `${prefix}Brand Vibe & Direction`, color: "#2563eb", dx: 0, dy: 0 },
      { title: `${prefix}Logos & Marks`, color: "#7c3aed", dx: frameW + gap, dy: 0 },
      { title: `${prefix}Color Palette`, color: "#059669", dx: 0, dy: frameH + gap },
      { title: `${prefix}Visual References`, color: "#d97706", dx: frameW + gap, dy: frameH + gap },
    ];

    for (const s of sections) {
      addCommittedItem({
        id: uuid(),
        type: "frame",
        x: startX + s.dx,
        y: startY + s.dy,
        w: frameW,
        h: frameH,
        title: s.title,
        color: s.color,
        authorId: selfUser?.id,
      });
    }
    selectTool("select");
    showToast("Brand Mood Board grid added!");
  });

  addFrameBtn.addEventListener("click", () => {
    const title = frameTitleInput.value.trim() || "Brand Section";
    frameTitleInput.value = "";
    const center = screenToWorld(window.innerWidth / 2, window.innerHeight / 2);
    const frame = {
      id: uuid(),
      type: "frame",
      x: Math.round(center.x - 190),
      y: Math.round(center.y - 130),
      w: 380,
      h: 260,
      title,
      color: currentColor,
      authorId: selfUser?.id,
    };
    addCommittedItem(frame);
    selectedItemId = frame.id;
    selectTool("select");
  });

  addSwatchBtn.addEventListener("click", () => {
    const color = swatchColorInput.value || "#2563eb";
    const label = swatchLabelInput.value.trim() || "Brand Color";
    swatchLabelInput.value = "";
    const center = screenToWorld(window.innerWidth / 2, window.innerHeight / 2);
    const jitter = (Math.random() - 0.5) * 40;
    const card = {
      id: uuid(),
      type: "paletteCard",
      x: Math.round(center.x - 64 + jitter),
      y: Math.round(center.y - 74 + jitter),
      w: 128,
      h: 148,
      color,
      label,
      authorId: selfUser?.id,
    };
    addCommittedItem(card);
    selectedItemId = card.id;
    selectTool("select");
  });

  addMoodImageBtn.addEventListener("click", () => moodImageInput.click());

  moodImageInput.addEventListener("change", () => {
    const files = Array.from(moodImageInput.files || []);
    moodImageInput.value = "";
    if (files.length === 0) return;

    const baseCenter = screenToWorld(window.innerWidth / 2, window.innerHeight / 2);
    files.forEach((file, idx) => {
      addImageCardFromFile(file, {
        x: baseCenter.x + idx * 32,
        y: baseCenter.y + idx * 32,
      });
    });
  });

  // Drag & Drop images directly onto the canvas
  canvas.addEventListener("dragover", (e) => {
    e.preventDefault();
  });

  canvas.addEventListener("drop", (e) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer?.files || []).filter((f) =>
      f.type.startsWith("image/")
    );
    if (files.length === 0) return;
    const dropWorld = screenToWorld(e.clientX, e.clientY);
    files.forEach((file, idx) => {
      addImageCardFromFile(file, {
        x: dropWorld.x + idx * 28,
        y: dropWorld.y + idx * 28,
      });
    });
  });

  // Paste image from clipboard (Ctrl+V)
  window.addEventListener("paste", (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    const clipItems = Array.from(e.clipboardData?.items || []);
    const imgEntry = clipItems.find((ci) => ci.type.startsWith("image/"));
    if (!imgEntry) return;
    const file = imgEntry.getAsFile();
    if (!file) return;
    const center = screenToWorld(window.innerWidth / 2, window.innerHeight / 2);
    addImageCardFromFile(file, center);
  });

  // Export PNG
  exportBtn.addEventListener("click", () => {
    const out = document.createElement("canvas");
    const dpr = 2;
    out.width = window.innerWidth * dpr;
    out.height = window.innerHeight * dpr;
    const octx = out.getContext("2d");
    octx.scale(dpr, dpr);
    octx.fillStyle = "#f8fafc";
    octx.fillRect(0, 0, window.innerWidth, window.innerHeight);
    octx.translate(camera.x, camera.y);
    octx.scale(camera.zoom, camera.zoom);

    if (background && backgroundImg) {
      octx.drawImage(backgroundImg, background.x, background.y, background.width, background.height);
    }
    renderLayeredItems(octx);

    const link = document.createElement("a");
    link.download = `liveboard-${roomId}.png`;
    link.href = out.toDataURL("image/png");
    link.click();
  });

  // --- Keyboard Shortcuts ---
  window.addEventListener("keydown", (e) => {
    const tag = document.activeElement?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;

    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
      e.preventDefault();
      redo();
      return;
    }

    if ((e.key === "Delete" || e.key === "Backspace") && selectedItemId) {
      const item = items.find((i) => i.id === selectedItemId);
      if (item) {
        items = items.filter((i) => i.id !== selectedItemId);
        selectedItemId = null;
        undoStack.push({ type: "delete", item });
        redoStack.length = 0;
        updateHistoryButtons();
        sendWs({ type: "item:delete", ids: [item.id] });
        scheduleLocalSave();
        requestRender();
      }
      return;
    }

    if (e.code === "Space") {
      spacePressed = true;
      updateCanvasCursor();
      return;
    }

    const map = {
      v: "select",
      p: "pen",
      h: "highlighter",
      a: "arrow",
      r: "rect",
      t: "text",
      e: "eraser",
    };
    const tool = map[e.key.toLowerCase()];
    if (tool) selectTool(tool);
  });

  window.addEventListener("keyup", (e) => {
    if (e.code === "Space") {
      spacePressed = false;
      updateCanvasCursor();
    }
  });

  window.addEventListener("resize", resizeCanvas);
  resizeCanvas();
  localCachePromise = initLocalCache();
  connect();
})();
