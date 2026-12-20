/**
 * Reels Second Brain — content.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Runs on every Instagram page at document_idle.
 * Only activates the HUD when the URL is a Saved-Reels page.
 * ─────────────────────────────────────────────────────────────────────────────
 */

(function () {
  'use strict';

  // ── Constants ────────────────────────────────────────────────────────────────
  const HUD_ID              = 'rsb-hud';
  const POLL_INTERVAL_MS    = 200;   // How often we check for new reels during a scroll pass
  const STALL_TIMEOUT_MS    = 5000;  // No new reels for this long → assume end reached
  const SCROLL_PAUSE_MS     = 600;   // Brief pause before we start polling after a scroll
  const PAGE_PATTERN        = /instagram\.com\/[^/]+\/saved(\/[^/]+(\/[^/]+)?)?\/?$/;

  // ── State ────────────────────────────────────────────────────────────────────
  let reelSet            = new Set();   // Accumulates every unique reel URL seen so far
  let knownDatabaseUrls  = new Set();   // URLs already present in the backend (Delta Sync)
  let syncing            = false;
  let stopRequested      = false;
  let autoStopTriggered  = false;

  // Polling control
  let pollIntervalId = null;
  let stallTimerId   = null;
  let pollResolver   = null; // Crucial for immediately resolving the promise on manual stop
  let lastSetSize    = 0;

  // Scroll-height stall detection
  let prevScrollHeight = 0;

  // ── Utility: wait ─────────────────────────────────────────────────────────
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  // ── Utility: canonicalizeUrl ──────────────────────────────────────────────
  function canonicalizeUrl(rawUrl) {
    if (!rawUrl) return '';
    let u = rawUrl.split('?')[0].replace(/\/$/, '');
    u = u.replace(/instagram\.com\/[^/]+\/(reel|reels|p|tv)\//, 'instagram.com/$1/'); // drop username
    u = u.replace(/instagram\.com\/(reel|reels|tv)\//, 'instagram.com/p/');            // force /p/ permalink
    return u;
  }

  // ── Harvest every reel <a> currently visible in the DOM ──────────────────
  function harvestReels() {
    const anchors = document.querySelectorAll('main a, article a');
    let added = 0;
    anchors.forEach(a => {
      if (stopRequested) return; // fast exit if we've already hit the stop condition

      try {
        // Construct an absolute URL (Instagram sometimes uses relative links)
        const urlObj = new URL(a.href, window.location.origin);
        
        // Match both /reel/ and /p/ paths
        if (urlObj.pathname.includes('/reel/') || urlObj.pathname.includes('/p/')) {
          // Pass the absolute origin+pathname through canonicalizeUrl
          const rawUrl = urlObj.origin + urlObj.pathname;
          const cleanUrl = canonicalizeUrl(rawUrl);
          
          // --- TASK 2: Smart Auto-Stop Check ---
          if (knownDatabaseUrls.has(cleanUrl)) {
            autoStopTriggered = true;
            stopRequested = true;
            return;
          }

          if (!reelSet.has(cleanUrl)) {
            reelSet.add(cleanUrl);
            added++;
          }
        }
      } catch (e) {
        // Ignore invalid URLs
      }
    });
    return added;
  }

  // ── HUD injection ────────────────────────────────────────────────────────────
  function injectHUD() {
    if (document.getElementById(HUD_ID)) return; // Already injected

    const hud = document.createElement('div');
    hud.id = HUD_ID;
    hud.innerHTML = `
      <div id="rsb-header">
        <div class="rsb-header-left">
          <span id="rsb-logo">🎬</span>
          <span id="rsb-title">Reels Second Brain</span>
        </div>
        <button id="rsb-close-btn" title="Close HUD">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
      </div>
      <div id="rsb-counter-row">
        <span id="rsb-counter-label">Reels Cached</span>
        <span id="rsb-counter">0</span>
      </div>
      <div id="rsb-status-row">
        <div id="rsb-status-dot" class="idle"></div>
        <span id="rsb-status">Waiting to start…</span>
      </div>
      <div id="rsb-run" style="display:none">
        <div class="rsb-stage" data-stage="ingest"><span class="rsb-sdot"></span><span class="rsb-sname">Ingest reels</span><span class="rsb-scount">—</span><i class="rsb-sbar"><b></b></i></div>
        <div class="rsb-stage" data-stage="capture"><span class="rsb-sdot"></span><span class="rsb-sname">Capture (yt-dlp)</span><span class="rsb-scount">—</span><i class="rsb-sbar"><b></b></i></div>
        <div class="rsb-stage" data-stage="extract"><span class="rsb-sdot"></span><span class="rsb-sname">Extract (Gemini)</span><span class="rsb-scount">—</span><i class="rsb-sbar"><b></b></i></div>
        <div class="rsb-stage" data-stage="consolidate"><span class="rsb-sdot"></span><span class="rsb-sname">Consolidate</span><span class="rsb-scount">—</span><i class="rsb-sbar"><b></b></i></div>
        <div class="rsb-stage" data-stage="markdown"><span class="rsb-sdot"></span><span class="rsb-sname">Generate notes</span><span class="rsb-scount">—</span><i class="rsb-sbar"><b></b></i></div>
        <div id="rsb-times">
          <span><em>Elapsed</em><b id="rsb-t-elapsed">—</b></span>
          <span><em>Remaining</em><b id="rsb-t-eta">—</b></span>
          <span><em>Est. total</em><b id="rsb-t-total">—</b></span>
        </div>
      </div>
      <div id="rsb-settings-row">
        <label for="rsb-api-url" class="rsb-input-label">Local API Endpoint</label>
        <input type="url" id="rsb-api-url" value="http://localhost:8420/start" placeholder="http://localhost:8420/start" class="rsb-input" />
      </div>
      <div id="rsb-btn-row">
        <button id="rsb-sync-btn" class="rsb-btn primary">⟳ Sync Library</button>
        <button id="rsb-stop-btn" class="rsb-btn danger" disabled>⬛ Stop</button>
      </div>
      <div id="rsb-export-row" style="display:none; flex-direction:column; gap:8px;">
        <button id="rsb-push-btn" class="rsb-btn primary" style="width:100%;">☁ Push to DB</button>
        <div style="display:flex; gap:8px; width: 100%;">
          <button id="rsb-download-btn" class="rsb-btn ghost" style="flex: 1;">⬇ Download JSON</button>
          <button id="rsb-copy-btn"     class="rsb-btn ghost" style="flex: 1;">📋 Copy</button>
        </div>
      </div>
      <div id="rsb-progress-bar-wrap">
        <div id="rsb-progress-bar"></div>
      </div>
    `;

    // ── Inline styles (self-contained, no external deps) ────────────────────
    const style = document.createElement('style');
    style.textContent = `
      /* ── HUD Container (Liquid Glass Minimal — matches Notezz) ── */
      #${HUD_ID} {
        all: initial;
        position: fixed;
        bottom: 24px;
        right: 24px;
        z-index: 2147483647;
        width: 340px;
        max-height: calc(100vh - 48px);
        overflow-y: auto;
        overflow-x: hidden;
        background: rgba(18, 19, 25, 0.86);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 16px;
        box-shadow:
          inset 0 1px 0 rgba(255, 255, 255, 0.1),
          0 20px 48px rgba(0, 0, 0, 0.58);
        font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
        color: #f4f4f5;
        padding: 0;
        user-select: none;
        backdrop-filter: blur(22px) saturate(150%);
        -webkit-backdrop-filter: blur(22px) saturate(150%);
        animation: rsb-slideIn 0.34s cubic-bezier(0.22, 1, 0.36, 1) forwards;
      }
      #${HUD_ID} * { box-sizing: border-box; }

      @keyframes rsb-slideIn {
        from { opacity: 0; transform: translateY(16px) scale(0.97); }
        to   { opacity: 1; transform: translateY(0) scale(1); }
      }

      /* ── Header ── */
      #rsb-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 14px 16px;
        background: rgba(255, 255, 255, 0.025);
        border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      }
      .rsb-header-left {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      #rsb-logo { display: none; }
      #rsb-title {
        font-size: 14px;
        font-weight: 700;
        letter-spacing: -0.01em;
        color: #eef1ff;
      }
      #rsb-close-btn {
        background: rgba(255, 255, 255, 0.05);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 9px;
        color: #d4d4d8;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 28px;
        height: 28px;
        padding: 0;
        transition: background 0.18s ease, transform 0.18s ease;
      }
      #rsb-close-btn:hover {
        background: rgba(255, 255, 255, 0.12);
        color: #ffffff;
        transform: rotate(90deg);
      }

      /* ── Counter ── */
      #rsb-counter-row {
        display: flex;
        flex-direction: column;
        gap: 2px;
        padding: 16px 16px 6px;
      }
      #rsb-counter-label {
        font-size: 10.5px;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.1em;
        color: #9ca3af;
      }
      #rsb-counter {
        font-size: 34px;
        font-weight: 700;
        letter-spacing: -0.025em;
        font-variant-numeric: tabular-nums;
        color: #f4f4f5;
        transition: transform 0.18s cubic-bezier(0.34, 1.56, 0.64, 1), color 0.18s ease;
      }
      #rsb-counter.bump {
        transform: scale(1.08);
        color: #a8b5ff;
      }

      /* ── Status ── */
      #rsb-status-row {
        display: flex;
        align-items: center;
        gap: 9px;
        padding: 0 16px 14px;
        border-bottom: 1px solid rgba(255, 255, 255, 0.07);
      }
      #rsb-status-dot {
        width: 8px;
        height: 8px;
        border-radius: 999px;
        flex-shrink: 0;
        transition: all 0.25s ease;
      }
      @keyframes rsb-pulse {
        0% { box-shadow: 0 0 0 0 rgba(139, 156, 255, 0.5); }
        70% { box-shadow: 0 0 0 6px rgba(139, 156, 255, 0); }
        100% { box-shadow: 0 0 0 0 rgba(139, 156, 255, 0); }
      }
      #rsb-status-dot.idle    { background: rgba(255, 255, 255, 0.28); }
      #rsb-status-dot.active  { background: #8b9cff; animation: rsb-pulse 1.8s infinite; }
      #rsb-status-dot.waiting { background: #fbbf24; }
      #rsb-status-dot.done    { background: #86efac; box-shadow: 0 0 8px rgba(134, 239, 172, 0.45); }
      #rsb-status-dot.stopped { background: #f87171; }
      #rsb-status-dot.success { background: #86efac; box-shadow: 0 0 8px rgba(134, 239, 172, 0.45); }
      #rsb-status-dot.error   { background: #f87171; }

      #rsb-status {
        font-size: 11.5px;
        font-weight: 500;
        color: #b8bbc5;
        line-height: 1.4;
      }

      /* ── Settings Row ── */
      #rsb-settings-row {
        padding: 12px 16px;
      }
      .rsb-input-label {
        font-size: 10.5px;
        font-weight: 600;
        color: #9ca3af;
        display: block;
        margin-bottom: 5px;
        text-transform: uppercase;
        letter-spacing: 0.08em;
      }

      /* ── Inputs ── */
      .rsb-input {
        width: 100%;
        background: rgba(13, 14, 18, 0.85);
        border: 1px solid rgba(255, 255, 255, 0.12);
        border-radius: 10px;
        color: #f4f4f5;
        padding: 9px 11px;
        font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
        font-size: 11px;
        outline: none;
        transition: border-color 0.18s ease, box-shadow 0.18s ease;
      }
      .rsb-input:focus {
        border-color: #8b9cff;
        box-shadow: 0 0 0 2px rgba(139, 156, 255, 0.2);
      }
      .rsb-input::placeholder { color: #6b7280; }

      /* ── Buttons ── */
      #rsb-btn-row, #rsb-export-row {
        display: flex;
        gap: 8px;
        padding: 0 16px 12px;
      }
      .rsb-btn {
        all: unset;
        flex: 1;
        min-width: 0;
        text-align: center;
        cursor: pointer;
        font-family: system-ui, -apple-system, sans-serif;
        font-size: 12px;
        font-weight: 600;
        padding: 9px 10px;
        border-radius: 10px;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        transition: transform 0.16s cubic-bezier(0.34, 1.56, 0.64, 1), background 0.18s ease, border-color 0.18s ease, box-shadow 0.18s ease;
      }
      .rsb-btn:not(:disabled):hover { transform: translateY(-1px); }
      .rsb-btn:not(:disabled):active { transform: scale(0.96); }
      .rsb-btn:disabled { opacity: 0.35; cursor: not-allowed; }

      .rsb-btn.primary {
        background: linear-gradient(135deg, #7c8fff, #9aa9ff);
        color: #101114;
        box-shadow: 0 4px 14px rgba(124, 143, 255, 0.28);
      }
      .rsb-btn.danger {
        background: rgba(248, 113, 113, 0.1);
        color: #fca5a5;
        border: 1px solid rgba(248, 113, 113, 0.25);
      }
      .rsb-btn.success {
        background: linear-gradient(135deg, #34d399, #10b981);
        color: #091811;
      }
      .rsb-btn.ghost {
        background: rgba(255, 255, 255, 0.05);
        color: #d4d4d8;
        border: 1px solid rgba(255, 255, 255, 0.1);
      }
      .rsb-btn.ghost:hover {
        background: rgba(255, 255, 255, 0.1);
        color: #fff;
      }

      /* ── Pipeline run panel ── */
      #rsb-run { padding: 6px 0 8px; border-bottom: 1px solid rgba(255, 255, 255, 0.07); }
      .rsb-stage {
        display: grid; grid-template-columns: 9px 1fr auto; column-gap: 9px; row-gap: 5px;
        align-items: center; padding: 6px 16px; font-size: 11.5px; color: #e4e4e7;
      }
      .rsb-stage.pending { color: #71717a; }
      .rsb-sdot { width: 7px; height: 7px; border-radius: 999px; background: rgba(255, 255, 255, 0.2); }
      .rsb-stage.running .rsb-sdot { background: #8b9cff; animation: rsb-pulse 1.8s infinite; }
      .rsb-stage.done .rsb-sdot { background: #86efac; }
      .rsb-stage.error .rsb-sdot { background: #f87171; }
      .rsb-scount { font-variant-numeric: tabular-nums; color: #a1a1aa; font-size: 11px; }
      .rsb-sbar { grid-column: 1 / -1; display: block; height: 4px; border-radius: 999px; background: rgba(255, 255, 255, 0.08); overflow: hidden; }
      .rsb-sbar b { display: block; height: 100%; width: 0%; border-radius: 999px; background: #8b9cff; transition: width 0.35s ease; }
      .rsb-stage.done .rsb-sbar b { background: #86efac; }
      .rsb-stage.error .rsb-sbar b { background: #f87171; }
      #rsb-times { display: flex; justify-content: space-between; gap: 8px; padding: 10px 16px 6px; }
      #rsb-times span { display: flex; flex-direction: column; gap: 2px; }
      #rsb-times em { font-style: normal; font-size: 9.5px; text-transform: uppercase; letter-spacing: 0.08em; color: #9ca3af; }
      #rsb-times b { font-size: 13px; font-weight: 650; font-variant-numeric: tabular-nums; color: #f4f4f5; }

      /* ── Progress Bar ── */
      #rsb-progress-bar-wrap {
        height: 4px;
        background: rgba(255, 255, 255, 0.05);
        overflow: hidden;
      }
      #rsb-progress-bar {
        height: 100%;
        width: 0%;
        background: linear-gradient(90deg, #667eea, #8b9cff);
        transition: width 0.35s ease;
      }
    `;

    style.setAttribute('data-rsb', '');
    document.head.appendChild(style);
    document.body.appendChild(hud);

    // Restore API URL from localStorage if available
    const savedUrl = localStorage.getItem('rsb-api-url');
    const apiUrlInput = document.getElementById('rsb-api-url');
    if (savedUrl && apiUrlInput) {
      apiUrlInput.value = savedUrl;
    }

    apiUrlInput?.addEventListener('input', (e) => {
      localStorage.setItem('rsb-api-url', e.target.value.trim());
    });

    // ── Wire up button handlers ──────────────────────────────────────────────
    document.getElementById('rsb-sync-btn').addEventListener('click', startSync);
    document.getElementById('rsb-stop-btn').addEventListener('click', requestStop);
    document.getElementById('rsb-close-btn').addEventListener('click', removeHUD);
    document.getElementById('rsb-download-btn').addEventListener('click', downloadJSON);
    document.getElementById('rsb-copy-btn').addEventListener('click', copyURLs);
    document.getElementById('rsb-push-btn').addEventListener('click', pushToDatabase);

    // If the pipeline is already running (e.g. HUD reopened), show it right away
    const startUrl = apiUrlInput ? apiUrlInput.value.trim() : '';
    if (isLocalUrl(startUrl)) {
      fetch(startUrl.replace(/\/(ingest|start)\/?$/, '/status'))
        .then(r => r.json())
        .then(log => { if (log.stages && log.status === 'running') trackProgress(startUrl); })
        .catch(() => {});
    }
  }

  // ── HUD helpers ──────────────────────────────────────────────────────────────
  function setStatus(text, dotClass = 'idle') {
    const statusEl = document.getElementById('rsb-status');
    const dotEl    = document.getElementById('rsb-status-dot');
    if (statusEl) statusEl.textContent = text;
    if (dotEl) {
      dotEl.className = '';
      dotEl.classList.add(dotClass);
    }
  }

  function setCounter(n) {
    const el = document.getElementById('rsb-counter');
    if (!el) return;
    el.textContent = n.toLocaleString();
    // Bump animation
    el.classList.remove('bump');
    void el.offsetWidth; // reflow trick
    el.classList.add('bump');
    setTimeout(() => el.classList.remove('bump'), 200);
  }

  function setProgress(pct) {
    const bar = document.getElementById('rsb-progress-bar');
    if (bar) bar.style.width = Math.min(100, pct) + '%';
  }

  function setButtonState(isSyncing) {
    const syncBtn = document.getElementById('rsb-sync-btn');
    const stopBtn = document.getElementById('rsb-stop-btn');
    if (syncBtn) syncBtn.disabled = isSyncing;
    if (stopBtn) stopBtn.disabled = !isSyncing;
  }

  function showExportRow() {
    const row = document.getElementById('rsb-export-row');
    if (row) row.style.display = 'flex';
  }

  function removeHUD() {
    requestStop();
    const hud   = document.getElementById(HUD_ID);
    const style = document.querySelector('style[data-rsb]');
    if (hud)   hud.remove();
    if (style) style.remove();
  }

  // ── Core polling engine ───────────────────────────────────────────────────────
  
  /**
   * stopPolling — clears intervals/timeouts and resolves the pending promise.
   * Resolving the promise immediately ensures the `await` breaks out!
   */
  function stopPolling(resolveWith = false) {
    if (pollIntervalId !== null) {
      clearInterval(pollIntervalId);
      pollIntervalId = null;
    }
    if (stallTimerId !== null) {
      clearTimeout(stallTimerId);
      stallTimerId = null;
    }
    if (pollResolver !== null) {
      pollResolver(resolveWith);
      pollResolver = null;
    }
  }

  /**
   * scrollToBottom — smooth scroll to the very end of the page.
   */
  function scrollToBottom() {
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' });
  }

  /**
   * startPollCycle — begins a single poll cycle after a scroll.
   * Resolves when either:
   *   (a) new reels are discovered → resolve(true)   → caller should scroll again
   *   (b) stall timeout expires   → resolve(false)  → caller checks scroll height
   *   (c) manually stopped       → resolve(false)
   */
  function startPollCycle() {
    return new Promise(resolve => {
      pollResolver = resolve;
      lastSetSize = reelSet.size;

      // Arm the stall timeout first
      stallTimerId = setTimeout(() => {
        stopPolling(false); // timed out — no new reels found
      }, STALL_TIMEOUT_MS);

      // Fast poll to detect new reels
      pollIntervalId = setInterval(() => {
        if (stopRequested) {
          stopPolling(false);
          return;
        }

        harvestReels();

        if (stopRequested) {
          stopPolling(false);
          return;
        }

        if (reelSet.size > lastSetSize) {
          // 🎉 New reels detected!
          setCounter(reelSet.size);
          setStatus(`Scrolling & syncing… (${reelSet.size} found)`, 'active');
          stopPolling(true); // signal: scroll again
        }
      }, POLL_INTERVAL_MS);
    });
  }

  // ── Main sync loop ────────────────────────────────────────────────────────────
  async function startSync() {
    if (syncing) return;
    syncing           = true;
    stopRequested     = false;
    autoStopTriggered = false;

    reelSet.clear();
    knownDatabaseUrls.clear();
    setCounter(0);
    setButtonState(true);
    setProgress(0);

    // Hide export row from a previous run
    const exportRow = document.getElementById('rsb-export-row');
    if (exportRow) exportRow.style.display = 'none';

    // --- TASK 1: API Delta Fetch ---
    const inputUrl = document.getElementById('rsb-api-url').value.trim();
    if (inputUrl) {
      try {
        // Replace /ingest with /latest
        const coll = (location.href.match(/\/saved\/([^/]+)\//) || [])[1];
        const latestUrl = inputUrl.replace(/\/(ingest|start)\/?$/, '/latest')
          + (coll ? '?collection=' + encodeURIComponent(coll) : '');
        setStatus('Fetching known URLs for Delta Sync...', 'waiting');
        
        const res = await fetch(latestUrl);
        if (res.ok) {
          const data = await res.json();
          if (data.urls && Array.isArray(data.urls)) {
            data.urls.forEach(url => knownDatabaseUrls.add(canonicalizeUrl(url)));
            console.log('Known DB URLs:', knownDatabaseUrls.size);
            setStatus(`Loaded ${knownDatabaseUrls.size} known URLs.`, 'success');
            await wait(800); // give the user a moment to see the success state
          }
        }
      } catch (err) {
        console.error('[rsb] Delta sync fetch failed:', err);
      }
    }

    if (stopRequested) {
      endSync();
      return;
    }

    setStatus('Harvesting visible reels…', 'active');

    // Initial harvest before any scrolling
    harvestReels();
    setCounter(reelSet.size);

    prevScrollHeight = document.body.scrollHeight;

    // Animated progress bar fills indefinitely while syncing
    let fakePct = 5;
    const fakeProgressId = setInterval(() => {
      fakePct = Math.min(fakePct + 0.4, 90);
      setProgress(fakePct);
    }, 300);

    setStatus('Scrolling to bottom…', 'active');

    let consecutiveStalls = 0;
    const MAX_STALLS = 2; // two stall rounds without scroll-height change = truly done

    while (!stopRequested) {
      scrollToBottom();

      // Brief pause to let Instagram's virtual list render new cards
      await wait(SCROLL_PAUSE_MS);

      if (stopRequested) break;

      setStatus('Polling for new reels…', 'waiting');

      const gotNew = await startPollCycle();

      if (stopRequested) break;

      if (gotNew) {
        consecutiveStalls = 0;
        setStatus(`Scrolling & syncing… (${reelSet.size} found)`, 'active');
      } else {
        // No new reels during this pass — check scroll height
        const currentScrollHeight = document.body.scrollHeight;

        if (currentScrollHeight > prevScrollHeight) {
          // Page has grown → more content loaded but maybe not reel links yet
          prevScrollHeight = currentScrollHeight;
          consecutiveStalls = 0;
          setStatus('Page expanded — re-polling…', 'waiting');
        } else {
          consecutiveStalls++;
          setStatus(`Network delay… retrying (${consecutiveStalls}/${MAX_STALLS})`, 'waiting');

          if (consecutiveStalls >= MAX_STALLS) {
            // Truly reached the end
            break;
          }
        }
      }
    }

    clearInterval(fakeProgressId);
    endSync();
  }

  function endSync() {
    // Final harvest sweep to catch anything we may have missed
    if (!autoStopTriggered) {
      harvestReels();
    }
    setCounter(reelSet.size);
    setProgress(100);

    const finalCount = reelSet.size;
    if (autoStopTriggered) {
      setStatus(`Reached synced reels. Delta sync complete. (${finalCount} new)`, 'success');
    } else if (stopRequested) {
      setStatus(`Stopped. ${finalCount} reel${finalCount !== 1 ? 's' : ''} cached.`, 'stopped');
    } else {
      setStatus(`✓ Sync complete — ${finalCount} reel${finalCount !== 1 ? 's' : ''} found!`, 'done');
    }

    // Log to console
    const urlArray = [...reelSet];
    console.group('%c[Reels to MD] Sync Results', 'color:#8b9cff;font-weight:bold;font-size:14px');
    console.log(`Total unique reels: ${urlArray.length}`);
    console.log('URLs:', urlArray);
    console.groupEnd();

    setButtonState(false);
    showExportRow();

    syncing = false;
  }

  // ── Stop handler ─────────────────────────────────────────────────────────────
  function requestStop() {
    if (!syncing) return;
    stopRequested = true;
    stopPolling(false);
  }

  // ── Export handlers ───────────────────────────────────────────────────────────
  function downloadJSON() {
    const data = {
      exportedAt : new Date().toISOString(),
      source     : window.location.href,
      totalReels : reelSet.size,
      reels      : [...reelSet].map((url, i) => ({ id: i + 1, url }))
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a    = document.createElement('a');
    a.href     = URL.createObjectURL(blob);
    a.download = `reels-second-brain-${new Date().toISOString().slice(0,10)}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  function copyURLs() {
    const text = [...reelSet].join('\n');
    navigator.clipboard.writeText(text).then(() => {
      const btn = document.getElementById('rsb-copy-btn');
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = '✓ Copied!';
        setTimeout(() => { btn.textContent = orig; }, 2000);
      }
    });
  }

  function isLocalUrl(u) {
    try { return ['localhost', '127.0.0.1'].includes(new URL(u).hostname); } catch (e) { return false; }
  }

  // Ask the extension's background worker for Instagram cookies (incl. HttpOnly sessionid)
  function getInstagramCookies() {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage({ type: 'rsb-cookies' }, resp => {
          if (chrome.runtime.lastError || !resp || !resp.ok || !resp.hasSession) return resolve(null);
          resolve(resp.text);
        });
      } catch (e) { resolve(null); }
    });
  }

  const fmtSec = s => s == null ? '--' : (s >= 60 ? Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's' : Math.round(s) + 's');

  function renderRun(log) {
    const run = document.getElementById('rsb-run');
    if (!run || !log.stages) return;
    run.style.display = 'block';
    for (const [name, s] of Object.entries(log.stages)) {
      const row = run.querySelector(`[data-stage="${name}"]`);
      if (!row) continue;
      row.className = 'rsb-stage ' + (['running', 'done', 'error'].includes(s.status) ? s.status : 'pending');
      const processed = s.done + (s.failed || 0);
      row.querySelector('.rsb-scount').textContent = s.total
        ? `${s.done}/${s.total}` + (s.failed ? ` · ${s.failed} failed` : '')
        : (s.status === 'done' ? 'done' : '—');
      row.querySelector('.rsb-sbar b').style.width =
        (s.total ? Math.min(100, 100 * processed / s.total) : (s.status === 'done' ? 100 : 0)) + '%';
    }
    const running = log.status === 'running';
    const el = log.elapsed_seconds, eta = log.eta_seconds;
    document.getElementById('rsb-t-elapsed').textContent = fmtSec(el);
    document.getElementById('rsb-t-eta').textContent = running ? fmtSec(eta) : '0s';
    document.getElementById('rsb-t-total').textContent =
      running ? (eta == null ? '--' : fmtSec(el + eta)) : fmtSec(el);
  }

  // Poll the pipeline's /status and mirror it in the HUD until it finishes
  let trackerId = null;
  function trackProgress(startUrl) {
    clearInterval(trackerId);
    const statusUrl = startUrl.replace(/\/(ingest|start)\/?$/, '/status');
    const btn = document.getElementById('rsb-push-btn');
    trackerId = setInterval(async () => {
      if (!document.getElementById(HUD_ID)) { clearInterval(trackerId); return; }
      try {
        const log = await (await fetch(statusUrl)).json();
        if (!log.stages) return;
        renderRun(log);
        const st = log.stages, cap = st.capture, ext = st.extract;
        const total = (cap.total || 0) + (ext.total || 0);
        const done = (cap.done + cap.failed) + (ext.done + ext.failed);
        if (total) setProgress(Math.min(99, 100 * done / total));
        if (log.status === 'running') {
          const fails = cap.failed + ext.failed;
          setStatus(`Running: ${log.stage}` + (fails ? ` · ${fails} failed` : ''), 'active');
        } else {
          clearInterval(trackerId);
          setProgress(100);
          if (log.status === 'done') {
            setStatus('✓ Done — notes ready' + (log.note ? ' · ' + log.note : ''), 'done');
          } else {
            setStatus('❌ Pipeline error: ' + log.error, 'error');
          }
          if (btn) { btn.textContent = origPushText; btn.disabled = false; btn.classList.replace('success', 'primary'); }
        }
      } catch (e) { /* server busy or restarting; retry next tick */ }
    }, 2000);
  }
  const origPushText = '☁ Push to DB';

  async function pushToDatabase() {
    const inputUrl = document.getElementById('rsb-api-url').value.trim();
    if (!inputUrl) {
      setStatus('Please enter an API Endpoint', 'stopped');
      return;
    }

    const btn = document.getElementById('rsb-push-btn');
    const origText = btn.textContent;
    btn.textContent = 'Pushing...';
    btn.disabled = true;
    setStatus('Pushing to local pipeline...', 'waiting');

    const payload = {
      exportedAt: new Date().toISOString(),
      source: window.location.href,
      totalReels: reelSet.size,
      reels: [...reelSet].map((url, i) => ({ id: i + 1, url }))
    };

    // Attach the logged-in Instagram session so the pipeline needs no manual cookies.txt.
    // Only ever sent to a local endpoint, never to a remote URL.
    if (isLocalUrl(inputUrl)) {
      const ck = await getInstagramCookies();
      if (ck) payload.cookies = ck;
      else console.warn('[rsb] no instagram cookies (reload extension / log in?)');
    }

    try {
      const res = await fetch(inputUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      if (res.status === 409) {  // already running: just follow it
        setStatus('Pipeline already running — tracking it', 'active');
        btn.textContent = 'Running…';
        trackProgress(inputUrl);
        return;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      
      const result = await res.json();
      setStatus(`✓ Pushed: ${result.inserted} new, ${result.skipped} known`
        + (result.cookies ? ' · session sent' : ' · no session (anonymous)'), 'success');
      btn.textContent = '✓ Pushed';
      btn.classList.replace('primary', 'success');
      trackProgress(inputUrl);
      
    } catch (err) {
      console.error(err);
      setStatus(`❌ Error: ${err.message}`, 'error');
      btn.textContent = origText;
      btn.disabled = false;
    }

  }

  // ── Route watcher: inject HUD only on saved-reels pages ────────────────────
  function checkRoute() {
    if (PAGE_PATTERN.test(window.location.href)) {
      injectHUD();
    } else {
      // Remove HUD if user navigated away
      const hud = document.getElementById(HUD_ID);
      if (hud) {
        requestStop();
        hud.remove();
      }
    }
  }

  // Instagram is a SPA — watch for navigation events
  let lastHref = window.location.href;

  // MutationObserver catches Instagram's SPA route changes
  const navObserver = new MutationObserver(() => {
    if (window.location.href !== lastHref) {
      lastHref = window.location.href;
      checkRoute();
    }
  });
  navObserver.observe(document.body, { childList: true, subtree: true });

  // Also listen to popstate / hashchange
  window.addEventListener('popstate', checkRoute);
  window.addEventListener('hashchange', checkRoute);

  // Initial check
  checkRoute();

})();