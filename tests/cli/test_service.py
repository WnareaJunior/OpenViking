"""Tests for openviking-server service (launchd/systemd registration)."""

from __future__ import annotations

from openviking_cli.service import (
    LAUNCHD_LABEL,
    SYSTEMD_UNIT_NAME,
    build_launchd_plist,
    build_systemd_unit,
    launchd_plist_path,
    main,
    parse_launchctl_list_output,
    parse_systemctl_is_active,
    systemd_unit_path,
)

# ---------------------------------------------------------------------------
# Unit-file generation (golden-file style)
# ---------------------------------------------------------------------------


class TestLaunchdPlist:
    def test_golden(self):
        plist = build_launchd_plist(["/usr/local/bin/openviking-server"], "/home/u/.openviking/logs")
        expected = """<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>ai.openviking.server</string>
    <key>ProgramArguments</key>
    <array>
        <string>/usr/local/bin/openviking-server</string>
    </array>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>StandardOutPath</key>
    <string>/home/u/.openviking/logs/server-stdout.log</string>
    <key>StandardErrorPath</key>
    <string>/home/u/.openviking/logs/server-stderr.log</string>
</dict>
</plist>
"""
        assert plist == expected

    def test_multiple_program_args(self):
        plist = build_launchd_plist(["/usr/bin/python3", "-m", "openviking_cli.server_bootstrap"], "/logs")
        assert "<string>/usr/bin/python3</string>" in plist
        assert "<string>-m</string>" in plist
        assert "<string>openviking_cli.server_bootstrap</string>" in plist

    def test_paths(self):
        assert launchd_plist_path().name == f"{LAUNCHD_LABEL}.plist"
        assert launchd_plist_path().parent.name == "LaunchAgents"


class TestSystemdUnit:
    def test_golden(self):
        unit = build_systemd_unit(["/usr/local/bin/openviking-server"])
        expected = """[Unit]
Description=OpenViking memory server
After=network.target

[Service]
Type=simple
ExecStart=/usr/local/bin/openviking-server
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
"""
        assert unit == expected

    def test_paths(self):
        assert systemd_unit_path().name == SYSTEMD_UNIT_NAME
        assert "systemd/user" in str(systemd_unit_path())


# ---------------------------------------------------------------------------
# Status parsing
# ---------------------------------------------------------------------------


class TestStatusParsing:
    def test_launchctl_running(self):
        output = '{\n\t"PID" = 4242;\n\t"Label" = "ai.openviking.server";\n};\n'
        registered, pid = parse_launchctl_list_output(output)
        assert registered is True
        assert pid == 4242

    def test_launchctl_registered_not_running(self):
        output = '{\n\t"Label" = "ai.openviking.server";\n\t"LastExitStatus" = 0;\n};\n'
        registered, pid = parse_launchctl_list_output(output)
        assert registered is True
        assert pid is None

    def test_launchctl_empty(self):
        assert parse_launchctl_list_output("") == (False, None)

    def test_systemctl_active(self):
        assert parse_systemctl_is_active("active\n") is True

    def test_systemctl_inactive(self):
        assert parse_systemctl_is_active("inactive\n") is False
        assert parse_systemctl_is_active("failed\n") is False


# ---------------------------------------------------------------------------
# CLI entry point
# ---------------------------------------------------------------------------


class TestMain:
    def test_rejects_unknown_action(self, capsys):
        assert main(["restart"]) == 2
        assert "usage:" in capsys.readouterr().err

    def test_rejects_missing_action(self, capsys):
        assert main([]) == 2
        assert "usage:" in capsys.readouterr().err
