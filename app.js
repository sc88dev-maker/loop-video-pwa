"use strict";

/* ---------- 純邏輯（可在 Node 測試） ---------- */
function wrapIndex(index, length) {
  if (!length) return -1;
  return ((index % length) + length) % length;
}

function nextIndexForMode(mode, currentIndex, length) {
  if (!length) return -1;
  if (mode === "single") return currentIndex;
  if (mode === "playlist") return wrapIndex(currentIndex + 1, length);
  return currentIndex; // manual：播完停住，等使用者滑動
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "未知大小";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i];
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

function shouldCollapsePanel(deltaY, elapsedMs) {
  if (deltaY >= 70) return true;
  const velocity = elapsedMs > 0 ? deltaY / elapsedMs : 0; // px/ms
  return deltaY >= 28 && velocity >= 0.45;
}

function parseYouTubeId(input) {
  const text = String(input || "").trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let url;
  try { url = new URL(text); } catch (_) { return null; }
  const host = url.hostname.replace(/^www\.|^m\./, "");
  if (host === "youtu.be") {
    const id = url.pathname.split("/").filter(Boolean)[0] || "";
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
  }
  if (host === "youtube.com" || host === "music.youtube.com" || host === "youtube-nocookie.com") {
    const v = url.searchParams.get("v");
    if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
    const parts = url.pathname.split("/").filter(Boolean);
    if (["shorts", "live", "embed", "v"].includes(parts[0]) && /^[A-Za-z0-9_-]{11}$/.test(parts[1] || "")) return parts[1];
  }
  return null;
}

function parseXVideosId(input) {
  let url;
  try { url = new URL(String(input || "").trim()); } catch (_) { return null; }
  const host = url.hostname.replace(/^www\./, "");
  if (host !== "xvideos.com" && !host.endsWith(".xvideos.com")) return null;
  const m = url.pathname.match(/^\/(?:video\.|embedframe\/)([A-Za-z0-9]+)/);
  return m ? m[1] : null;
}

function parseLinkItem(input) {
  const ytId = parseYouTubeId(input);
  if (ytId) return { kind: "youtube", videoId: ytId, link: `https://www.youtube.com/watch?v=${ytId}` };
  const xvId = parseXVideosId(input);
  if (xvId) return { kind: "xvideos", videoId: xvId, link: `https://www.xvideos.com/video.${xvId}/` };
  return null;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { wrapIndex, nextIndexForMode, formatTime, formatBytes, shouldCollapsePanel, parseYouTubeId, parseXVideosId, parseLinkItem };
}

/* ---------- 瀏覽器端 ---------- */
if (typeof document !== "undefined") {
  const $ = (id) => document.getElementById(id);
  const player = $("player");
  const stage = $("stage");
  const emptyState = $("emptyState");
  const fileInput = $("fileInput");
  const playBtn = $("playBtn");
  const seekBar = $("seekBar");
  const soundBtn = $("soundBtn");
  const toast = $("toast");
  const swipeHint = $("swipeHint");

  const state = {
    items: [], // {id, name, size, type, blob, url, duration, unplayable}
    currentIndex: -1,
    mode: localStorage.getItem("loop-video-mode") || "playlist",
    persist: localStorage.getItem("loop-video-persist") === "1",
    fitCover: localStorage.getItem("loop-video-fit") === "cover",
    consecutiveErrors: 0,
    toastTimer: null,
    wakeLock: null,
    panelCollapsed: false,
    muted: false,
    playing: false,
    ytPlayer: null,
    ytReady: null,
    progressTimer: null,
  };
  if (!["single", "playlist", "manual"].includes(state.mode)) state.mode = "playlist";

  /* ----- IndexedDB：可選的本機保存 ----- */
  const DB_NAME = "loop-video-pwa";
  const STORE = "videos";
  const LINK_STORE = "links";

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 2);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) {
          req.result.createObjectStore(STORE, { keyPath: "id" });
        }
        if (!req.result.objectStoreNames.contains(LINK_STORE)) {
          req.result.createObjectStore(LINK_STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  /* 增量保存（v11）：只寫新加入的影片、只刪已移除的，
     排序只更新 localStorage 的順序清單，不重寫任何影片檔。
     舊版保存的資料（同 DB、同 store）直接相容。 */
  const ORDER_KEY = "loop-video-local-order";

  function saveLocalOrder(items) {
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(items.map((i) => i.id)));
    } catch (_) { /* 順序保存失敗不影響播放，下次以舊 order 欄位還原 */ }
  }

  function savedLocalOrder() {
    try {
      const ids = JSON.parse(localStorage.getItem(ORDER_KEY) || "[]");
      return Array.isArray(ids) ? ids : [];
    } catch (_) {
      return [];
    }
  }

  async function idbSyncLocal(items) {
    saveLocalOrder(items);
    const db = await openDb();
    const existingIds = await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).getAllKeys();
      req.onsuccess = () => resolve(new Set(req.result || []));
      req.onerror = () => reject(req.error);
    });
    const wantedIds = new Set(items.map((i) => i.id));
    const toAdd = items.filter((i) => !existingIds.has(i.id));
    const toDelete = [...existingIds].filter((id) => !wantedIds.has(id));
    if (toAdd.length || toDelete.length) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        toDelete.forEach((id) => store.delete(id));
        toAdd.forEach((item) => {
          store.put({
            id: item.id,
            name: item.name,
            size: item.size,
            type: item.type,
            order: items.indexOf(item),
            blob: item.blob,
          });
        });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("儲存被中斷"));
      });
    }
    db.close();
    return { added: toAdd.length, deleted: toDelete.length };
  }

  async function idbLoadAll() {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    const orderIds = savedLocalOrder();
    if (orderIds.length) {
      const rank = new Map(orderIds.map((id, idx) => [id, idx]));
      rows.sort((a, b) => (rank.has(a.id) ? rank.get(a.id) : orderIds.length + (a.order || 0))
        - (rank.has(b.id) ? rank.get(b.id) : orderIds.length + (b.order || 0)));
      return rows;
    }
    return rows.sort((a, b) => a.order - b.order);
  }

  async function idbClear() {
    try { localStorage.removeItem(ORDER_KEY); } catch (_) { /* 忽略 */ }
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).clear();
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  async function persistIfEnabled() {
    if (!state.persist) return;
    try {
      await idbSyncLocal(state.items.filter((i) => i.kind === "local"));
      await updatePersistNote();
    } catch (err) {
      showToast(`保存到本機失敗：${err && err.message ? err.message : "容量可能不足"}。影片仍可本次播放。`);
    }
  }

  async function updatePersistNote() {
    const note = $("persistNote");
    let extra = "";
    if (navigator.storage && navigator.storage.estimate) {
      try {
        const est = await navigator.storage.estimate();
        if (est && Number.isFinite(est.usage)) extra = `目前本程式占用約 ${formatBytes(est.usage)}。`;
      } catch (_) { /* 忽略估計失敗 */ }
    }
    note.textContent = `下次開啟免重選；會在 iPhone 內複製一份並占用容量。${extra}`;
  }

  /* ----- UI 輔助 ----- */
  function showToast(message, ms = 4200) {
    toast.textContent = message;
    toast.classList.remove("hidden");
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.add("hidden"), ms);
  }

  function currentItem() {
    return state.items[state.currentIndex] || null;
  }

  function totalSize() {
    return state.items.reduce((sum, item) => sum + (item.size || 0), 0);
  }

  function render() {
    const item = currentItem();
    emptyState.classList.toggle("hidden", state.items.length > 0);
    $("nowTitle").textContent = item ? item.name : "尚未選擇影片";
    const linkCount = state.items.filter((i) => i.kind !== "local").length;
    $("nowMeta").textContent = state.items.length
      ? `第 ${state.currentIndex + 1} / ${state.items.length} 支・${linkCount ? `${linkCount} 支連結・` : ""}本機 ${formatBytes(totalSize())}・${modeLabel(state.mode)}`
      : "0 支影片";
    playBtn.textContent = isPlaying() ? "⏸" : "▶";
    $("muteBtn").textContent = state.muted ? "🔇" : "🔊";
    $("muteBtn").setAttribute("aria-label", state.muted ? "開啟聲音" : "靜音");
    $("muteBtn").title = state.muted ? "開啟聲音" : "靜音";
    $("muteBtn").classList.toggle("active", state.muted);
    $("fitBtn").textContent = state.fitCover ? "完整顯示" : "填滿畫面";
    player.classList.toggle("fit-cover", state.fitCover);
    document.querySelectorAll(".mode-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.mode === state.mode);
    });
    swipeHint.classList.toggle("hidden", !(state.mode === "manual" && state.items.length > 1));
    renderPlaylist();
    updatePanelHeight();
  }

  function modeLabel(mode) {
    return { single: "單支循環", playlist: "清單循環", manual: "手動滑動" }[mode] || mode;
  }

  /* ----- 可收合控制介面 ----- */
  const controlPanel = $("controlPanel");
  const panelTab = $("panelTab");

  function updatePanelHeight() {
    requestAnimationFrame(() => {
      const h = controlPanel.offsetHeight;
      if (h > 0) document.documentElement.style.setProperty("--panel-h", `${h}px`);
    });
  }

  function setPanelCollapsed(collapsed) {
    state.panelCollapsed = collapsed;
    document.body.classList.toggle("panel-collapsed", collapsed);
    controlPanel.style.transform = "";
    updatePanelHeight();
  }

  panelTab.addEventListener("click", () => setPanelCollapsed(false));

  let panelDrag = null;
  let suppressPanelClick = false;

  controlPanel.addEventListener("touchstart", (event) => {
    if (event.target === seekBar) return;
    const t = event.changedTouches[0];
    panelDrag = {
      startX: t.clientX,
      startY: t.clientY,
      at: Date.now(),
      active: false,
      aborted: false,
    };
  }, { passive: true });

  controlPanel.addEventListener("touchmove", (event) => {
    if (!panelDrag || panelDrag.aborted) return;
    const t = event.changedTouches[0];
    const dx = t.clientX - panelDrag.startX;
    const dy = t.clientY - panelDrag.startY;
    if (!panelDrag.active) {
      if (Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy)) {
        panelDrag.aborted = true; // 橫向操作（工具列捲動等）不收合
        return;
      }
      if (dy > 12 && dy > Math.abs(dx)) {
        panelDrag.active = true;
        controlPanel.classList.add("dragging");
      } else {
        return;
      }
    }
    event.preventDefault();
    controlPanel.style.transform = `translateY(${Math.max(0, dy)}px)`;
  }, { passive: false });

  function endPanelDrag(event) {
    if (!panelDrag) return;
    const wasActive = panelDrag.active;
    const t = event.changedTouches && event.changedTouches[0];
    const dy = t ? t.clientY - panelDrag.startY : 0;
    const elapsed = Date.now() - panelDrag.at;
    panelDrag = null;
    controlPanel.classList.remove("dragging");
    if (!wasActive) return;
    suppressPanelClick = true;
    setTimeout(() => { suppressPanelClick = false; }, 350);
    if (shouldCollapsePanel(dy, elapsed)) {
      setPanelCollapsed(true);
    } else {
      controlPanel.style.transform = "";
    }
  }
  controlPanel.addEventListener("touchend", endPanelDrag, { passive: true });
  controlPanel.addEventListener("touchcancel", endPanelDrag, { passive: true });
  controlPanel.addEventListener("click", (event) => {
    if (suppressPanelClick) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);

  // iOS PWA 旋轉後 fixed 底部定位可能沿用舊方向的高度，
  // 以 visualViewport 實際可見範圍校正 app 高度與底部偏移，
  // 並重新套用收合狀態，確保半圓 tab 在直／橫式都出現。
  function syncViewport() {
    const vv = window.visualViewport;
    const visibleHeight = vv ? vv.height : window.innerHeight;
    const offsetTop = vv ? vv.offsetTop : 0;
    const bottomOffset = Math.max(0, window.innerHeight - visibleHeight - offsetTop);
    document.documentElement.style.setProperty("--app-h", `${visibleHeight}px`);
    document.documentElement.style.setProperty("--bottom-offset", `${bottomOffset}px`);
    document.body.classList.toggle("panel-collapsed", state.panelCollapsed);
    if (!controlPanel.classList.contains("dragging")) {
      controlPanel.style.transform = "";
    }
    updatePanelHeight();
  }

  window.addEventListener("resize", syncViewport);
  window.addEventListener("orientationchange", () => {
    [60, 180, 420, 800].forEach((ms) => setTimeout(syncViewport, ms));
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", syncViewport);
    window.visualViewport.addEventListener("scroll", syncViewport);
  }

  /* 播放清單手勢：左滑刪除確認遮罩；長按進入排序模式（上移／下移／取消／確認） */
  let suppressPlaylistClick = false;
  let reorderDraft = null; // { selectedId, orderIds: [...] }
  let deleteConfirmId = null;

  function displayItems() {
    if (!reorderDraft) return state.items;
    const byId = new Map(state.items.map((i) => [i.id, i]));
    return reorderDraft.orderIds.map((id) => byId.get(id)).filter(Boolean);
  }

  function renderPlaylistActions() {
    const bar = document.querySelector(".playlist-actions");
    if (!bar) return;
    if (!reorderDraft) {
      bar.innerHTML = "";
      bar.append(...bar._normalButtons);
      return;
    }
    bar.innerHTML = "";
    const mk = (label, fn, cls) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      if (cls) b.className = cls;
      b.addEventListener("click", fn);
      return b;
    };
    const move = (delta) => {
      const ids = reorderDraft.orderIds;
      const at = ids.indexOf(reorderDraft.selectedId);
      const to = at + delta;
      if (at < 0 || to < 0 || to >= ids.length) return;
      [ids[at], ids[to]] = [ids[to], ids[at]];
      renderPlaylist();
    };
    bar.append(
      mk("取消", () => { reorderDraft = null; render(); showToast("已取消排序變更。", 2000); }),
      mk("上移", () => move(-1)),
      mk("下移", () => move(1)),
      mk("確認", () => {
        const current = currentItem();
        const orderIds = reorderDraft.orderIds;
        state.items.sort((a, b) => orderIds.indexOf(a.id) - orderIds.indexOf(b.id));
        state.currentIndex = current ? state.items.indexOf(current) : state.currentIndex;
        reorderDraft = null;
        saveLinks();
        saveLocalOrder(state.items);
        render();
        showToast("已儲存播放順序。", 2200);
      }, "primary"),
    );
  }

  function attachRowGestures(li, item) {
    let startX = 0, startY = 0, pressTimer = null, longPressed = false;
    li.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button")) return;
      startX = event.clientX; startY = event.clientY; longPressed = false;
      pressTimer = setTimeout(() => {
        longPressed = true;
        suppressPlaylistClick = true;
        if (!reorderDraft) {
          reorderDraft = { selectedId: item.id, orderIds: state.items.map((i) => i.id) };
        } else {
          reorderDraft.selectedId = item.id;
        }
        if (navigator.vibrate) navigator.vibrate(15);
        render();
        setTimeout(() => { suppressPlaylistClick = false; }, 400);
      }, 450);
    });
    li.addEventListener("pointermove", (event) => {
      if (pressTimer && (Math.abs(event.clientX - startX) > 14 || Math.abs(event.clientY - startY) > 14)) {
        clearTimeout(pressTimer); pressTimer = null;
      }
    });
    li.addEventListener("pointerup", (event) => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
      if (longPressed || reorderDraft) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (dx < -55 && Math.abs(dx) > Math.abs(dy) * 1.4) {
        suppressPlaylistClick = true;
        deleteConfirmId = item.id;
        renderPlaylist();
        setTimeout(() => { suppressPlaylistClick = false; }, 400);
      }
    });
    li.addEventListener("pointercancel", () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    });
  }

  function renderPlaylist() {
    const list = $("playlistItems");
    $("playlistSummary").textContent = state.items.length
      ? `${state.items.length} 支影片・本機 ${formatBytes(totalSize())}`
      : "0 支影片";
    list.innerHTML = "";
    if (!state.items.length) {
      const li = document.createElement("li");
      li.className = "empty-playlist";
      li.textContent = "尚未加入影片。";
      list.appendChild(li);
      return;
    }
    displayItems().forEach((item, index) => {
      const li = document.createElement("li");
      const realIndex = state.items.indexOf(item);
      li.className = "playlist-item"
        + (realIndex === state.currentIndex ? " current" : "")
        + (reorderDraft && reorderDraft.selectedId === item.id ? " reorder-selected" : "");
      li.dataset.itemId = item.id;
      attachRowGestures(li, item);

      const indexEl = document.createElement("div");
      indexEl.className = "index";
      indexEl.textContent = realIndex === state.currentIndex && isPlaying() ? "▶" : String(index + 1);

      const main = document.createElement("div");
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = item.name;
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = [
        item.kind === "youtube" ? "YouTube 連結" : item.kind === "xvideos" ? "XVideos 連結（點播放器內按鈕播放）" : formatBytes(item.size),
        item.duration ? formatTime(item.duration) : null,
        item.unplayable ? "無法播放（可能禁止嵌入或非公開）" : null,
      ].filter(Boolean).join("・");
      main.append(name, meta);
      main.addEventListener("click", () => {
        if (suppressPlaylistClick) return;
        if (reorderDraft) return;
        playAt(realIndex, { autoplay: true });
        $("playlistSheet").classList.add("hidden");
      });

      if (item.kind !== "local") {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "edit-btn";
        edit.textContent = "改名";
        edit.setAttribute("aria-label", `編輯顯示名稱：${item.name}`);
        edit.addEventListener("click", (event) => {
          event.stopPropagation();
          const next = window.prompt("編輯顯示名稱", item.name);
          if (next === null) return;
          const trimmed = next.trim();
          if (!trimmed) { showToast("名稱不能是空白。", 2600); return; }
          item.name = trimmed;
          item.customName = true;
          saveLinks();
          render();
          showToast("已更新顯示名稱。", 2200);
        });
        li.dataset.hasEdit = "1";
        li._editBtn = edit;
      }


      li.append(indexEl, main);
      if (li._editBtn) li.appendChild(li._editBtn);
      if (deleteConfirmId === item.id) {
        const overlay = document.createElement("div");
        overlay.className = "delete-overlay";
        const label = document.createElement("span");
        label.textContent = "刪除這支？";
        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "danger solid";
        confirmBtn.textContent = "確認刪除";
        confirmBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          deleteConfirmId = null;
          removeAt(state.items.indexOf(item));
        });
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.textContent = "取消";
        cancelBtn.addEventListener("click", (event) => {
          event.stopPropagation();
          deleteConfirmId = null;
          renderPlaylist();
        });
        overlay.append(label, confirmBtn, cancelBtn);
        li.appendChild(overlay);
      }
      list.appendChild(li);
    });
    renderPlaylistActions();
  }

  /* ----- 播放核心（本機／YouTube／XVideos） ----- */
  function isPlaying() {
    const item = currentItem();
    if (!item) return false;
    if (item.kind === "local") return !player.paused;
    return state.playing;
  }

  function applyMute() {
    player.muted = state.muted;
    if (state.ytPlayer && state.ytPlayer.mute) {
      if (state.muted) state.ytPlayer.mute(); else state.ytPlayer.unMute();
    }
  }

  function pauseAllExcept(kind) {
    if (kind !== "local" && !player.paused) player.pause();
    if (kind !== "youtube" && state.ytPlayer && state.ytPlayer.pauseVideo) {
      try { state.ytPlayer.pauseVideo(); } catch (_) {}
    }
    if (kind !== "local") state.playing = state.playing && currentItem() && currentItem().kind === kind;
  }

  function handleEnded() {
    if (!state.items.length) return;
    state.playing = false;
    const next = nextIndexForMode(state.mode, state.currentIndex, state.items.length);
    if (state.mode === "manual") {
      render();
      showToast("已播完，左右滑動或按下一支切換。", 2600);
      return;
    }
    if (next === state.currentIndex) {
      seekCurrentTo(0);
      playCurrent();
    } else {
      playAt(next, { autoplay: true });
    }
  }

  function handleEmbedError(message) {
    const item = currentItem();
    if (!item) return;
    item.unplayable = true;
    state.playing = false;
    state.consecutiveErrors += 1;
    render();
    if (state.consecutiveErrors >= state.items.length) {
      showToast(message, 6000);
      return;
    }
    showToast(`${message}已跳到下一支。`, 4200);
    if (state.mode !== "manual" && state.items.length > 1) {
      setTimeout(() => step(1), 600);
    }
  }

  /* YouTube 官方嵌入播放器 */
  function ensureYouTube() {
    if (state.ytReady) return state.ytReady;
    state.ytReady = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("YouTube 播放器載入逾時")), 15000);
      window.onYouTubeIframeAPIReady = () => {
        state.ytPlayer = new window.YT.Player("ytPlayer", {
          width: "100%",
          height: "100%",
          playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
          events: {
            onReady: () => { clearTimeout(timeout); applyMute(); resolve(state.ytPlayer); },
            onStateChange: (event) => {
              const item = currentItem();
              if (!item || item.kind !== "youtube") return;
              if (event.data === window.YT.PlayerState.PLAYING) {
                state.playing = true;
                state.consecutiveErrors = 0;
                const data = state.ytPlayer.getVideoData && state.ytPlayer.getVideoData();
                if (data && data.title && !item.customName) { item.name = data.title; saveLinks(); }
                item.duration = state.ytPlayer.getDuration() || item.duration;
                requestWakeLock();
              } else if (event.data === window.YT.PlayerState.PAUSED) {
                state.playing = false;
              } else if (event.data === window.YT.PlayerState.ENDED) {
                handleEnded();
                return;
              }
              render();
            },
            onError: () => {
              const item = currentItem();
              if (item && item.kind === "youtube") {
                handleEmbedError("這支 YouTube 影片無法嵌入播放（上傳者禁止嵌入、私人或地區限制）。");
              }
            },
          },
        });
      };
      const script = document.createElement("script");
      script.src = "https://www.youtube.com/iframe_api";
      script.onerror = () => { clearTimeout(timeout); reject(new Error("YouTube 播放器載入失敗")); };
      document.head.appendChild(script);
    });
    return state.ytReady;
  }

  async function playCurrent() {
    const item = currentItem();
    if (!item) return;
    applyMute();
    if (item.kind === "local") {
      try {
        await player.play();
        soundBtn.classList.add("hidden");
      } catch (_) {
        if (!state.muted) {
          state.muted = true;
          applyMute();
          try {
            await player.play();
            soundBtn.classList.remove("hidden");
          } catch (__) {
            showToast("請點播放鍵開始播放。");
          }
        } else {
          showToast("請點播放鍵開始播放。");
        }
      }
    } else if (item.kind === "youtube") {
      try {
        const yt = await ensureYouTube();
        if (currentItem() !== item) return;
        applyMute();
        yt.playVideo();
      } catch (_) {
        handleEmbedError("YouTube 播放器載入失敗。");
      }
    } else if (item.kind === "xvideos") {
      showToast("請點播放器畫面內的播放鍵開始播放。", 3000);
    }
    render();
  }

  function pauseCurrent() {
    const item = currentItem();
    if (!item) return;
    if (item.kind === "local") player.pause();
    else if (item.kind === "youtube" && state.ytPlayer) state.ytPlayer.pauseVideo();
    else if (item.kind === "xvideos") showToast("請用播放器畫面內的按鈕暫停，或按下一支切換。", 3000);
    state.playing = false;
    render();
  }

  function seekCurrentTo(seconds) {
    const item = currentItem();
    if (!item) return;
    if (item.kind === "local") {
      if (Number.isFinite(player.duration)) player.currentTime = Math.max(0, Math.min(player.duration, seconds));
    } else if (item.kind === "youtube" && state.ytPlayer) {
      state.ytPlayer.seekTo(seconds, true);
    }
  }

  function currentPosition() {
    const item = currentItem();
    if (!item) return { time: 0, duration: 0 };
    if (item.kind === "local") return { time: player.currentTime || 0, duration: player.duration || 0 };
    if (item.kind === "youtube" && state.ytPlayer && state.ytPlayer.getCurrentTime) {
      return { time: state.ytPlayer.getCurrentTime() || 0, duration: state.ytPlayer.getDuration() || 0 };
    }
    return { time: 0, duration: item.duration || 0 };
  }

  function startProgressTimer() {
    clearInterval(state.progressTimer);
    state.progressTimer = setInterval(() => {
      const item = currentItem();
      if (!item || item.kind === "local") return;
      const { time, duration } = currentPosition();
      if (duration > 0) {
        seekBar.value = String(Math.round((time / duration) * 1000));
        $("durationTime").textContent = formatTime(duration);
      }
      $("currentTime").textContent = formatTime(time);
    }, 500);
  }

  function loadAt(index) {
    const item = state.items[index];
    if (!item) return false;
    state.currentIndex = index;
    state.playing = false;
    pauseAllExcept(item.kind);
    player.classList.toggle("hidden", item.kind !== "local");
    $("ytWrap").classList.toggle("hidden", item.kind !== "youtube");
    $("embedWrap").classList.toggle("hidden", item.kind !== "xvideos");
    if (item.kind !== "xvideos") $("embedFrame").removeAttribute("src");
    if (item.kind === "local") {
      if (player.src !== item.url) {
        player.src = item.url;
        player.load();
      }
    } else if (item.kind === "youtube") {
      ensureYouTube().then((yt) => {
        if (currentItem() === item) {
          yt.cueVideoById(item.videoId);
          applyMute();
        }
      }).catch(() => handleEmbedError("YouTube 播放器載入失敗。"));
    } else if (item.kind === "xvideos") {
      $("embedFrame").src = `https://www.xvideos.com/embedframe/${item.videoId}`;
    }
    seekBar.value = "0";
    $("currentTime").textContent = "0:00";
    $("durationTime").textContent = item.duration ? formatTime(item.duration) : "0:00";
    startProgressTimer();
    render();
    return true;
  }

  function playAt(index, { autoplay = true } = {}) {
    const target = wrapIndex(index, state.items.length);
    if (target < 0) return;
    const same = target === state.currentIndex && currentItem();
    loadAt(target);
    if (same) seekCurrentTo(0);
    if (autoplay) {
      const item = currentItem();
      if (item && item.kind === "youtube") {
        ensureYouTube().then((yt) => {
          if (currentItem() === item) { yt.loadVideoById(item.videoId); applyMute(); }
        }).catch(() => handleEmbedError("YouTube 播放器載入失敗。"));
      } else {
        playCurrent();
      }
    }
  }

  function step(delta) {
    if (!state.items.length) return;
    playAt(state.currentIndex + delta, { autoplay: true });
  }

  player.addEventListener("ended", () => {
    const item = currentItem();
    if (item && item.kind === "local") handleEnded();
  });

  player.addEventListener("loadedmetadata", () => {
    const item = currentItem();
    if (item && Number.isFinite(player.duration)) {
      item.duration = player.duration;
      item.unplayable = false;
    }
    state.consecutiveErrors = 0;
    $("durationTime").textContent = formatTime(player.duration);
    renderPlaylist();
  });

  player.addEventListener("timeupdate", () => {
    if (Number.isFinite(player.duration) && player.duration > 0) {
      seekBar.value = String(Math.round((player.currentTime / player.duration) * 1000));
    }
    $("currentTime").textContent = formatTime(player.currentTime);
  });

  player.addEventListener("play", () => { render(); requestWakeLock(); });
  player.addEventListener("pause", render);

  player.addEventListener("error", () => {
    const item = currentItem();
    if (!item) return;
    item.unplayable = true;
    state.consecutiveErrors += 1;
    renderPlaylist();
    if (state.consecutiveErrors >= state.items.length) {
      showToast("清單中的影片都無法播放。請確認格式為 MP4 或 MOV。", 6000);
      return;
    }
    showToast(`「${item.name}」無法播放，已跳到下一支。`, 3600);
    if (state.mode !== "manual" && state.items.length > 1) {
      setTimeout(() => step(1), 500);
    }
  });

  /* ----- 螢幕常亮（支援時） ----- */
  async function requestWakeLock() {
    if (!("wakeLock" in navigator) || !isPlaying()) return;
    try {
      if (!state.wakeLock) {
        state.wakeLock = await navigator.wakeLock.request("screen");
        state.wakeLock.addEventListener("release", () => { state.wakeLock = null; });
      }
    } catch (_) { /* 不支援或被拒時，靠影片播放本身維持 */ }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isPlaying()) requestWakeLock();
  });

  /* ----- 匯入 ----- */
  function makeItem(file) {
    return {
      kind: "local",
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      name: file.name || "未命名影片",
      size: file.size || 0,
      type: file.type || "",
      blob: file,
      url: URL.createObjectURL(file),
      duration: null,
      unplayable: false,
    };
  }

  async function addFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) =>
      (f.type && f.type.startsWith("video/")) || /\.(mp4|mov|m4v|webm)$/i.test(f.name || "")
    );
    if (!files.length) {
      showToast("沒有選到可加入的影片檔。");
      return;
    }
    const firstNewIndex = state.items.length;
    files.forEach((file) => state.items.push(makeItem(file)));
    await persistIfEnabled();
    if (state.currentIndex < 0) {
      playAt(firstNewIndex, { autoplay: true });
      if (duplicates.length) {
        showToast(`${duplicates.length} 支與清單中${duplicates.join("、")}重複，已拒絕加入。`, 6000);
      }
    } else {
      render();
      showToast(`已加入 ${files.length} 支影片。`, 2600);
    }
  }

  /* 連結清單雙備份保存：IndexedDB 為主、localStorage 為鏡像。
     關閉重開、Service Worker 更新版本都不會清掉這兩處；
     任一處遺失時用另一處還原並回寫。 */
  function linkRows() {
    return state.items
      .filter((i) => i.kind !== "local")
      .map((i, order) => ({ id: i.id, kind: i.kind, videoId: i.videoId || null, link: i.link, name: i.name, customName: !!i.customName, order }));
  }

  async function saveLinks() {
    const links = linkRows();
    try { localStorage.setItem("loop-video-links", JSON.stringify(links)); } catch (_) {}
    try {
      const db = await openDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(LINK_STORE, "readwrite");
        const store = tx.objectStore(LINK_STORE);
        store.clear();
        links.forEach((row) => store.put(row));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("儲存被中斷"));
      });
      db.close();
      if (navigator.storage && navigator.storage.persist) {
        try { await navigator.storage.persist(); } catch (_) {}
      }
    } catch (_) { /* localStorage 鏡像仍在 */ }
  }

  function rowsToLinkItems(rows) {
    return rows
      .filter((r) => r && ["youtube", "xvideos"].includes(r.kind))
      .sort((a, b) => (a.order || 0) - (b.order || 0))
      .map((r) => ({
        kind: r.kind,
        id: `link-${r.kind}-${r.videoId || r.link}`,
        name: r.name || (r.kind === "youtube" ? "YouTube 影片" : "XVideos 影片"), customName: !!r.customName,
        size: 0,
        type: "",
        blob: null,
        url: null,
        videoId: r.videoId || null,
        link: r.link,
        duration: null,
        unplayable: false,
      }));
  }

  async function loadSavedLinks() {
    let rows = [];
    try {
      const db = await openDb();
      rows = await new Promise((resolve, reject) => {
        const req = db.transaction(LINK_STORE, "readonly").objectStore(LINK_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      db.close();
    } catch (_) { rows = []; }
    if (!rows.length) {
      try { rows = JSON.parse(localStorage.getItem("loop-video-links") || "[]"); } catch (_) { rows = []; }
    }
    const items = rowsToLinkItems(rows);
    return items;
  }

  function addLinks(text) {
    const raw = String(text || "");
    const urls = raw.match(/https?:\/\/[^\s"'<>]+/gi);
    const tokens = (urls && urls.length ? urls : raw.split(/[\s,，]+/))
      .map((t) => t.replace(/[)）\]】。]+$/, ""))
      .filter(Boolean);
    let added = 0;
    let invalid = 0;
    const duplicates = [];
    let firstNewIndex = -1;
    tokens.forEach((token) => {
      const parsed = parseLinkItem(token);
      if (!parsed) { invalid += 1; return; }
      const existingIndex = state.items.findIndex((i) => i.kind === parsed.kind
        && (parsed.videoId ? i.videoId === parsed.videoId : i.link === parsed.link));
      if (existingIndex >= 0) {
        duplicates.push(`第 ${existingIndex + 1} 支「${state.items[existingIndex].name}」`);
        return;
      }
      if (firstNewIndex < 0) firstNewIndex = state.items.length;
      state.items.push({
        kind: parsed.kind,
        id: `link-${parsed.kind}-${parsed.videoId || parsed.link}`,
        name: parsed.kind === "youtube" ? "YouTube 影片" : "XVideos 影片",
        size: 0,
        type: "",
        blob: null,
        url: null,
        videoId: parsed.videoId || null,
        link: parsed.link,
        duration: null,
        unplayable: false,
      });
      added += 1;
    });
    if (!added) {
      if (duplicates.length) {
        showToast(`拒絕加入：與播放清單中${duplicates.join("、")}網址重複。`, 6000);
      } else {
        showToast("沒有認出 YouTube 或 XVideos 影片連結。", 5000);
      }
      return false;
    }
    saveLinks();
    if (state.currentIndex < 0) {
      playAt(firstNewIndex, { autoplay: true });
      if (duplicates.length) {
        showToast(`${duplicates.length} 支與清單中${duplicates.join("、")}重複，已拒絕加入。`, 6000);
      }
    } else {
      render();
      showToast(`已加入 ${added} 支連結影片${duplicates.length ? `；${duplicates.length} 支與清單中${duplicates.join("、")}重複，已拒絕加入` : ""}${invalid ? `，${invalid} 個連結無法辨識` : ""}。`, duplicates.length ? 6000 : 3600);
    }
    return true;
  }

  function exportLinks() {
    const payload = JSON.stringify({ app: "loop-video-pwa", version: 11, exportedAt: new Date().toISOString(), links: linkRows() }, null, 2);
    const blob = new Blob([payload], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "影片播放清單備份.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    showToast("已匯出播放清單備份，可存到「檔案」或 iCloud Drive。", 4200);
  }

  async function importLinksFile(file) {
    try {
      const data = JSON.parse(await file.text());
      const rows = Array.isArray(data) ? data : data.links;
      if (!Array.isArray(rows)) throw new Error("格式不符");
      let added = 0;
      rowsToLinkItems(rows).forEach((item) => {
        if (!state.items.some((i) => i.kind === item.kind && i.videoId === item.videoId)) {
          state.items.push(item);
          added += 1;
        }
      });
      await saveLinks();
      if (state.currentIndex < 0 && state.items.length) loadAt(0);
      render();
      showToast(added ? `已匯入 ${added} 支連結影片。` : "備份中的連結都已在清單中。", 3600);
    } catch (_) {
      showToast("匯入失敗：請選擇本程式匯出的播放清單備份檔。", 5000);
    }
  }

  function openPicker() { fileInput.click(); }
  $("importBtn").addEventListener("click", openPicker);
  $("emptyImportBtn").addEventListener("click", openPicker);
  const openLinkSheet = () => { $("linkSheet").classList.remove("hidden"); $("linkInput").focus(); };
  $("linkBtn").addEventListener("click", openLinkSheet);
  $("emptyLinkBtn").addEventListener("click", openLinkSheet);
  $("closeLinkBtn").addEventListener("click", () => $("linkSheet").classList.add("hidden"));
  $("addLinkBtn").addEventListener("click", () => {
    if (addLinks($("linkInput").value)) {
      $("linkInput").value = "";
      $("linkSheet").classList.add("hidden");
    }
  });
  fileInput.addEventListener("change", async () => {
    await addFiles(fileInput.files);
    fileInput.value = ""; // 允許再次選同一批檔案
  });

  /* ----- 控制 ----- */
  playBtn.addEventListener("click", () => {
    if (!state.items.length) { openPicker(); return; }
    if (isPlaying()) {
      pauseCurrent();
    } else {
      const item = currentItem();
      if (item && item.kind === "local" && player.ended) player.currentTime = 0;
      playCurrent();
    }
  });
  $("prevBtn").addEventListener("click", () => step(-1));
  $("nextBtn").addEventListener("click", () => step(1));

  document.querySelectorAll(".mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.mode = btn.dataset.mode;
      localStorage.setItem("loop-video-mode", state.mode);
      render();
      showToast(`已切換為「${modeLabel(state.mode)}」。`, 2200);
    });
  });

  $("muteBtn").addEventListener("click", () => {
    state.muted = !state.muted;
    applyMute();
    if (!state.muted) soundBtn.classList.add("hidden");
    render();
  });
  soundBtn.addEventListener("click", () => {
    state.muted = false;
    applyMute();
    soundBtn.classList.add("hidden");
    playCurrent();
  });

  $("fitBtn").addEventListener("click", () => {
    state.fitCover = !state.fitCover;
    localStorage.setItem("loop-video-fit", state.fitCover ? "cover" : "contain");
    render();
    if (state.fitCover) {
      // 填滿畫面時控制介面自動下滑收合，只留底部半圓 tab。
      setPanelCollapsed(true);
      showToast("已填滿畫面，點底部半圓按鈕可叫出控制介面。", 3000);
    }
  });

  $("fullscreenBtn").addEventListener("click", () => {
    const item = currentItem();
    if (item && item.kind === "local" && player.webkitEnterFullscreen) player.webkitEnterFullscreen();
    else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => {});
  });

  seekBar.addEventListener("input", () => {
    const { duration } = currentPosition();
    if (Number.isFinite(duration) && duration > 0) {
      seekCurrentTo((Number(seekBar.value) / 1000) * duration);
    }
  });

  /* ----- 點按與滑動 ----- */
  let touchStart = null;
  let lastTapAt = 0;

  stage.addEventListener("touchstart", (event) => {
    const t = event.changedTouches[0];
    touchStart = { x: t.clientX, y: t.clientY, at: Date.now() };
  }, { passive: true });

  stage.addEventListener("touchend", (event) => {
    if (!touchStart || !state.items.length) return;
    const t = event.changedTouches[0];
    const dx = t.clientX - touchStart.x;
    const dy = t.clientY - touchStart.y;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    touchStart = null;

    if (adx > 56 && adx > ady * 1.4) {
      step(dx < 0 ? 1 : -1); // 左滑下一支、右滑上一支
      return;
    }
    if (ady > 72 && ady > adx * 1.4) {
      step(dy < 0 ? 1 : -1); // 上滑下一支、下滑上一支
      return;
    }
    if (adx < 12 && ady < 12) {
      const now = Date.now();
      if (now - lastTapAt < 320) {
        // 雙擊左／右半邊：倒退／快進 10 秒
        const rect = stage.getBoundingClientRect();
        const forward = t.clientX > rect.left + rect.width / 2;
        const pos = currentPosition();
        seekCurrentTo(Math.max(0, Math.min(
          Number.isFinite(pos.duration) && pos.duration > 0 ? pos.duration : Infinity,
          pos.time + (forward ? 10 : -10)
        )));
        showToast(forward ? "快進 10 秒" : "倒退 10 秒", 1200);
        lastTapAt = 0;
      } else {
        lastTapAt = now;
        setTimeout(() => {
          if (lastTapAt === now) playBtn.click(); // 單擊播放／暫停
        }, 330);
      }
    }
  }, { passive: true });

  document.addEventListener("keydown", (event) => {
    if (event.key === " ") { event.preventDefault(); playBtn.click(); }
    else if (event.key === "ArrowRight") step(1);
    else if (event.key === "ArrowLeft") step(-1);
  });

  /* ----- 播放清單 ----- */
  $("playlistBtn").addEventListener("click", async () => {
    $("playlistSheet").classList.remove("hidden");
    await updatePersistNote();
    renderPlaylist();
  });
  document.querySelector(".playlist-actions")._normalButtons =
    [...document.querySelector(".playlist-actions").children];
  $("exportLinksBtn").addEventListener("click", exportLinks);
  $("importLinksBtn").addEventListener("click", () => $("linkBackupInput").click());
  $("linkBackupInput").addEventListener("change", async () => {
    const file = $("linkBackupInput").files[0];
    if (file) await importLinksFile(file);
    $("linkBackupInput").value = "";
  });
  $("closePlaylistBtn").addEventListener("click", () => {
    $("playlistSheet").classList.add("hidden");
  });

  $("sortBtn").addEventListener("click", async () => {
    const currentId = currentItem() ? currentItem().id : null;
    state.items.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant-TW", { numeric: true }));
    state.currentIndex = state.items.findIndex((item) => item.id === currentId);
    saveLinks();
    await persistIfEnabled();
    render();
  });

  async function removeAt(index) {
    const [removed] = state.items.splice(index, 1);
    if (!removed) return;
    if (removed.kind === "local" && removed.url) URL.revokeObjectURL(removed.url);
    saveLinks();
    if (!state.items.length) {
      state.currentIndex = -1;
      player.removeAttribute("src");
      player.load();
    } else if (index === state.currentIndex) {
      playAt(Math.min(index, state.items.length - 1), { autoplay: isPlaying() });
    } else if (index < state.currentIndex) {
      state.currentIndex -= 1;
    }
    await persistIfEnabled();
    render();
  }

  $("clearBtn").addEventListener("click", async () => {
    if (!state.items.length) return;
    if (!window.confirm("清除播放清單中的全部影片？原始檔案不會被刪除。")) return;
    state.items.forEach((item) => { if (item.kind === "local" && item.url) URL.revokeObjectURL(item.url); });
    state.items = [];
    state.currentIndex = -1;
    saveLinks();
    pauseAllExcept("none");
    state.playing = false;
    player.pause();
    player.removeAttribute("src");
    player.load();
    if (state.persist) {
      try { await idbClear(); } catch (_) { /* 忽略 */ }
    }
    render();
  });

  const persistToggle = $("persistToggle");
  persistToggle.checked = state.persist;
  persistToggle.addEventListener("change", async () => {
    state.persist = persistToggle.checked;
    localStorage.setItem("loop-video-persist", state.persist ? "1" : "0");
    if (state.persist) {
      if (navigator.storage && navigator.storage.persist) {
        try { await navigator.storage.persist(); } catch (_) { /* 忽略 */ }
      }
      await persistIfEnabled();
      showToast("已保存到本機，下次開啟免重選。", 3000);
    } else {
      try { await idbClear(); } catch (_) { /* 忽略 */ }
      showToast("已刪除本機保存的複本；原始影片不受影響。", 3000);
    }
    await updatePersistNote();
  });

  /* ----- 啟動 ----- */
  async function init() {
    const standalone = window.matchMedia("(display-mode: standalone)").matches
      || window.navigator.standalone === true;
    $("installHint").classList.toggle("hidden", standalone);
    syncViewport();
    render();

    if (state.persist) {
      try {
        const rows = await idbLoadAll();
        if (rows.length) {
          state.items = rows.map((row) => ({
            kind: "local",
            id: row.id,
            name: row.name,
            size: row.size,
            type: row.type,
            blob: row.blob,
            url: URL.createObjectURL(row.blob),
            duration: null,
            unplayable: false,
          }));
          showToast(`已還原上次保存的 ${rows.length} 支本機影片，點播放開始。`, 3600);
        }
      } catch (_) {
        showToast("讀取本機保存的影片失敗，請重新選擇影片。");
      }
    }
    const savedLinks = await loadSavedLinks();
    if (savedLinks.length) {
      state.items = state.items.concat(savedLinks);
      saveLinks(); // 回寫雙備份，舊版 localStorage 清單自動遷移到 IndexedDB
    }
    if (state.items.length && state.currentIndex < 0) loadAt(0);
    render();
  }

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  init();
}
