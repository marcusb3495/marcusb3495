(function () {
  // Loaded from EmulatorJS's CDN - it exposes a loader that reads the
  // EJS_* globals set below and mounts a WebAssembly emulator core into
  // the #game element. See https://emulatorjs.org for docs.
  const EMULATORJS_DATA_URL = "https://cdn.emulatorjs.org/stable/data/";

  const params = new URLSearchParams(window.location.search);
  const gameId = params.get("game");

  function showMessage(html) {
    document.getElementById("game").hidden = true;
    document.getElementById("tap-hint").hidden = true;
    const box = document.getElementById("play-message");
    box.innerHTML = html;
    box.hidden = false;
  }

  function escapeHtml(str) {
    const d = document.createElement("div");
    d.textContent = str == null ? "" : String(str);
    return d.innerHTML;
  }

  // Surfaces uncaught JS errors (including ones thrown inside EmulatorJS
  // itself, loaded from its CDN) directly on the page, since most people
  // hitting this - especially on a phone - have no way to open DevTools.
  // Returns the logError function so callers can log their own entries.
  function initErrorLog() {
    const box = document.createElement("div");
    box.id = "play-error-log";
    box.hidden = true;
    box.style.cssText =
      "position:fixed;left:0;right:0;bottom:0;max-height:40vh;overflow:auto;" +
      "background:#3a0d0d;color:#ffd7d7;font:12px/1.5 monospace;padding:10px 32px 10px 12px;" +
      "border-top:2px solid #ff4d4d;white-space:pre-wrap;z-index:9999;";
    document.body.appendChild(box);

    const closeBtn = document.createElement("button");
    closeBtn.textContent = "×";
    closeBtn.title = "Dismiss";
    closeBtn.style.cssText =
      "position:fixed;right:8px;bottom:8px;z-index:10000;background:#ff4d4d;color:#3a0d0d;" +
      "border:none;border-radius:4px;width:24px;height:24px;font:16px/1 monospace;cursor:pointer;";
    closeBtn.hidden = true;
    closeBtn.addEventListener("click", () => {
      box.hidden = true;
      closeBtn.hidden = true;
    });
    document.body.appendChild(closeBtn);

    function logError(text) {
      box.hidden = false;
      closeBtn.hidden = false;
      const line = document.createElement("div");
      line.textContent = text;
      box.appendChild(line);
    }

    window.addEventListener("error", (e) => {
      logError(
        `Error: ${e.message}` + (e.filename ? ` (${e.filename}:${e.lineno}:${e.colno})` : "")
      );
    });
    window.addEventListener("unhandledrejection", (e) => {
      const reason = e.reason;
      logError(`Unhandled promise rejection: ${reason && reason.message ? reason.message : reason}`);
    });

    return logError;
  }

  // EmulatorJS catches its own network failures internally and shows a
  // generic "Network Error" status instead of throwing, so window.onerror
  // never sees it. Patch fetch() and XMLHttpRequest (EmulatorJS uses both,
  // e.g. XHR for the ROM download progress bar) to log every request's
  // outcome, so the specific URL that actually failed shows up on screen.
  // EmulatorJS probes for a localization file matching the browser's exact
  // locale (e.g. en-GB.json) and silently falls back to its default text
  // when that 404s - real behavior, not something worth alarming over.
  function isIgnorableRequest(url) {
    return typeof url === "string" && url.includes("/localization/");
  }

  function instrumentNetwork(logError) {
    if (window.fetch) {
      const origFetch = window.fetch.bind(window);
      window.fetch = function (input, init) {
        const url = typeof input === "string" ? input : input && input.url;
        return origFetch(input, init).then(
          (resp) => {
            if (!resp.ok && !isIgnorableRequest(url)) {
              resp
                .clone()
                .text()
                .then((body) => logError(`fetch ${url} -> HTTP ${resp.status}: ${body.slice(0, 200)}`))
                .catch(() => logError(`fetch ${url} -> HTTP ${resp.status}`));
            }
            return resp;
          },
          (err) => {
            logError(`fetch ${url} -> failed: ${err.message}`);
            throw err;
          }
        );
      };
    }

    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__logUrl = url;
      this.addEventListener("error", () => {
        if (!isIgnorableRequest(this.__logUrl)) logError(`XHR ${this.__logUrl} -> network error`);
      });
      this.addEventListener("load", function () {
        if ((this.status === 0 || this.status >= 400) && !isIgnorableRequest(this.__logUrl)) {
          let body = "";
          try {
            if (this.response instanceof ArrayBuffer) {
              body = new TextDecoder().decode(this.response);
            } else {
              body = this.responseText || "";
            }
          } catch (_) {
            /* responseType isn't text/arraybuffer - body unavailable, that's fine */
          }
          logError(`XHR ${this.__logUrl} -> HTTP ${this.status}${body ? `: ${body.slice(0, 200)}` : ""}`);
        }
      });
      return origOpen.call(this, method, url, ...rest);
    };
  }

  async function fetchJson(url) {
    const resp = await fetch(url);
    if (!resp.ok) {
      const body = await resp.json().catch(() => ({}));
      throw new Error(body.detail || resp.statusText);
    }
    return resp.json();
  }

  // ---------------- Saving ----------------

  const AUTOSAVE_MS = 30000;
  const SAVE_TIMEOUT_MS = 3000;

  // Writes the in-game (battery) save and waits until the browser has stored it.
  function persistSave() {
    const emulator = window.EJS_emulator;
    if (!emulator || !emulator.started || !emulator.gameManager) return Promise.resolve();
    return new Promise((resolve) => {
      setTimeout(resolve, SAVE_TIMEOUT_MS); // never trap the player in the game
      try {
        emulator.gameManager.saveSaveFiles();
        emulator.gameManager.FS.syncfs(false, (err) => {
          if (err) console.warn("Could not store the save", err);
          resolve();
        });
      } catch (e) {
        console.warn("Could not write the save", e);
        resolve();
      }
    });
  }

  function initSaving() {
    setInterval(persistSave, AUTOSAVE_MS);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) persistSave();
    });
    // EmulatorJS rewrites the save while the page unloads, which gets cut off
    // half way and can erase the stored one. It skips that when not "started".
    // Registered before EmulatorJS loads, so this runs first.
    window.addEventListener("beforeunload", () => {
      if (window.EJS_emulator) window.EJS_emulator.started = false;
    });
  }

  // ---------------- Exit ----------------

  const EXIT_HOLD_MS = 800; // long enough that games using Select+Start don't trip it

  let exiting = false;

  async function exitGame() {
    if (exiting) return;
    exiting = true;
    await persistSave();
    window.location.href = "/";
  }

  function initExitHotkey() {
    let escHeld = false;
    let heldSince = null;
    // Capture phase, so the emulator can't swallow the key first.
    window.addEventListener("keydown", (e) => e.key === "Escape" && (escHeld = true), true);
    window.addEventListener("keyup", (e) => e.key === "Escape" && (escHeld = false), true);
    window.addEventListener("blur", () => (escHeld = false));

    // A timer rather than requestAnimationFrame: a busy emulator can starve frames.
    setInterval(() => {
      const pads = window.RetroPads.read();
      const combo =
        document.hasFocus() &&
        window.RetroPads.pressed(pads, window.RetroPads.SELECT) &&
        window.RetroPads.pressed(pads, window.RetroPads.START);
      if (!combo && !escHeld) heldSince = null;
      else if (heldSince === null) heldSince = performance.now();
      else if (performance.now() - heldSince >= EXIT_HOLD_MS) exitGame();
    }, 50);
  }

  async function init() {
    initSaving();
    initExitHotkey();
    window.RetroPads.renumberForEmulator();
    document.getElementById("play-back").addEventListener("click", exitGame);
    const logError = initErrorLog();
    instrumentNetwork(logError);

    const hint = document.getElementById("tap-hint");
    const dismissHint = () => (hint.hidden = true);
    // Clicks inside EmulatorJS's own canvas/iframe don't bubble up to this
    // page's document, so the hint can't rely solely on that - give it its
    // own close button and an auto-hide timer as backups.
    document.addEventListener("pointerdown", dismissHint, { once: true, capture: true });
    document.getElementById("tap-hint-close").addEventListener("click", dismissHint);
    setTimeout(dismissHint, 10000);

    if (!gameId) {
      showMessage("No game specified.");
      return;
    }

    let game, platform;
    try {
      game = await fetchJson(`/api/games/${gameId}`);
      platform = await fetchJson(`/api/platforms/${game.platform_id}`);
    } catch (e) {
      showMessage(`Failed to load game: ${escapeHtml(e.message)}`);
      return;
    }

    document.getElementById("play-title").textContent = game.title;
    document.title = `${game.title} · RetroLauncher`;

    if (!platform.browser_core) {
      showMessage(
        `No browser emulator core is set for <strong>${escapeHtml(platform.name)}</strong>.<br><br>` +
          `Go to Settings → Platforms and set a "Browser Core" for this platform ` +
          `(e.g. <code>nes</code>, <code>snes</code>, <code>gba</code>, <code>genesis</code>, <code>psx</code>) ` +
          `then come back and try again.`
      );
      return;
    }

    // EmulatorJS reads the file extension out of this URL itself (not any
    // response header) to decide how to handle the ROM, so the real
    // filename - not just the game id - has to be part of the path.
    const romFilename = game.rom_path.split(/[\\/]/).pop();

    window.EJS_player = "#game";
    window.EJS_gameUrl = `/api/games/${gameId}/rom/${encodeURIComponent(romFilename)}`;
    window.EJS_core = platform.browser_core;
    window.EJS_gameName = game.title;
    window.EJS_pathtodata = EMULATORJS_DATA_URL;
    window.EJS_startOnLoaded = true;

    const script = document.createElement("script");
    script.src = EMULATORJS_DATA_URL + "loader.js";
    script.onerror = () => {
      showMessage(
        "Failed to load the in-browser emulator from cdn.emulatorjs.org. " +
          "Check that this device has internet access (only the browser needs it - not the server)."
      );
    };
    document.body.appendChild(script);
  }

  init();
})();
