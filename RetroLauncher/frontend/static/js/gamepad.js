// Spatial (grid-aware) focus navigation shared by keyboard and gamepad input,
// plus a Gamepad API poll loop that drives the same navigation functions.
(function () {
  const FOCUSABLE_SELECTOR = ".card, .nav-item, .btn, input, select, [data-nav]";
  const FOCUS_CLASS = "gamepad-focus";

  function isVisible(el) {
    return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
  }

  function getScope() {
    const modal = document.getElementById("modal-backdrop");
    if (modal && !modal.hidden) return modal;
    return document;
  }

  function getFocusable() {
    const scope = getScope();
    return Array.from(scope.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
      (el) => isVisible(el) && !el.disabled
    );
  }

  function setFocus(el) {
    document
      .querySelectorAll("." + FOCUS_CLASS)
      .forEach((e) => e.classList.remove(FOCUS_CLASS));
    if (!el) return;
    el.classList.add(FOCUS_CLASS);
    el.focus({ preventScroll: false });
    if (el.scrollIntoView) el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }

  function currentFocused() {
    const scope = getScope();
    const active = document.activeElement;
    if (active && scope.contains(active) && active.matches(FOCUSABLE_SELECTOR)) {
      return active;
    }
    return null;
  }

  // Direction: "up" | "down" | "left" | "right"
  function moveFocus(direction) {
    const items = getFocusable();
    if (items.length === 0) return;

    const current = currentFocused() || items[0];
    if (!currentFocused()) {
      setFocus(current);
      return;
    }

    const from = current.getBoundingClientRect();
    const fromCenter = { x: from.left + from.width / 2, y: from.top + from.height / 2 };

    let best = null;
    let bestScore = Infinity;

    const vertical = direction === "up" || direction === "down";
    const sidebar = current.closest(".sidebar");

    for (const el of items) {
      if (el === current) continue;
      // Up/down stays within the sidebar or the page; left/right crosses over
      // (the sidebar is a single column, so sideways always leaves it).
      const sameSide = el.closest(".sidebar") === sidebar;
      if (vertical ? !sameSide : sidebar && sameSide) continue;
      const rect = el.getBoundingClientRect();
      const center = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      const dx = center.x - fromCenter.x;
      const dy = center.y - fromCenter.y;

      let primary, perpendicular, aligned;
      if (direction === "up") {
        aligned = dy < -1;
        primary = -dy;
        perpendicular = Math.abs(dx);
      } else if (direction === "down") {
        aligned = dy > 1;
        primary = dy;
        perpendicular = Math.abs(dx);
      } else if (direction === "left") {
        aligned = dx < -1;
        primary = -dx;
        perpendicular = Math.abs(dy);
      } else {
        aligned = dx > 1;
        primary = dx;
        perpendicular = Math.abs(dy);
      }

      if (!aligned) continue;

      // Favor items close in the travel direction, penalize sideways drift.
      const score = primary + perpendicular * 2;
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }

    if (best) setFocus(best);
  }

  function activate() {
    const el = currentFocused();
    if (!el) return;
    if (el.tagName === "SELECT") {
      // Scripts can't open a dropdown from a controller press - step through it.
      el.selectedIndex = (el.selectedIndex + 1) % el.options.length;
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    el.click();
  }

  function ensureInitialFocus() {
    if (!currentFocused()) {
      const items = getFocusable();
      if (items.length) setFocus(items[0]);
    }
  }

  const RetroNav = {
    moveFocus,
    activate,
    setFocus,
    getFocusable,
    ensureInitialFocus,
    onBack: null, // app.js assigns a handler (e.g. close modal)
    paused: false, // set while Settings is listening for button presses
    onCycle: null, // called with -1/1 for the left/right shoulder buttons
  };
  window.RetroNav = RetroNav;

  // ---------------- Keyboard fallback (also drives spatial nav) ----------------

  document.addEventListener("keydown", (e) => {
    const tag = (document.activeElement && document.activeElement.tagName) || "";
    const typing = tag === "INPUT" || tag === "TEXTAREA";

    if (e.key === "/" && !typing) {
      const search = document.getElementById("search");
      if (search) {
        e.preventDefault();
        search.focus();
      }
      return;
    }

    if (typing && e.key !== "Escape") return;

    switch (e.key) {
      case "ArrowUp":
        e.preventDefault();
        moveFocus("up");
        break;
      case "ArrowDown":
        e.preventDefault();
        moveFocus("down");
        break;
      case "ArrowLeft":
        e.preventDefault();
        moveFocus("left");
        break;
      case "ArrowRight":
        e.preventDefault();
        moveFocus("right");
        break;
      case "Enter":
        // Otherwise the browser also clicks a focused button: two clicks.
        e.preventDefault();
        activate();
        break;
      case "Escape":
        if (RetroNav.onBack) RetroNav.onBack();
        break;
    }
  });

  // ---------------- Gamepad API poll loop ----------------

  const REPEAT_DELAY_MS = 380; // delay before a held direction starts repeating
  const REPEAT_RATE_MS = 150;
  const CARRY_OVER_MS = 700;

  const Pads = window.RetroPads;
  const BUTTON_ACTIONS = [
    [Pads.A, activate],
    [Pads.B, () => RetroNav.onBack && RetroNav.onBack()],
    [Pads.LB, () => RetroNav.onCycle && RetroNav.onCycle(-1)],
    [Pads.RB, () => RetroNav.onCycle && RetroNav.onCycle(1)],
  ];

  let lastDirection = null;
  let lastDirectionAt = 0;
  let prevButtons = null; // null until the first reading
  let connected = false;
  let arrivedAt = performance.now();

  function setConnected(isConnected) {
    if (isConnected === connected) return;
    connected = isConnected;
    const dot = document.getElementById("gamepad-indicator");
    const label = document.getElementById("gamepad-status");
    if (dot) dot.classList.toggle("connected", isConnected);
    if (label) label.textContent = isConnected ? "Controller connected" : "No controller";
  }

  function pollGamepads() {
    requestAnimationFrame(pollGamepads);

    const pads = Pads.read();
    setConnected(pads.length > 0);

    // Browsers keep reporting the pad while another window (such as a native
    // emulator) is in front - playing there must not drive the launcher.
    if (!pads.length || !document.hasFocus() || RetroNav.paused) {
      if (RetroNav.paused) arrivedAt = performance.now();
      prevButtons = null;
      lastDirection = null;
      return;
    }

    const now = performance.now();
    const direction = Pads.direction(pads);
    if (!direction) {
      lastDirection = null;
    } else if (direction !== lastDirection) {
      moveFocus(direction);
      lastDirection = direction;
      lastDirectionAt = now;
    } else if (now - lastDirectionAt > REPEAT_DELAY_MS) {
      moveFocus(direction);
      lastDirectionAt = now - REPEAT_DELAY_MS + REPEAT_RATE_MS;
    }

    const buttons = BUTTON_ACTIONS.map(([button]) => Pads.pressed(pads, button));
    // A button already down just after arriving here was pressed on the previous
    // page (or in another window), so ignore it until released. Later than that
    // it's a real press: browsers hide the pad until its first button press.
    const carriedOver = now - arrivedAt < CARRY_OVER_MS;
    const before = prevButtons || (carriedOver ? buttons : []);
    prevButtons = buttons;
    BUTTON_ACTIONS.forEach(([, action], i) => {
      if (buttons[i] && !before[i]) action();
    });
  }

  window.addEventListener("focus", () => (arrivedAt = performance.now()));

  requestAnimationFrame(pollGamepads);
})();
