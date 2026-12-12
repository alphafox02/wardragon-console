"""BLE dongle firmware installs through the wardragon-firmware helper.

The console never flashes anything itself. It hands an uploaded package
(.wdpkg) to the root helper, which has droneid-go check it against the
dongle and, when the operator confirms, install it in a background unit.
droneid-go does every check that keeps a dongle from being damaged; this
module only moves bytes and reports.
"""
from __future__ import annotations

import json
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, BinaryIO

from .settings import Settings
from .upgrade import _read_status, _tail

HELPER = Path("/usr/local/bin/wardragon-firmware")
STATE_DIR = Path("/var/lib/wardragon-firmware")
UNIT = "wardragon-firmware.service"
MAX_PACKAGE_BYTES = 16 * 1024 * 1024
PORT_RE = re.compile(r"^/dev/[A-Za-z0-9_.-]+$")
START_COOLDOWN_SECONDS = 15.0

_lock = threading.Lock()
_last_start = 0.0


def helper_installed() -> bool:
    return HELPER.is_file()


def _not_installed() -> dict[str, Any]:
    return {
        "ok": False,
        "supported": False,
        "error": "The firmware helper is not installed. Run 'sudo packaging/install.sh' once from the console folder.",
    }


def _helper_json(args: list[str], timeout: float, data: bytes | None = None) -> dict[str, Any]:
    try:
        completed = subprocess.run(
            ["sudo", "-n", str(HELPER), *args],
            input=data,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": "The firmware helper did not respond in time."}
    except OSError as exc:
        return {"ok": False, "error": f"Could not run the firmware helper: {exc}"}
    for line in reversed(completed.stdout.decode("utf-8", "replace").splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                payload = json.loads(line)
            except ValueError:
                break
            if isinstance(payload, dict):
                return payload
    detail = completed.stderr.decode("utf-8", "replace").strip()
    return {"ok": False, "error": detail or f"firmware helper exited with status {completed.returncode}"}


def detect(settings: Settings) -> dict[str, Any]:
    if not settings.can_upgrade():
        raise PermissionError("Firmware installation is disabled for this connection.")
    if not helper_installed():
        return _not_installed()
    return _helper_json(["detect"], timeout=45)


def check_upload(settings: Settings, stream: BinaryIO, length: int, port: str) -> dict[str, Any]:
    """Passes an uploaded package to the helper, which keeps a copy and checks it."""
    if not settings.can_upgrade():
        raise PermissionError("Firmware installation is disabled for this connection.")
    if length <= 0:
        raise ValueError("The uploaded file is empty.")
    if length > MAX_PACKAGE_BYTES:
        raise ValueError("The file is too large to be a firmware package.")
    if port and not PORT_RE.match(port):
        raise ValueError("Invalid dongle port.")
    data = stream.read(length)
    if len(data) != length:
        raise ValueError("The upload was incomplete. Try again.")
    if not data.startswith(b"PK\x03\x04"):
        raise ValueError("The file is not a WarDragon package (.wdpkg).")
    if not helper_installed():
        return _not_installed()
    args = ["check", port] if port else ["check"]
    return _helper_json(args, timeout=120, data=data)


def start_install(settings: Settings, port: str) -> dict[str, Any]:
    global _last_start
    if not settings.can_upgrade():
        raise PermissionError("Firmware installation is disabled for this connection.")
    if not PORT_RE.match(port or ""):
        raise ValueError("Invalid dongle port.")
    if not helper_installed():
        return _not_installed()
    with _lock:
        now = time.monotonic()
        if now - _last_start < START_COOLDOWN_SECONDS:
            return {"ok": False, "error": "An installation was just requested. Wait a moment and try again."}
        _last_start = now
        requested_at = time.time()
        try:
            completed = subprocess.run(
                ["sudo", "-n", str(HELPER), "start", port],
                capture_output=True,
                text=True,
                timeout=20,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired) as exc:
            return {"ok": False, "error": f"Could not start the installation: {exc}"}
    if completed.returncode != 0:
        detail = completed.stderr.strip() or f"exit status {completed.returncode}"
        return {"ok": False, "error": detail}
    return {"ok": True, "port": port, "requested_at": requested_at}


def _unit_active() -> bool:
    try:
        completed = subprocess.run(
            ["systemctl", "is-active", "--quiet", UNIT],
            capture_output=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired):
        return False
    return completed.returncode == 0


def install_status() -> dict[str, Any]:
    status = _read_status(STATE_DIR / "status.json")
    running = _unit_active()
    if status and status.get("state") == "running" and not running:
        status["state"] = "interrupted"
        status["message"] = "The installation stopped before completing. Review the log, then run it again."
    return {
        "helper_installed": helper_installed(),
        "unit_active": running,
        "status": status,
        "log": _tail(STATE_DIR / "install.log"),
    }
