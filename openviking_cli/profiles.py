# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""Installer profiles — ``openviking-server init --profile <name>``.

The interactive wizard asks a user to choose an embedding model, a VLM, a RAM
tier and a bind address. Most people setting up OpenViking behind a coding
agent have no basis for any of those answers and no wish to acquire one. A
profile answers them all from the machine's RAM and gets out of the way:

    openviking-server init --profile claude-code --yes

Profiles are thin: they pre-answer the *existing* wizard by reusing
``EMBEDDING_PRESETS`` / ``VLM_PRESETS`` / ``_get_recommended_indices`` /
``_build_ollama_config``. There is no second source of truth for model choices.

  claude-code         fully local. Ollama serves both embedding and VLM.
                      No API key, nothing leaves the machine.
  claude-code-hybrid  local embedding + a cloud VLM for better extraction.
                      Needs one API key.
  codex               same as claude-code; named for Codex users.

``--yes`` never prompts and fails with one actionable message.
``--dry-run`` prints the plan and the resulting ov.conf without writing.
"""

from __future__ import annotations

import json
import os
import shutil
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional

from openviking_cli.setup_wizard import (
    CLOUD_PROVIDERS,
    EMBEDDING_PRESETS,
    VLM_PRESETS,
    EmbeddingPreset,
    VLMPreset,
    _bold,
    _build_cloud_config,
    _build_ollama_config,
    _config_path,
    _cyan,
    _dim,
    _get_recommended_indices,
    _get_system_ram_gb,
    _green,
    _prompt_api_key,
    _prompt_confirm,
    _red,
    _workspace_path,
    _write_config,
    _yellow,
)
from openviking_cli.utils.ollama import (
    check_ollama_running,
    get_ollama_models,
    install_ollama,
    is_model_available,
    is_ollama_installed,
    ollama_pull_model,
    start_ollama,
)

_ENV_VLM_API_KEY = "OPENVIKING_VLM_API_KEY"


@dataclass
class Profile:
    name: str
    summary: str
    #: When True, the VLM also runs locally through Ollama.
    local_vlm: bool = True
    #: Label from CLOUD_PROVIDERS used for the VLM when local_vlm is False.
    cloud_vlm_provider: str = "VolcEngine (火山引擎)"
    #: Agent this profile is meant for, used only for the closing instructions.
    agent: str = "claude-code"
    aliases: list[str] = field(default_factory=list)


PROFILES: list[Profile] = [
    Profile(
        "claude-code",
        "Fully local: Ollama serves embedding + VLM. No API key, nothing leaves your machine.",
        local_vlm=True,
        agent="claude-code",
    ),
    Profile(
        "claude-code-hybrid",
        "Local embedding + a cloud VLM for higher-quality memory extraction. Needs one API key.",
        local_vlm=False,
        agent="claude-code",
    ),
    Profile(
        "codex",
        "Fully local: Ollama serves embedding + VLM. No API key, nothing leaves your machine.",
        local_vlm=True,
        agent="codex",
    ),
]


def get_profile(name: str) -> Optional[Profile]:
    for profile in PROFILES:
        if profile.name == name or name in profile.aliases:
            return profile
    return None


def profile_names() -> list[str]:
    return [p.name for p in PROFILES]


# ---------------------------------------------------------------------------
# Model selection
# ---------------------------------------------------------------------------


@dataclass
class ModelPlan:
    ram_gb: int
    embedding: EmbeddingPreset
    vlm: Optional[VLMPreset]
    #: Models that must be present in Ollama before the server is useful.
    pulls: list[str]


def plan_models(profile: Profile, ram_gb: int) -> ModelPlan:
    """Pick models from the machine's RAM — the whole point of a profile.

    Reuses the wizard's RAM tiers so a profile and a hand-run wizard recommend
    the same thing.
    """
    embed_idx, vlm_idx = _get_recommended_indices(ram_gb)
    embedding = EMBEDDING_PRESETS[embed_idx]

    if not profile.local_vlm:
        return ModelPlan(ram_gb, embedding, None, [embedding.model])

    vlm = VLM_PRESETS[vlm_idx]
    return ModelPlan(ram_gb, embedding, vlm, [embedding.model, vlm.ollama_model])


def build_config(
    profile: Profile,
    plan: ModelPlan,
    workspace: str,
    vlm_api_key: str = "",
) -> dict[str, Any]:
    """Assemble ov.conf for this profile. Always binds to localhost.

    A machine-local daemon has no reason to listen on 0.0.0.0, and binding
    wide would demand an API key the profile has no way to invent.
    """
    if profile.local_vlm:
        assert plan.vlm is not None
        config = _build_ollama_config(plan.embedding, plan.vlm, workspace)
    else:
        provider = next(p for p in CLOUD_PROVIDERS if p.label == profile.cloud_vlm_provider)
        config = _build_cloud_config(
            provider,
            embedding_api_key="",
            embedding_model=plan.embedding.model,
            embedding_dim=plan.embedding.dimension,
            vlm_model=provider.default_vlm_model,
            workspace=workspace,
            vlm_api_key=vlm_api_key,
        )
        # The embedding still runs locally through Ollama — only the VLM is cloud.
        config["embedding"]["dense"] = {
            "provider": "ollama",
            "model": plan.embedding.model,
            "api_base": "http://localhost:11434/v1",
            "dimension": plan.embedding.dimension,
            "input": "text",
        }

    config["server"] = {"host": "127.0.0.1", "port": 1933}
    return config


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------


def _redact(config: dict[str, Any]) -> dict[str, Any]:
    """Copy of the config with secrets masked, safe to print."""
    redacted = json.loads(json.dumps(config))
    for section in ("embedding", "vlm"):
        node = redacted.get(section)
        if section == "embedding":
            node = (node or {}).get("dense")
        if isinstance(node, dict) and node.get("api_key") not in (None, "", "no-key"):
            node["api_key"] = "***"
    return redacted


def _print_plan(profile: Profile, plan: ModelPlan, config_path: Path) -> None:
    print(f"\n  {_bold('OpenViking — ' + profile.name)}\n")
    print(f"  {_dim(profile.summary)}\n")
    ram = f"{plan.ram_gb} GB" if plan.ram_gb else "unknown"
    print(f"    Detected RAM   {ram}")
    print(f"    Embedding      {plan.embedding.label}  {_dim(plan.embedding.size_hint)}")
    if plan.vlm:
        print(f"    Language model {plan.vlm.label}  {_dim(plan.vlm.size_hint)}")
    else:
        print(f"    Language model {profile.cloud_vlm_provider} {_dim('(cloud)')}")
    print(f"    Server         127.0.0.1:1933 {_dim('(local only)')}")
    print(f"    Config         {config_path}")
    print(f"    Workspace      {_workspace_path()}")


def _print_next_steps(profile: Profile, service_installed: bool) -> None:
    print(f"\n  {_bold('Done.')}\n")
    if service_installed:
        print("  OpenViking is running now and will start automatically at login.")
    else:
        print(f"  Start it with {_cyan('openviking-server')} (or run the service install again).")

    if profile.agent == "claude-code":
        print(
            f"\n  {_bold('One more step — install the Claude Code plugin.')} In Claude Code, run:\n"
        )
        print(f"    {_cyan('/plugin marketplace add Castor6/openviking-plugins')}")
        print(f"    {_cyan('/plugin install claude-code-memory-plugin@openviking-plugin')}")
        print("\n  Then, in each project you want private memories for:\n")
        print(f"    {_cyan('/ov-init')}\n")
    else:
        print(f"\n  Point your agent at {_cyan('http://127.0.0.1:1933')}.\n")

    print(f"  {_dim('Check everything: openviking-server doctor')}")
    print(f"  {_dim('Service state:    openviking-server service status')}\n")


# ---------------------------------------------------------------------------
# Ollama setup
# ---------------------------------------------------------------------------


def _ensure_ollama_noninteractive(assume_yes: bool) -> tuple[bool, str]:
    """Install and start Ollama. Returns (ready, detail).

    With ``--yes`` this installs Ollama without asking, because a profile that
    stopped to ask would defeat its own purpose. Everything it does is local
    and reversible.
    """
    if is_ollama_installed():
        if check_ollama_running():
            return True, "already running"
        result = start_ollama()
        return result.success, result.message if result.success else (
            result.stderr_output or result.message
        )

    if not assume_yes and not _prompt_confirm("Ollama is required. Install it now?"):
        return False, "declined"

    print(f"  {_dim('Installing Ollama...')}")
    if not install_ollama():
        return False, "install failed"

    result = start_ollama()
    return result.success, "installed" if result.success else (
        result.stderr_output or result.message
    )


def _pull_models(models: list[str]) -> list[str]:
    """Pull any missing models. Returns the names that failed."""
    available = get_ollama_models()
    failed: list[str] = []
    for model in models:
        if is_model_available(model, available):
            print(f"    {_green('have')} {model}")
            continue
        print(f"    {_dim('pulling')} {model} {_dim('(this can take a few minutes)')}")
        if ollama_pull_model(model):
            print(f"    {_green('OK')}   {model}")
        else:
            print(f"    {_red('FAIL')} {model}")
            failed.append(model)
    return failed


# ---------------------------------------------------------------------------
# Main flow
# ---------------------------------------------------------------------------


def run_profile(
    profile: Profile,
    *,
    assume_yes: bool = False,
    dry_run: bool = False,
    skip_service: bool = False,
) -> int:
    config_path = _config_path()
    plan = plan_models(profile, _get_system_ram_gb())

    _print_plan(profile, plan, config_path)

    vlm_api_key = ""
    if not profile.local_vlm:
        vlm_api_key = os.environ.get(_ENV_VLM_API_KEY, "").strip()
        if not vlm_api_key and not dry_run:
            if assume_yes:
                print(
                    f"\n  {_red('FAIL')} The {profile.name} profile needs a cloud VLM API key.\n"
                    f"  {_dim('Set it and re-run:')} "
                    f"{_cyan(f'{_ENV_VLM_API_KEY}=<key> openviking-server init --profile {profile.name} --yes')}\n"
                    f"  {_dim('Or use the fully local profile:')} "
                    f"{_cyan('openviking-server init --profile claude-code --yes')}\n"
                )
                return 1
            vlm_api_key = _prompt_api_key(f"{profile.cloud_vlm_provider} API Key")
            if not vlm_api_key:
                print(f"\n  {_red('An API key is required for this profile.')}\n")
                return 1

    config = build_config(profile, plan, _workspace_path(), vlm_api_key)

    if dry_run:
        steps = ["ensure Ollama is installed and running"]
        steps += [f"ollama pull {model}" for model in plan.pulls]
        steps.append(
            f"back up {config_path} to .bak, then write the config below"
            if config_path.exists()
            else f"write the config below to {config_path}"
        )
        if not skip_service:
            steps.append(f"openviking-server service install {_dim('(start at login)')}")

        print(f"\n  {_bold('Planned actions')} {_dim('(nothing is being changed)')}\n")
        for number, step in enumerate(steps, start=1):
            print(f"    {number}. {step}")
        print(f"\n  {_bold('Resulting ov.conf')}\n")
        for line in json.dumps(_redact(config), indent=2).splitlines():
            print(f"    {line}")
        print()
        return 0

    if config_path.exists() and not assume_yes:
        print()
        if not _prompt_confirm(f"Overwrite {config_path}? (backed up as .bak)"):
            print("\n  Cancelled.\n")
            return 0

    # --- Ollama ---
    print(f"\n  {_bold('Local models')}")
    ready, detail = _ensure_ollama_noninteractive(assume_yes)
    if not ready:
        print(f"\n  {_red('FAIL')} Ollama is not available ({detail}).")
        print(
            f"  {_dim('Install it from https://ollama.com/download, then re-run this command.')}\n"
        )
        return 1
    print(f"    {_green('OK')}   Ollama {detail}")

    failed = _pull_models(plan.pulls)
    if failed:
        print(f"\n  {_yellow('WARN')} Could not pull: {', '.join(failed)}")
        print(
            f"  {_dim('The config is still written. Pull them later with `ollama pull <model>`.')}"
        )

    # --- Config ---
    if not _write_config(config, config_path):
        return 1
    print(f"\n  {_green('OK')}   Config written to {config_path}")

    # --- Service ---
    service_installed = False
    if skip_service:
        print(f"  {_dim('Skipped service install (--no-service).')}")
    else:
        from openviking_cli.service import install_service  # noqa: PLC0415

        service_installed = install_service() == 0

    _print_next_steps(profile, service_installed)
    return 0


def resolve_and_run(
    name: str,
    *,
    assume_yes: bool = False,
    dry_run: bool = False,
    skip_service: bool = False,
) -> int:
    profile = get_profile(name)
    if profile is None:
        print(f"\n  {_red(f'Unknown profile: {name}')}")
        print(f"  {_dim('Available: ' + ', '.join(profile_names()))}\n")
        return 2

    if not _dependencies_present():
        return 1

    return run_profile(profile, assume_yes=assume_yes, dry_run=dry_run, skip_service=skip_service)


def _dependencies_present() -> bool:
    """Fail early and specifically rather than midway through setup."""
    if sys.platform.startswith("win"):
        # Ollama runs on Windows; only the service supervisor is missing, and
        # run_profile() already degrades gracefully there.
        return True
    if shutil.which("curl") or is_ollama_installed():
        return True
    print(f"\n  {_red('FAIL')} Neither `ollama` nor `curl` was found.")
    print(f"  {_dim('Install Ollama from https://ollama.com/download, then re-run.')}\n")
    return False
