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

if (typeof module !== "undefined" && module.exports) {
  module.exports = { wrapIndex, nextIndexForMode, formatTime, formatBytes, shouldCollapsePanel };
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
  };
  if (!["single", "playlist", "manual"].includes(state.mode)) state.mode = "playlist";

  /* ----- IndexedDB：可選的本機保存 ----- */
  const DB_NAME = "loop-video-pwa";
  const STORE = "videos";

  function openDb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) {
          req.result.createObjectStore(STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function idbReplaceAll(items) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      store.clear();
      items.forEach((item, order) => {
        store.put({
          id: item.id,
          name: item.name,
          size: item.size,
          type: item.type,
          order,
          blob: item.blob,
        });
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("儲存被中斷"));
    });
    db.close();
  }

  async function idbLoadAll() {
    const db = await openDb();
    const rows = await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return rows.sort((a, b) => a.order - b.order);
  }

  async function idbClear() {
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
      await idbReplaceAll(state.items);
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
    $("nowMeta").textContent = state.items.length
      ? `第 ${state.currentIndex + 1} / ${state.items.length} 支・共 ${formatBytes(totalSize())}・${modeLabel(state.mode)}`
      : "0 支影片";
    playBtn.textContent = player.paused ? "▶" : "⏸";
    $("muteBtn").textContent = player.muted ? "🔇" : "🔊";
    $("muteBtn").setAttribute("aria-label", player.muted ? "開啟聲音" : "靜音");
    $("muteBtn").title = player.muted ? "開啟聲音" : "靜音";
    $("muteBtn").classList.toggle("active", player.muted);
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

  function renderPlaylist() {
    const list = $("playlistItems");
    $("playlistSummary").textContent = state.items.length
      ? `${state.items.length} 支影片・共 ${formatBytes(totalSize())}`
      : "0 支影片";
    list.innerHTML = "";
    if (!state.items.length) {
      const li = document.createElement("li");
      li.className = "empty-playlist";
      li.textContent = "尚未加入影片。";
      list.appendChild(li);
      return;
    }
    state.items.forEach((item, index) => {
      const li = document.createElement("li");
      li.className = "playlist-item" + (index === state.currentIndex ? " current" : "");

      const indexEl = document.createElement("div");
      indexEl.className = "index";
      indexEl.textContent = index === state.currentIndex && !player.paused ? "▶" : String(index + 1);

      const main = document.createElement("div");
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = item.name;
      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = [
        formatBytes(item.size),
        item.duration ? formatTime(item.duration) : null,
        item.unplayable ? "此格式無法播放" : null,
      ].filter(Boolean).join("・");
      main.append(name, meta);
      main.addEventListener("click", () => {
        playAt(index, { autoplay: true });
        $("playlistSheet").classList.add("hidden");
      });

      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "remove-btn";
      remove.textContent = "移除";
      remove.addEventListener("click", () => removeAt(index));

      li.append(indexEl, main, remove);
      list.appendChild(li);
    });
  }

  /* ----- 播放核心 ----- */
  async function tryPlay() {
    if (!currentItem()) return;
    try {
      await player.play();
      soundBtn.classList.add("hidden");
    } catch (_) {
      // iOS：有聲自動播放被擋時，先靜音播，並提供一鍵開聲音。
      if (!player.muted) {
        player.muted = true;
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
    render();
  }

  function loadAt(index) {
    const item = state.items[index];
    if (!item) return false;
    state.currentIndex = index;
    if (player.src !== item.url) {
      player.src = item.url;
      player.load();
    }
    seekBar.value = "0";
    $("currentTime").textContent = "0:00";
    $("durationTime").textContent = item.duration ? formatTime(item.duration) : "0:00";
    render();
    return true;
  }

  function playAt(index, { autoplay = true } = {}) {
    const target = wrapIndex(index, state.items.length);
    if (target < 0) return;
    const same = target === state.currentIndex && player.src;
    loadAt(target);
    if (same) player.currentTime = 0;
    if (autoplay) tryPlay();
  }

  function step(delta) {
    if (!state.items.length) return;
    playAt(state.currentIndex + delta, { autoplay: true });
  }

  player.addEventListener("ended", () => {
    if (!state.items.length) return;
    const next = nextIndexForMode(state.mode, state.currentIndex, state.items.length);
    if (state.mode === "manual") {
      render();
      showToast("已播完，左右滑動切換下一支。", 2600);
      return;
    }
    if (next === state.currentIndex) {
      player.currentTime = 0; // rewind 後重播同一支
      tryPlay();
    } else {
      playAt(next, { autoplay: true });
    }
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
    if (!("wakeLock" in navigator) || player.paused) return;
    try {
      if (!state.wakeLock) {
        state.wakeLock = await navigator.wakeLock.request("screen");
        state.wakeLock.addEventListener("release", () => { state.wakeLock = null; });
      }
    } catch (_) { /* 不支援或被拒時，靠影片播放本身維持 */ }
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !player.paused) requestWakeLock();
  });

  /* ----- 匯入 ----- */
  function makeItem(file) {
    return {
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
    } else {
      render();
      showToast(`已加入 ${files.length} 支影片。`, 2600);
    }
  }

  function openPicker() { fileInput.click(); }
  $("importBtn").addEventListener("click", openPicker);
  $("emptyImportBtn").addEventListener("click", openPicker);
  fileInput.addEventListener("change", async () => {
    await addFiles(fileInput.files);
    fileInput.value = ""; // 允許再次選同一批檔案
  });

  /* ----- 控制 ----- */
  playBtn.addEventListener("click", () => {
    if (!state.items.length) { openPicker(); return; }
    if (player.paused) {
      if (player.ended) player.currentTime = 0;
      tryPlay();
    } else {
      player.pause();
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
    player.muted = !player.muted;
    if (!player.muted) soundBtn.classList.add("hidden");
    render();
  });
  soundBtn.addEventListener("click", () => {
    player.muted = false;
    soundBtn.classList.add("hidden");
    tryPlay();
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
    if (player.webkitEnterFullscreen) player.webkitEnterFullscreen();
    else if (stage.requestFullscreen) stage.requestFullscreen().catch(() => {});
  });

  seekBar.addEventListener("input", () => {
    if (Number.isFinite(player.duration) && player.duration > 0) {
      player.currentTime = (Number(seekBar.value) / 1000) * player.duration;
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
        player.currentTime = Math.max(0, Math.min(
          Number.isFinite(player.duration) ? player.duration : Infinity,
          player.currentTime + (forward ? 10 : -10)
        ));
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
  $("closePlaylistBtn").addEventListener("click", () => {
    $("playlistSheet").classList.add("hidden");
  });

  $("sortBtn").addEventListener("click", async () => {
    const currentId = currentItem() ? currentItem().id : null;
    state.items.sort((a, b) => a.name.localeCompare(b.name, "zh-Hant-TW", { numeric: true }));
    state.currentIndex = state.items.findIndex((item) => item.id === currentId);
    await persistIfEnabled();
    render();
  });

  async function removeAt(index) {
    const [removed] = state.items.splice(index, 1);
    if (!removed) return;
    URL.revokeObjectURL(removed.url);
    if (!state.items.length) {
      state.currentIndex = -1;
      player.removeAttribute("src");
      player.load();
    } else if (index === state.currentIndex) {
      playAt(Math.min(index, state.items.length - 1), { autoplay: !player.paused });
    } else if (index < state.currentIndex) {
      state.currentIndex -= 1;
    }
    await persistIfEnabled();
    render();
  }

  $("clearBtn").addEventListener("click", async () => {
    if (!state.items.length) return;
    if (!window.confirm("清除播放清單中的全部影片？原始檔案不會被刪除。")) return;
    state.items.forEach((item) => URL.revokeObjectURL(item.url));
    state.items = [];
    state.currentIndex = -1;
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
            id: row.id,
            name: row.name,
            size: row.size,
            type: row.type,
            blob: row.blob,
            url: URL.createObjectURL(row.blob),
            duration: null,
            unplayable: false,
          }));
          loadAt(0);
          showToast(`已還原上次保存的 ${rows.length} 支影片，點播放開始。`, 3600);
        }
      } catch (_) {
        showToast("讀取本機保存的影片失敗，請重新選擇影片。");
      }
    }
    render();
  }

  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    window.addEventListener("load", () => {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    });
  }

  init();
}
