"""Tests for openviking-server init --profile (non-interactive installer profiles)."""

from __future__ import annotations

from unittest.mock import patch

import pytest

from openviking_cli.profiles import (
    PROFILE_NAMES,
    build_profile_config,
    run_profile,
    select_profile_embedding,
    select_profile_vlm,
)

# ---------------------------------------------------------------------------
# Model selection — the claude-code profiles must not default to a
# Chinese-optimized embedding model at any RAM tier.
# ---------------------------------------------------------------------------


class TestModelSelection:
    @pytest.mark.parametrize("ram_gb", [4, 8, 12, 16, 32, 64, 128, 0])
    def test_embedding_default_is_never_qwen(self, ram_gb):
        preset = select_profile_embedding(ram_gb)
        assert "qwen" not in preset.model.lower()
        assert "bge" not in preset.model.lower()

    def test_small_ram_gets_embeddinggemma(self):
        assert select_profile_embedding(8).model == "embeddinggemma:300m"
        assert select_profile_embedding(4).model == "embeddinggemma:300m"

    def test_larger_ram_gets_arctic_embed(self):
        for ram in (16, 32, 64):
            assert select_profile_embedding(ram).model == "snowflake-arctic-embed2"

    def test_unknown_ram_falls_back_to_arctic(self):
        # RAM detection failure reports 0 — pick the larger default rather than crash.
        assert select_profile_embedding(0).model == "snowflake-arctic-embed2"

    def test_vlm_follows_wizard_ram_tiers(self):
        assert select_profile_vlm(8).ollama_model == "qwen3.5:2b"
        assert select_profile_vlm(32).ollama_model == "qwen3.5:9b"


# ---------------------------------------------------------------------------
# Config building
# ---------------------------------------------------------------------------


class TestBuildProfileConfig:
    def test_claude_code_fully_local(self):
        embedding = select_profile_embedding(16)
        vlm = select_profile_vlm(16)
        config = build_profile_config("claude-code", embedding, vlm, "/tmp/ws")

        dense = config["embedding"]["dense"]
        assert dense["provider"] == "ollama"
        assert dense["model"] == embedding.model
        assert dense["dimension"] == embedding.dimension
        assert config["vlm"]["provider"] == "litellm"
        assert config["vlm"]["model"] == f"ollama/{vlm.ollama_model}"
        assert config["server"] == {"host": "127.0.0.1"}
        assert config["storage"]["workspace"] == "/tmp/ws"

    def test_hybrid_uses_cloud_vlm_and_local_embedding(self):
        embedding = select_profile_embedding(16)
        config = build_profile_config(
            "claude-code-hybrid", embedding, None, "/tmp/ws", "openai", "sk-test"
        )
        assert config["embedding"]["dense"]["provider"] == "ollama"
        assert config["vlm"]["provider"] == "openai"
        assert config["vlm"]["api_key"] == "sk-test"
        assert config["vlm"]["api_base"] == "https://api.openai.com/v1"


# ---------------------------------------------------------------------------
# run_profile CLI behavior
# ---------------------------------------------------------------------------


class TestRunProfile:
    def test_dry_run_writes_nothing(self, capsys):
        with (
            patch("openviking_cli.profiles._get_system_ram_gb", return_value=16),
            patch("openviking_cli.profiles._write_config") as write,
            patch("openviking_cli.profiles.is_ollama_installed") as installed,
        ):
            code = run_profile(["--profile", "claude-code", "--dry-run"])
        assert code == 0
        write.assert_not_called()
        installed.assert_not_called()
        out = capsys.readouterr().out
        assert "snowflake-arctic-embed2" in out
        assert "Dry run" in out

    def test_hybrid_dry_run_needs_no_key(self, capsys):
        with patch("openviking_cli.profiles._get_system_ram_gb", return_value=16):
            code = run_profile(["--profile", "claude-code-hybrid", "--dry-run"])
        assert code == 0
        assert "<your-vlm-api-key>" in capsys.readouterr().out

    def test_hybrid_yes_without_key_fails_hard(self, capsys):
        with patch("openviking_cli.profiles._get_system_ram_gb", return_value=16):
            code = run_profile(["--profile", "claude-code-hybrid", "--yes"])
        assert code == 1
        assert "--vlm-api-key" in capsys.readouterr().err

    def test_unknown_embedding_override_fails_with_known_list(self, capsys):
        with patch("openviking_cli.profiles._get_system_ram_gb", return_value=16):
            code = run_profile(["--profile", "claude-code", "--embedding", "not-a-model"])
        assert code == 1
        assert "embeddinggemma:300m" in capsys.readouterr().err

    def test_embedding_override_accepted(self, capsys):
        with patch("openviking_cli.profiles._get_system_ram_gb", return_value=16):
            code = run_profile(
                ["--profile", "claude-code", "--embedding", "embeddinggemma:300m", "--dry-run"]
            )
        assert code == 0
        assert "embeddinggemma:300m" in capsys.readouterr().out

    def test_unknown_profile_rejected(self):
        with pytest.raises(SystemExit):
            run_profile(["--profile", "nope", "--dry-run"])

    def test_yes_run_fails_actionably_when_ollama_missing(self, capsys):
        with (
            patch("openviking_cli.profiles._get_system_ram_gb", return_value=16),
            patch("openviking_cli.profiles.is_ollama_installed", return_value=False),
            patch("openviking_cli.profiles.install_ollama", return_value=False),
            patch("openviking_cli.profiles._write_config") as write,
        ):
            code = run_profile(["--profile", "claude-code", "--yes"])
        assert code == 1
        write.assert_not_called()
        assert "ollama.com" in capsys.readouterr().err

    def test_profile_names_stable(self):
        assert PROFILE_NAMES == ("claude-code", "claude-code-hybrid")
