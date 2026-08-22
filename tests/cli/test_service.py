# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for ``openviking-server service``.

launchd and systemd registration cannot be exercised in CI, so the parts that
*can* be pinned down are: the exact unit/plist text (both must parse as their
real formats), the supervisor status parsing, and the argument handling.
"""

from __future__ import annotations

import configparser
import json
import plistlib
from pathlib import Path
from unittest.mock import patch

import pytest

from openviking_cli import service


class TestRenderLaunchdPlist:
    def test_parses_as_a_real_plist(self):
        text = service.render_launchd_plist(
            ["/usr/local/bin/openviking-server"],
            {"PATH": "/usr/bin", "HOME": "/Users/me"},
            "/tmp/out.log",
            "/tmp/err.log",
        )
        parsed = plistlib.loads(text.encode())

        assert parsed["Label"] == service.LAUNCHD_LABEL
        assert parsed["ProgramArguments"] == ["/usr/local/bin/openviking-server"]
        assert parsed["EnvironmentVariables"]["PATH"] == "/usr/bin"
        assert parsed["StandardOutPath"] == "/tmp/out.log"
        assert parsed["StandardErrorPath"] == "/tmp/err.log"

    def test_starts_at_login_and_restarts_on_crash(self):
        parsed = plistlib.loads(service.render_launchd_plist(["/bin/x"], {}, "/o", "/e").encode())
        assert parsed["RunAtLoad"] is True
        assert parsed["KeepAlive"] is True
        # Background type keeps it out of the user's way (no Dock icon, low prio).
        assert parsed["ProcessType"] == "Background"

    def test_escapes_xml_metacharacters(self):
        parsed = plistlib.loads(
            service.render_launchd_plist(
                ["/bin/x", "--name=a&b"], {"K": "<v>"}, "/o", "/e"
            ).encode()
        )
        assert parsed["ProgramArguments"][1] == "--name=a&b"
        assert parsed["EnvironmentVariables"]["K"] == "<v>"

    def test_multi_arg_command_survives(self):
        command = ["/usr/bin/python3", "-m", "openviking_cli.server_bootstrap"]
        parsed = plistlib.loads(service.render_launchd_plist(command, {}, "/o", "/e").encode())
        assert parsed["ProgramArguments"] == command


class TestRenderSystemdUnit:
    def _parse(self, text: str) -> configparser.ConfigParser:
        parser = configparser.ConfigParser(strict=False)
        parser.read_string(text)
        return parser

    def test_parses_and_has_the_required_sections(self):
        parsed = self._parse(service.render_systemd_unit(["/usr/bin/openviking-server"], {}))
        assert parsed.sections() == ["Unit", "Service", "Install"]
        assert parsed["Service"]["ExecStart"] == "/usr/bin/openviking-server"
        assert parsed["Service"]["Restart"] == "on-failure"
        assert parsed["Install"]["WantedBy"] == "default.target"

    def test_start_limits_live_in_unit_not_service(self):
        # systemd >= 230 ignores these in [Service] and warns.
        parsed = self._parse(service.render_systemd_unit(["/bin/x"], {}))
        assert "startlimitintervalsec" in {k.lower() for k in parsed["Unit"]}
        assert "startlimitburst" in {k.lower() for k in parsed["Unit"]}
        assert "startlimitintervalsec" not in {k.lower() for k in parsed["Service"]}

    def test_environment_lines_are_quoted(self):
        text = service.render_systemd_unit(
            ["/bin/x"], {"OPENVIKING_CONFIG_FILE": "/home/me/.openviking/ov.conf"}
        )
        assert 'Environment="OPENVIKING_CONFIG_FILE=/home/me/.openviking/ov.conf"' in text

    def test_quotes_arguments_containing_spaces(self):
        text = service.render_systemd_unit(["/opt/my apps/openviking-server"], {})
        assert "ExecStart='/opt/my apps/openviking-server'" in text

    def test_environment_is_deterministic(self):
        env = {"B": "2", "A": "1", "C": "3"}
        assert service.render_systemd_unit(["/bin/x"], env) == service.render_systemd_unit(
            ["/bin/x"], dict(reversed(list(env.items())))
        )


class TestParseLaunchctlList:
    def test_running_job_reports_its_pid(self):
        output = "12345\t0\tai.openviking.server\n-\t0\tcom.apple.something\n"
        installed, running, detail = service.parse_launchctl_list(output)
        assert (installed, running) == (True, True)
        assert "12345" in detail

    def test_loaded_but_dead_job_surfaces_its_exit_status(self):
        # This is the "crashed and launchd gave up" case — do not report it as
        # simply "not installed".
        installed, running, detail = service.parse_launchctl_list("-\t78\tai.openviking.server\n")
        assert (installed, running) == (True, False)
        assert "78" in detail

    def test_absent_job(self):
        installed, running, detail = service.parse_launchctl_list("-\t0\tcom.apple.other\n")
        assert (installed, running) == (False, False)
        assert "not registered" in detail

    def test_does_not_match_a_label_that_merely_contains_ours(self):
        installed, _, _ = service.parse_launchctl_list("1\t0\tai.openviking.server.helper\n")
        assert installed is False

    def test_empty_output(self):
        assert service.parse_launchctl_list("") == (False, False, "not registered with launchd")


class TestParseSystemctlShow:
    def test_active_running(self):
        output = "LoadState=loaded\nActiveState=active\nSubState=running\nMainPID=4242\n"
        installed, running, detail = service.parse_systemctl_show(output)
        assert (installed, running) == (True, True)
        assert "4242" in detail

    def test_loaded_but_failed(self):
        output = "LoadState=loaded\nActiveState=failed\nSubState=failed\nMainPID=0\n"
        installed, running, detail = service.parse_systemctl_show(output)
        assert (installed, running) == (True, False)
        assert "failed" in detail

    def test_not_found(self):
        output = "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\n"
        installed, running, _ = service.parse_systemctl_show(output)
        assert (installed, running) == (False, False)

    def test_empty_output(self):
        installed, running, _ = service.parse_systemctl_show("")
        assert (installed, running) == (False, False)


class TestServerCommand:
    def test_prefers_the_console_script(self):
        with patch("shutil.which", return_value="/usr/local/bin/openviking-server"):
            assert service.server_command() == ["/usr/local/bin/openviking-server"]

    def test_falls_back_to_the_interpreter(self):
        with patch("shutil.which", return_value=None):
            command = service.server_command()
        assert command[1:] == ["-m", "openviking_cli.server_bootstrap"]
        assert Path(command[0]).name.startswith("python")

    def test_command_is_absolute(self):
        # Supervisors run with a minimal PATH; a bare name would not resolve.
        with patch("shutil.which", return_value=None):
            assert Path(service.server_command()[0]).is_absolute()


class TestServiceEnvironment:
    def test_carries_the_config_path(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        conf = tmp_path / "ov.conf"
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(conf))
        assert service.service_environment()["OPENVIKING_CONFIG_FILE"] == str(conf)

    def test_path_includes_homebrew_so_ollama_resolves(self):
        # launchd's default PATH has no Homebrew, and the server shells out to
        # ollama for local embedding.
        assert "/opt/homebrew/bin" in service.service_environment()["PATH"]

    def test_path_has_no_duplicates(self):
        entries = service.service_environment()["PATH"].split(":")
        assert len(entries) == len(set(entries))


class TestBaseUrlFromConfig:
    def test_reads_host_and_port(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        conf = tmp_path / "ov.conf"
        conf.write_text(json.dumps({"server": {"host": "127.0.0.1", "port": 9999}}))
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(conf))
        assert service._base_url_from_config() == "http://127.0.0.1:9999"

    def test_rewrites_wildcard_bind_to_loopback(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ):
        conf = tmp_path / "ov.conf"
        conf.write_text(json.dumps({"server": {"host": "0.0.0.0", "port": 1933}}))
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(conf))
        assert service._base_url_from_config() == "http://127.0.0.1:1933"

    def test_defaults_when_the_server_section_is_absent(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ):
        conf = tmp_path / "ov.conf"
        conf.write_text(json.dumps({}))
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(conf))
        assert service._base_url_from_config() == "http://127.0.0.1:1933"

    def test_none_when_unreadable(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "missing.conf"))
        assert service._base_url_from_config() is None


class TestInstallRefusesWithoutConfig:
    def test_tells_the_user_to_run_init_first(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
    ):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "nope.conf"))
        assert service.install_service() == 1
        assert "openviking-server init" in capsys.readouterr().out


class TestArgumentHandling:
    def test_defaults_to_status(self):
        with patch("openviking_cli.service.print_status", return_value=0) as status:
            assert service.main([]) == 0
        status.assert_called_once()

    @pytest.mark.parametrize("args", [["--config", "/tmp/x.conf"], ["--config=/tmp/x.conf"]])
    def test_config_flag_is_not_mistaken_for_a_command(self, args):
        # server_bootstrap already consumed --config into the environment.
        with patch("openviking_cli.service.print_status", return_value=0) as status:
            assert service.main(args) == 0
        status.assert_called_once()

    def test_config_value_is_not_mistaken_for_a_command(self):
        with patch("openviking_cli.service.print_status", return_value=0):
            assert service.main(["--config", "/tmp/x.conf"]) == 0

    def test_unknown_command_exits_two(self, capsys):
        assert service.main(["frobnicate"]) == 2
        assert "Unknown service command" in capsys.readouterr().out

    def test_help(self, capsys):
        assert service.main(["--help"]) == 0
        assert "install" in capsys.readouterr().out

    @pytest.mark.parametrize(
        "command,target",
        [
            ("install", "install_service"),
            ("uninstall", "uninstall_service"),
            ("status", "print_status"),
        ],
    )
    def test_dispatch(self, command, target):
        with patch(f"openviking_cli.service.{target}", return_value=0) as fn:
            assert service.main([command]) == 0
        fn.assert_called_once()


class TestProbeHealth:
    def test_false_when_nothing_is_listening(self):
        # Port 1 is reserved and never has a listener.
        assert service.probe_health("http://127.0.0.1:1", timeout=0.5) is False
