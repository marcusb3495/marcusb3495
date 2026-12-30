// Reads every connected controller as one: any pad can navigate, whichever
// slot the browser gave it. Shared by the library/settings pages and play.html.
(function () {
  const AXIS_DEADZONE = 0.5;
  // Chrome reports the D-pad of controllers it has no mapping for as a single
  // "hat" axis with these resting points (anything else means centred).
  const HAT_AXIS = 9;
  const HAT_DIRECTIONS = [
    [-1, "up"],
    [-0.4286, "right"],
    [0.1429, "down"],
    [0.7143, "left"],
  ];

  const getGamepads = navigator.getGamepads
    ? navigator.getGamepads.bind(navigator)
    : () => [];

  function readAll() {
    return Array.from(getGamepads()).filter((gp) => gp && gp.connected);
  }

  function read() {
    const all = readAll();
    // Odd devices (some keyboards, wheels) also show up as gamepads, with axes
    // that never centre - ignore those whenever a recognised pad is present.
    const standard = all.filter((gp) => gp.mapping === "standard");
    return standard.length ? standard : all;
  }

  function pressed(pads, button) {
    return pads.some((gp) => gp.buttons[button] && gp.buttons[button].pressed);
  }

  function padDirection(gp) {
    const down = (b) => gp.buttons[b] && gp.buttons[b].pressed;
    if (gp.mapping === "standard") {
      if (down(12)) return "up";
      if (down(13)) return "down";
      if (down(14)) return "left";
      if (down(15)) return "right";
    } else if (gp.axes.length > HAT_AXIS) {
      const hat = HAT_DIRECTIONS.find(([v]) => Math.abs(gp.axes[HAT_AXIS] - v) < 0.05);
      if (hat) return hat[1];
    }
    const x = gp.axes[0] || 0;
    const y = gp.axes[1] || 0;
    if (Math.max(Math.abs(x), Math.abs(y)) < AXIS_DEADZONE) return null;
    if (Math.abs(y) > Math.abs(x)) return y < 0 ? "up" : "down";
    return x < 0 ? "left" : "right";
  }

  function direction(pads) {
    for (const gp of pads) {
      const d = padDirection(gp);
      if (d) return d;
    }
    return null;
  }

  // EmulatorJS assumes a pad's index equals its position in its own list, so it
  // breaks unless pads fill the browser's slots from the first one. Windows
  // often doesn't do that - hand it a gapless, renumbered list instead.
  function renumberForEmulator() {
    navigator.getGamepads = () =>
      read().map((gp, index) => ({
        index,
        id: gp.id,
        connected: true,
        mapping: gp.mapping,
        timestamp: gp.timestamp,
        axes: gp.axes,
        buttons: gp.buttons,
        vibrationActuator: gp.vibrationActuator,
      }));
  }

  // ---------------- Exit buttons ----------------
  // Kept per browser, not on the server: the same controller can report
  // different button numbers on another computer.

  const EXIT_KEY = "retrolauncher-exit-buttons";
  const DEFAULT_EXIT = [8, 9]; // Select + Start on a recognised controller
  const BUTTON_NAMES = [
    "A", "B", "X", "Y", "LB", "RB", "LT", "RT", "Select", "Start",
    "Left stick", "Right stick", "Up", "Down", "Left", "Right", "Home",
  ];

  function heldButtons(gp) {
    return gp.buttons.flatMap((b, i) => (b.pressed || b.value > 0.5 ? [i] : []));
  }

  function exitButtons() {
    try {
      const saved = JSON.parse(localStorage.getItem(EXIT_KEY));
      if (Array.isArray(saved.buttons) && saved.buttons.length >= 2) return saved;
    } catch (_) {
      /* nothing usable saved */
    }
    return { buttons: DEFAULT_EXIT, label: "Select + Start" };
  }

  function setExitButtons(gp, buttons) {
    localStorage.setItem(EXIT_KEY, JSON.stringify({ buttons, label: describe(gp, buttons) }));
  }

  function resetExitButtons() {
    localStorage.removeItem(EXIT_KEY);
  }

  function describe(gp, buttons) {
    const name = (i) => (gp.mapping === "standard" && BUTTON_NAMES[i]) || `Button ${i + 1}`;
    return buttons.map(name).join(" + ");
  }

  // Checks every controller, including ones navigation ignores.
  function exitHeld() {
    const { buttons } = exitButtons();
    return readAll().some((gp) => {
      const held = heldButtons(gp);
      return buttons.every((b) => held.includes(b));
    });
  }

  window.RetroPads = {
    read,
    readAll,
    heldButtons,
    describe,
    exitButtons,
    setExitButtons,
    resetExitButtons,
    exitHeld,
    pressed,
    direction,
    renumberForEmulator,
    A: 0,
    B: 1,
    LB: 4,
    RB: 5,
  };
})();
