"""Closes a native emulator when Select + Start is held on a controller.

The browser can't do this: once the emulator window is in front, the launcher
page no longer has focus. XInput can be read from any process, so the server
watches the pad itself for as long as the emulator it started is running.
"""

import ctypes
import logging
import os
import subprocess
import threading
import time
from typing import Callable, Optional

logger = logging.getLogger("uvicorn.error")

HOLD_SECONDS = 1.0
POLL_SECONDS = 0.1
CLOSE_GRACE_SECONDS = 5.0

_START = 0x0010
_BACK = 0x0020  # "Select" / "View"
_EXIT_COMBO = _START | _BACK
_MAX_PADS = 4


class _XInputGamepad(ctypes.Structure):
    _fields_ = [
        ("wButtons", ctypes.c_uint16),
        ("bLeftTrigger", ctypes.c_uint8),
        ("bRightTrigger", ctypes.c_uint8),
        ("sThumbLX", ctypes.c_int16),
        ("sThumbLY", ctypes.c_int16),
        ("sThumbRX", ctypes.c_int16),
        ("sThumbRY", ctypes.c_int16),
    ]


class _XInputState(ctypes.Structure):
    _fields_ = [("dwPacketNumber", ctypes.c_uint32), ("Gamepad", _XInputGamepad)]


def _combo_reader() -> Optional[Callable[[], bool]]:
    """Returns a function reporting whether any pad holds the combo, or None
    where XInput isn't available."""
    if os.name != "nt":
        return None
    for dll in ("xinput1_4", "xinput1_3", "xinput9_1_0"):
        try:
            get_state = ctypes.WinDLL(dll).XInputGetState
            break
        except (OSError, AttributeError):
            continue
    else:
        return None

    get_state.argtypes = [ctypes.c_uint32, ctypes.POINTER(_XInputState)]
    get_state.restype = ctypes.c_uint32

    def combo_held() -> bool:
        for pad in range(_MAX_PADS):
            state = _XInputState()
            if get_state(pad, ctypes.byref(state)) == 0:
                if state.Gamepad.wButtons & _EXIT_COMBO == _EXIT_COMBO:
                    return True
        return False

    return combo_held


def _close(process: subprocess.Popen) -> None:
    # Ask first: emulators write battery saves on a normal close, and would
    # lose them if killed outright. /T includes emulators started by a wrapper.
    taskkill = ["taskkill", "/PID", str(process.pid), "/T"]
    if os.name == "nt":
        subprocess.run(taskkill, capture_output=True, check=False)
    else:
        process.terminate()
    try:
        process.wait(timeout=CLOSE_GRACE_SECONDS)
    except subprocess.TimeoutExpired:
        if os.name == "nt":
            subprocess.run([*taskkill, "/F"], capture_output=True, check=False)
        else:
            process.kill()


def _watch(process: subprocess.Popen, combo_held: Callable[[], bool]) -> None:
    held_since = None
    while process.poll() is None:
        if not combo_held():
            held_since = None
        elif held_since is None:
            held_since = time.monotonic()
        elif time.monotonic() - held_since >= HOLD_SECONDS:
            logger.info("Select+Start held - closing emulator (pid %s)", process.pid)
            _close(process)
            return
        time.sleep(POLL_SECONDS)


def watch_for_exit(process: subprocess.Popen) -> None:
    combo_held = _combo_reader()
    if combo_held:
        threading.Thread(target=_watch, args=(process, combo_held), daemon=True).start()
