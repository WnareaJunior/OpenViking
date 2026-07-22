# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""openviking-server service - register the server as an always-on user service.

Subcommands:
    openviking-server service install     Register + start the user service
    openviking-server service uninstall   Stop + remove the user service
    openviking-server service status      Report registration/running state

macOS uses a launchd agent (~/Library/LaunchAgents/ai.openviking.server.plist,
RunAtLoad + KeepAlive); Linux uses a systemd user unit
(~/.config/systemd/user/openviking-server.service, Restart=on-failure).
Windows prints manual instructions and exits 0.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

LAUNCHD_LABEL = "ai.openviking.server"
SYSTEMD_UNIT_NAME = "openviking-server.service"

# ANSI helpers (disabled when stdout is not a terminal)
_USE_COLOR = hasattr(sys.stdout, "isatty") and sys.stdout.isatty()


def _green(text: str) -> str:
    return f"\033[32m{text}\033[0m" if _USE_COLOR else text


def _red(text: str) -> str:
    return f"\033[31m{text}\033[0m" if _USE_COLOR else text


def _yellow(text: str) -> str:
    return f"\033[33m{text}\033[0m" if _USE_COLOR else text


def _dim(text: str) -> str:
    return f"\033[2m{text}\033[0m" if _USE_COLOR else text


# ---------------------------------------------------------------------------
# Paths + command resolution
# ---------------------------------------------------------------------------


def launchd_plist_path() -> Path:
    return Path.home() / "Library" / "LaunchAgents" / f"{LAUNCHD_LABEL}.plist"


def systemd_unit_path() -> Path:
    return Path.home() / ".config" / "systemd" / "user" / SYSTEMD_UNIT_NAME


def _log_dir() -> Path:
    return Path.home() / ".openviking" / "logs"


def server_program_args() -> list[str]:
    """Absolute command used by the service manager to start the server.

    Prefers the installed ``openviking-server`` entry point; falls back to
    ``<python> -m openviking_cli.server_bootstrap`` so a source checkout can
    still register a service.
    """
    exe = shutil.which("openviking-server")
    if exe:
        return [str(Path(exe).resolve())]
    return [sys.executable, "-m", "openviking_cli.server_bootstrap"]


# ---------------------------------------------------------------------------
# Unit-file generation (pure — covered by golden-file tests)
# ---------------------------------------------------------------------------


def build_launchd_plist(program_args: list[str], log_dir: str) -> str:
    args_xml = "\n".join(f"        <string>{arg}</string>" for arg in program_args)
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>{LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
{args_xml}
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>{log_dir}/server-stdout.log</string>
    <key>StandardErrorPath</key>
    <string>{log_dir}/server-stderr.log</string>
</dict>
</plist>
"""


def build_systemd_unit(program_args: list[str]) -> str:
    exec_start = " ".join(program_args)
    return f"""[Unit]
Description=OpenViking memory server
After=network.target

[Service]
Type=simple
ExecStart={exec_start}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
"""


# ---------------------------------------------------------------------------
# Status parsing (pure — covered by tests)
# ---------------------------------------------------------------------------


def parse_launchctl_list_output(output: str) -> tuple[bool, int | None]:
    """Parse ``launchctl list <label>`` output → (registered, pid).

    The output is a plist-ish dict; a numeric ``"PID" = <n>;`` line means the
    job is currently running.
    """
    if not output.strip():
        return False, None
    for line in output.splitlines():
        line = line.strip().rstrip(";")
        if line.startswith('"PID"'):
            _, _, value = line.partition("=")
            try:
                return True, int(value.strip())
            except ValueError:
                return True, None
    return True, None


def parse_systemctl_is_active(output: str) -> bool:
    return output.strip() == "active"


# ---------------------------------------------------------------------------
# Platform backends
# ---------------------------------------------------------------------------


def _run(cmd: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, check=False)


def _install_macos() -> int:
    plist_path = launchd_plist_path()
    log_dir = _log_dir()
    log_dir.mkdir(parents=True, exist_ok=True)
    plist_path.parent.mkdir(parents=True, exist_ok=True)

    args = server_program_args()
    plist_path.write_text(build_launchd_plist(args, str(log_dir)), encoding="utf-8")
    print(f"  Wrote {plist_path}")

    uid = os.getuid()
    # `bootout` first so re-install picks up a changed plist; ignore failures
    # (job may simply not be loaded yet).
    _run(["launchctl", "bootout", f"gui/{uid}/{LAUNCHD_LABEL}"])
    result = _run(["launchctl", "bootstrap", f"gui/{uid}", str(plist_path)])
    if result.returncode != 0:
        # Older macOS fallback
        result = _run(["launchctl", "load", "-w", str(plist_path)])
    if result.returncode != 0:
        print(f"  {_red('Failed to load launchd agent:')} {result.stderr.strip()}")
        return 1

    print(f"  {_green('OK')} launchd agent registered ({LAUNCHD_LABEL})")
    print(f"  {_dim('The server now starts at login and restarts if it exits.')}")
    return 0


def _uninstall_macos() -> int:
    plist_path = launchd_plist_path()
    uid = os.getuid()
    result = _run(["launchctl", "bootout", f"gui/{uid}/{LAUNCHD_LABEL}"])
    if result.returncode != 0:
        _run(["launchctl", "unload", "-w", str(plist_path)])
    if plist_path.exists():
        plist_path.unlink()
        print(f"  Removed {plist_path}")
    print(f"  {_green('OK')} launchd agent unregistered")
    return 0


def _status_macos() -> int:
    plist_path = launchd_plist_path()
    registered_on_disk = plist_path.exists()
    result = _run(["launchctl", "list", LAUNCHD_LABEL])
    loaded, pid = (
        parse_launchctl_list_output(result.stdout) if result.returncode == 0 else (False, None)
    )

    print(f"  Plist:      {plist_path if registered_on_disk else _dim('not installed')}")
    if not registered_on_disk and not loaded:
        print(f"  Status:     {_yellow('not registered')}")
        print(f"  {_dim('Register with: openviking-server service install')}")
        return 1
    if pid is not None:
        print(f"  Status:     {_green('running')} (pid {pid})")
        return 0
    print(f"  Status:     {_yellow('registered but not running')}")
    return 1


def _install_linux() -> int:
    unit_path = systemd_unit_path()
    unit_path.parent.mkdir(parents=True, exist_ok=True)
    unit_path.write_text(build_systemd_unit(server_program_args()), encoding="utf-8")
    print(f"  Wrote {unit_path}")

    for cmd in (
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "--now", SYSTEMD_UNIT_NAME],
    ):
        result = _run(cmd)
        if result.returncode != 0:
            print(f"  {_red('Failed:')} {' '.join(cmd)}: {result.stderr.strip()}")
            return 1

    print(f"  {_green('OK')} systemd user service enabled ({SYSTEMD_UNIT_NAME})")
    print(f"  {_dim('Tip: run `loginctl enable-linger` to keep it alive when logged out.')}")
    return 0


def _uninstall_linux() -> int:
    unit_path = systemd_unit_path()
    _run(["systemctl", "--user", "disable", "--now", SYSTEMD_UNIT_NAME])
    if unit_path.exists():
        unit_path.unlink()
        print(f"  Removed {unit_path}")
    _run(["systemctl", "--user", "daemon-reload"])
    print(f"  {_green('OK')} systemd user service removed")
    return 0


def _status_linux() -> int:
    unit_path = systemd_unit_path()
    registered = unit_path.exists()
    result = _run(["systemctl", "--user", "is-active", SYSTEMD_UNIT_NAME])
    active = parse_systemctl_is_active(result.stdout)

    print(f"  Unit:       {unit_path if registered else _dim('not installed')}")
    if not registered:
        print(f"  Status:     {_yellow('not registered')}")
        print(f"  {_dim('Register with: openviking-server service install')}")
        return 1
    if active:
        print(f"  Status:     {_green('running')}")
        return 0
    print(f"  Status:     {_yellow('registered but not running')}")
    return 1


_WINDOWS_INSTRUCTIONS = """  Automatic service registration is not supported on Windows yet.

  To start the server manually:
      openviking-server

  To start it at login, create a scheduled task:
      schtasks /Create /SC ONLOGON /TN OpenVikingServer /TR openviking-server
"""


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

_USAGE = "usage: openviking-server service {install|uninstall|status}"


def main(argv: list[str] | None = None) -> int:
    argv = sys.argv[2:] if argv is None else argv
    if len(argv) != 1 or argv[0] not in ("install", "uninstall", "status"):
        print(_USAGE, file=sys.stderr)
        return 2
    action = argv[0]

    print()
    if sys.platform == "darwin":
        backend = {"install": _install_macos, "uninstall": _uninstall_macos, "status": _status_macos}
    elif sys.platform.startswith("linux"):
        backend = {"install": _install_linux, "uninstall": _uninstall_linux, "status": _status_linux}
    else:
        print(_WINDOWS_INSTRUCTIONS)
        return 0

    code = backend[action]()
    print()
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
