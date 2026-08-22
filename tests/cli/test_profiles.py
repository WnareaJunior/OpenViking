# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Tests for ``openviking-server init --profile``.

The promise of a profile is that a user answers nothing: models are chosen from
the machine's RAM, the config is valid, and ``--yes`` either completes or fails
with something actionable. Model downloads and service registration are mocked;
what is asserted is the decision-making and the resulting ov.conf.
"""

from __future__ import annotations

import json
from pathlib import Path
from unittest.mock import patch

import pytest

from openviking_cli import profiles
from openviking_cli.setup_wizard import EMBEDDING_PRESETS, VLM_PRESETS, _parse_init_args


class TestProfileRegistry:
    def test_known_profiles_resolve(self):
        for name in ["claude-code", "claude-code-hybrid", "codex"]:
            assert profiles.get_profile(name) is not None

    def test_unknown_profile_is_none(self):
        assert profiles.get_profile("nope") is None

    def test_every_profile_has_a_summary(self):
        for profile in profiles.PROFILES:
            assert profile.summary.strip()


class TestPlanModels:
    @pytest.mark.parametrize("ram_gb", [0, 4, 8, 16, 32, 64, 128])
    def test_always_picks_real_presets(self, ram_gb: int):
        plan = profiles.plan_models(profiles.get_profile("claude-code"), ram_gb)
        assert plan.embedding in EMBEDDING_PRESETS
        assert plan.vlm in VLM_PRESETS

    def test_small_machines_get_the_small_models(self):
        plan = profiles.plan_models(profiles.get_profile("claude-code"), 8)
        assert plan.embedding.min_ram_gb <= 8
        assert plan.vlm.min_ram_gb <= 8

    def test_bigger_machines_do_not_get_smaller_models(self):
        small = profiles.plan_models(profiles.get_profile("claude-code"), 8)
        large = profiles.plan_models(profiles.get_profile("claude-code"), 64)
        assert large.vlm.min_ram_gb >= small.vlm.min_ram_gb

    def test_local_profile_pulls_both_models(self):
        plan = profiles.plan_models(profiles.get_profile("claude-code"), 16)
        assert plan.pulls == [plan.embedding.model, plan.vlm.ollama_model]

    def test_hybrid_profile_pulls_only_the_embedding(self):
        plan = profiles.plan_models(profiles.get_profile("claude-code-hybrid"), 16)
        assert plan.vlm is None
        assert plan.pulls == [plan.embedding.model]

    def test_matches_the_interactive_wizard_recommendation(self):
        # A profile and a hand-run wizard must not disagree about what is best
        # for the same machine.
        from openviking_cli.setup_wizard import _get_recommended_indices

        for ram in [4, 8, 16, 32, 64]:
            embed_idx, vlm_idx = _get_recommended_indices(ram)
            plan = profiles.plan_models(profiles.get_profile("claude-code"), ram)
            assert plan.embedding is EMBEDDING_PRESETS[embed_idx]
            assert plan.vlm is VLM_PRESETS[vlm_idx]


class TestBuildConfig:
    def _config(self, name: str, ram_gb: int = 16, key: str = "") -> dict:
        profile = profiles.get_profile(name)
        plan = profiles.plan_models(profile, ram_gb)
        return profiles.build_config(profile, plan, "/tmp/ws", key)

    def test_local_profile_is_fully_local(self):
        config = self._config("claude-code")
        assert config["embedding"]["dense"]["provider"] == "ollama"
        assert config["vlm"]["api_base"].startswith("http://localhost")
        # Nothing that looks like a real credential.
        assert config["vlm"]["api_key"] == "no-key"

    def test_hybrid_keeps_embedding_local_and_vlm_cloud(self):
        config = self._config("claude-code-hybrid", key="secret-key")
        assert config["embedding"]["dense"]["provider"] == "ollama"
        assert config["embedding"]["dense"]["api_base"].startswith("http://localhost")
        assert config["vlm"]["api_base"].startswith("https://")
        assert config["vlm"]["api_key"] == "secret-key"

    def test_never_binds_beyond_loopback(self):
        # A machine-local daemon binding 0.0.0.0 would need an API key the
        # profile cannot invent.
        for name in ["claude-code", "claude-code-hybrid", "codex"]:
            server = self._config(name, key="k")["server"]
            assert server["host"] == "127.0.0.1"
            assert "root_api_key" not in server

    def test_embedding_dimension_matches_the_chosen_model(self):
        profile = profiles.get_profile("claude-code")
        plan = profiles.plan_models(profile, 16)
        config = profiles.build_config(profile, plan, "/tmp/ws")
        assert config["embedding"]["dense"]["dimension"] == plan.embedding.dimension
        assert config["embedding"]["dense"]["model"] == plan.embedding.model

    def test_config_is_json_serialisable(self):
        json.dumps(self._config("claude-code"))

    def test_workspace_is_carried_through(self):
        profile = profiles.get_profile("claude-code")
        plan = profiles.plan_models(profile, 16)
        config = profiles.build_config(profile, plan, "/custom/ws")
        assert config["storage"]["workspace"] == "/custom/ws"


class TestRedaction:
    def test_masks_a_real_key(self):
        config = {"vlm": {"api_key": "sk-super-secret"}, "embedding": {"dense": {}}}
        assert profiles._redact(config)["vlm"]["api_key"] == "***"

    def test_leaves_the_ollama_placeholder_alone(self):
        config = {"vlm": {"api_key": "no-key"}, "embedding": {"dense": {}}}
        assert profiles._redact(config)["vlm"]["api_key"] == "no-key"

    def test_does_not_mutate_the_original(self):
        config = {"vlm": {"api_key": "sk-secret"}, "embedding": {"dense": {}}}
        profiles._redact(config)
        assert config["vlm"]["api_key"] == "sk-secret"


class TestDryRun:
    def _run(self, name: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        return profiles.run_profile(profiles.get_profile(name), assume_yes=True, dry_run=True)

    def test_writes_nothing(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys):
        assert self._run("claude-code", tmp_path, monkeypatch) == 0
        assert not (tmp_path / "ov.conf").exists()

    def test_prints_a_usable_config(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys):
        self._run("claude-code", tmp_path, monkeypatch)
        out = capsys.readouterr().out
        assert "Planned actions" in out
        assert "ollama pull" in out
        assert '"provider": "ollama"' in out

    def test_touches_no_network_or_subprocess(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ):
        with (
            patch("openviking_cli.profiles.install_ollama") as install,
            patch("openviking_cli.profiles.ollama_pull_model") as pull,
        ):
            self._run("claude-code", tmp_path, monkeypatch)
        install.assert_not_called()
        pull.assert_not_called()

    def test_hybrid_dry_run_needs_no_api_key(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.delenv("OPENVIKING_VLM_API_KEY", raising=False)
        assert self._run("claude-code-hybrid", tmp_path, monkeypatch) == 0

    def test_steps_are_numbered_sequentially(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
    ):
        self._run("claude-code", tmp_path, monkeypatch)
        numbers = [
            int(line.strip().split(".", 1)[0])
            for line in capsys.readouterr().out.splitlines()
            if line.strip()[:1].isdigit() and ". " in line
        ]
        assert numbers == list(range(1, len(numbers) + 1))


class TestYesMode:
    def test_hybrid_without_a_key_fails_with_an_actionable_message(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
    ):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        monkeypatch.delenv("OPENVIKING_VLM_API_KEY", raising=False)

        code = profiles.run_profile(
            profiles.get_profile("claude-code-hybrid"), assume_yes=True, dry_run=False
        )
        out = capsys.readouterr().out

        assert code == 1
        assert "OPENVIKING_VLM_API_KEY" in out
        assert "--profile claude-code" in out  # points at the no-key alternative
        assert not (tmp_path / "ov.conf").exists()

    def test_hybrid_reads_the_key_from_the_environment(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        monkeypatch.setenv("OPENVIKING_VLM_API_KEY", "sk-from-env")

        with (
            patch(
                "openviking_cli.profiles._ensure_ollama_noninteractive",
                return_value=(True, "running"),
            ),
            patch("openviking_cli.profiles._pull_models", return_value=[]),
            patch("openviking_cli.service.install_service", return_value=0),
        ):
            code = profiles.run_profile(profiles.get_profile("claude-code-hybrid"), assume_yes=True)

        assert code == 0
        written = json.loads((tmp_path / "ov.conf").read_text())
        assert written["vlm"]["api_key"] == "sk-from-env"

    def test_never_prompts(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        (tmp_path / "ov.conf").write_text("{}")  # would trigger an overwrite prompt

        with (
            patch(
                "openviking_cli.profiles._ensure_ollama_noninteractive",
                return_value=(True, "running"),
            ),
            patch("openviking_cli.profiles._pull_models", return_value=[]),
            patch("openviking_cli.service.install_service", return_value=0),
            patch("openviking_cli.profiles._prompt_confirm") as confirm,
            patch("openviking_cli.profiles._prompt_api_key") as api_key,
        ):
            assert profiles.run_profile(profiles.get_profile("claude-code"), assume_yes=True) == 0

        confirm.assert_not_called()
        api_key.assert_not_called()

    def test_fails_when_ollama_cannot_be_set_up(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
    ):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        with patch(
            "openviking_cli.profiles._ensure_ollama_noninteractive",
            return_value=(False, "install failed"),
        ):
            code = profiles.run_profile(profiles.get_profile("claude-code"), assume_yes=True)

        assert code == 1
        assert "ollama.com/download" in capsys.readouterr().out
        assert not (tmp_path / "ov.conf").exists()

    def test_a_failed_model_pull_still_writes_the_config(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
    ):
        # A pull can fail on a flaky network; the user should not have to redo
        # the whole setup for that.
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        with (
            patch(
                "openviking_cli.profiles._ensure_ollama_noninteractive",
                return_value=(True, "running"),
            ),
            patch("openviking_cli.profiles._pull_models", return_value=["qwen3.5:4b"]),
            patch("openviking_cli.service.install_service", return_value=0),
        ):
            code = profiles.run_profile(profiles.get_profile("claude-code"), assume_yes=True)

        assert code == 0
        assert (tmp_path / "ov.conf").exists()
        assert "ollama pull" in capsys.readouterr().out

    def test_no_service_skips_registration(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        with (
            patch(
                "openviking_cli.profiles._ensure_ollama_noninteractive",
                return_value=(True, "running"),
            ),
            patch("openviking_cli.profiles._pull_models", return_value=[]),
            patch("openviking_cli.service.install_service", return_value=0) as install,
        ):
            profiles.run_profile(
                profiles.get_profile("claude-code"), assume_yes=True, skip_service=True
            )
        install.assert_not_called()

    def test_installs_the_service_by_default(self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        with (
            patch(
                "openviking_cli.profiles._ensure_ollama_noninteractive",
                return_value=(True, "running"),
            ),
            patch("openviking_cli.profiles._pull_models", return_value=[]),
            patch("openviking_cli.service.install_service", return_value=0) as install,
        ):
            profiles.run_profile(profiles.get_profile("claude-code"), assume_yes=True)
        install.assert_called_once()

    def test_tells_the_user_how_to_install_the_plugin(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
    ):
        monkeypatch.setenv("OPENVIKING_CONFIG_FILE", str(tmp_path / "ov.conf"))
        with (
            patch(
                "openviking_cli.profiles._ensure_ollama_noninteractive",
                return_value=(True, "running"),
            ),
            patch("openviking_cli.profiles._pull_models", return_value=[]),
            patch("openviking_cli.service.install_service", return_value=0),
        ):
            profiles.run_profile(profiles.get_profile("claude-code"), assume_yes=True)

        out = capsys.readouterr().out
        assert "/plugin install" in out
        assert "/ov-init" in out


class TestResolveAndRun:
    def test_unknown_profile_exits_two(self, capsys):
        assert profiles.resolve_and_run("bogus") == 2
        assert "Unknown profile" in capsys.readouterr().out

    def test_lists_the_available_profiles_on_error(self, capsys):
        profiles.resolve_and_run("bogus")
        out = capsys.readouterr().out
        for name in profiles.profile_names():
            assert name in out


class TestInitArgParsing:
    def test_bare_init_runs_the_wizard(self):
        assert _parse_init_args([])["profile"] is None

    @pytest.mark.parametrize("argv", [["--profile", "claude-code"], ["--profile=claude-code"]])
    def test_profile_forms(self, argv):
        assert _parse_init_args(argv)["profile"] == "claude-code"

    def test_flags(self):
        parsed = _parse_init_args(["--profile", "codex", "--yes", "--dry-run", "--no-service"])
        assert parsed["profile"] == "codex"
        assert parsed["yes"] and parsed["dry_run"] and parsed["no_service"]

    def test_short_yes(self):
        assert _parse_init_args(["-y"])["yes"] is True

    @pytest.mark.parametrize(
        "argv",
        [
            ["--config", "/tmp/x.conf", "--profile", "claude-code"],
            ["--config=/tmp/x.conf", "--profile", "claude-code"],
            ["--profile", "claude-code", "--config", "/tmp/x.conf"],
        ],
    )
    def test_config_flag_does_not_swallow_the_profile(self, argv):
        # server_bootstrap already consumed --config; its value must not be
        # read as the profile name.
        assert _parse_init_args(argv)["profile"] == "claude-code"

    def test_profile_with_no_value(self):
        assert _parse_init_args(["--profile"])["profile"] == ""
