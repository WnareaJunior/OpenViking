# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
"""One-command installer profiles for ``openviking-server init``.

A profile is a pre-answered wizard run: it picks embedding + VLM presets from
detected RAM, writes ov.conf, registers the always-on service, and prints the
Claude Code plugin install commands. It never asks a question when ``--yes``
is passed — anything unresolvable fails hard with one actionable message.

    openviking-server init --profile claude-code --yes
    openviking-server init --profile claude-code-hybrid --vlm-api-key sk-... --yes
    openviking-server init --profile claude-code --dry-run

Unlike the interactive wizard (whose RAM tiers recommend Qwen3-Embedding),
the ``claude-code`` profiles default to English-first embedding models:
EmbeddingGemma on small machines, Snowflake Arctic Embed 2 elsewhere. Pass
``--embedding <ollama-model>`` to override.
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from openviking_cli.setup_wizard import (
    CLOUD_PROVIDERS,
    EMBEDDING_PRESETS,
    VLM_PRESETS,
    EmbeddingPreset,
    VLMPreset,
    _build_ollama_config,
    _config_path,
    _dim,
    _get_recommended_indices,
    _get_system_ram_gb,
    _green,
    _prompt_api_key,
    _red,
    _workspace_path,
    _write_config,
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

PROFILE_NAMES = ("claude-code", "claude-code-hybrid")

# Cloud VLM providers accepted by --vlm-provider for the hybrid profile,
# mapped onto the wizard's CLOUD_PROVIDERS presets by label.
_HYBRID_VLM_PROVIDERS = {
    "openai": "OpenAI",
    "volcengine": "VolcEngine (火山引擎)",
    "byteplus": "BytePlus",
}


def _find_embedding_preset(model: str) -> EmbeddingPreset | None:
    for preset in EMBEDDING_PRESETS:
        if preset.model == model:
            return preset
    return None


def _find_vlm_preset(model: str) -> VLMPreset | None:
    for preset in VLM_PRESETS:
        if preset.ollama_model == model:
            return preset
    return None


def select_profile_embedding(ram_gb: int) -> EmbeddingPreset:
    """RAM-tiered embedding default for the claude-code profiles.

    Deliberately not the interactive wizard's recommendation (Qwen3-Embedding):
    these profiles target English-first users, so they default to
    EmbeddingGemma (≤8 GB) / Snowflake Arctic Embed 2 (above).
    """
    model = "embeddinggemma:300m" if 0 < ram_gb <= 8 else "snowflake-arctic-embed2"
    preset = _find_embedding_preset(model)
    if preset is None:  # pragma: no cover — presets are defined in-repo
        raise RuntimeError(f"embedding preset missing from EMBEDDING_PRESETS: {model}")
    return preset


def select_profile_vlm(ram_gb: int) -> VLMPreset:
    """RAM-tiered local VLM for the fully-local claude-code profile."""
    _, vlm_idx = _get_recommended_indices(ram_gb)
    return VLM_PRESETS[vlm_idx]


def build_profile_config(
    profile: str,
    embedding: EmbeddingPreset,
    vlm: VLMPreset | None,
    workspace: str,
    vlm_provider_key: str = "openai",
    vlm_api_key: str | None = None,
) -> dict[str, Any]:
    """Build the ov.conf dict for a profile run."""
    if profile == "claude-code":
        assert vlm is not None
        config = _build_ollama_config(embedding, vlm, workspace)
    else:  # claude-code-hybrid: local embedding, cloud VLM
        provider_label = _HYBRID_VLM_PROVIDERS[vlm_provider_key]
        provider = next(p for p in CLOUD_PROVIDERS if p.label == provider_label)
        # Reuse the Ollama builder for the embedding half, then swap the VLM.
        config = _build_ollama_config(embedding, VLM_PRESETS[0], workspace)
        config["vlm"] = {
            "provider": provider.provider,
            "model": provider.default_vlm_model,
            "api_key": vlm_api_key or "",
            "api_base": provider.default_api_base,
            "temperature": 0.0,
            "max_retries": 2,
        }
    config["server"] = {"host": "127.0.0.1"}
    return config


def _fail(message: str) -> int:
    print(f"\n  {_red('Setup failed:')} {message}\n", file=sys.stderr)
    return 1


def _parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="openviking-server init --profile",
        add_help=True,
        description="Non-interactive installer profiles.",
    )
    parser.add_argument("--profile", required=True, choices=PROFILE_NAMES)
    parser.add_argument("--yes", action="store_true", help="never prompt; fail hard instead")
    parser.add_argument(
        "--dry-run", action="store_true", help="print planned actions and config, write nothing"
    )
    parser.add_argument("--embedding", help="override embedding preset (Ollama model name)")
    parser.add_argument("--vlm", help="override local VLM preset (Ollama model name)")
    parser.add_argument(
        "--vlm-provider",
        choices=sorted(_HYBRID_VLM_PROVIDERS),
        default="openai",
        help="cloud VLM provider for claude-code-hybrid (default: openai)",
    )
    parser.add_argument("--vlm-api-key", help="cloud VLM API key for claude-code-hybrid")
    return parser.parse_args(argv)


def run_profile(argv: list[str]) -> int:
    """Entry point for ``openviking-server init --profile ...``."""
    args = _parse_args(argv)
    profile = args.profile

    ram_gb = _get_system_ram_gb()

    # --- Resolve models ---
    if args.embedding:
        embedding = _find_embedding_preset(args.embedding)
        if embedding is None:
            known = ", ".join(p.model for p in EMBEDDING_PRESETS)
            return _fail(f"unknown --embedding '{args.embedding}'. Known presets: {known}")
    else:
        embedding = select_profile_embedding(ram_gb)

    vlm: VLMPreset | None = None
    if profile == "claude-code":
        if args.vlm:
            vlm = _find_vlm_preset(args.vlm)
            if vlm is None:
                known = ", ".join(p.ollama_model for p in VLM_PRESETS)
                return _fail(f"unknown --vlm '{args.vlm}'. Known presets: {known}")
        else:
            vlm = select_profile_vlm(ram_gb)

    # --- Hybrid API key ---
    vlm_api_key = args.vlm_api_key
    if profile == "claude-code-hybrid" and not vlm_api_key:
        if args.dry_run:
            vlm_api_key = "<your-vlm-api-key>"
        elif args.yes:
            return _fail(
                "claude-code-hybrid needs a cloud VLM key: pass --vlm-api-key <key> "
                f"(provider: {args.vlm_provider})"
            )
        else:
            vlm_api_key = _prompt_api_key(f"{_HYBRID_VLM_PROVIDERS[args.vlm_provider]} API Key")
            if not vlm_api_key:
                return _fail("no API key entered")

    config = build_profile_config(
        profile, embedding, vlm, _workspace_path(), args.vlm_provider, vlm_api_key
    )
    config_path = _config_path()

    # --- Plan ---
    models_to_pull = [embedding.model] + ([vlm.ollama_model] if vlm else [])
    print(f"\n  OpenViking installer profile: {profile}")
    if ram_gb > 0:
        print(f"  {_dim(f'Detected {ram_gb} GB RAM')}")
    print("\n  Planned actions:")
    print("    1. Ensure Ollama is installed and running")
    for i, model in enumerate(models_to_pull, start=2):
        print(f"    {i}. ollama pull {model} (skipped if already downloaded)")
    step = len(models_to_pull) + 2
    print(f"    {step}. Write {config_path} (existing config backed up as .bak)")
    print(f"    {step + 1}. Register the always-on service (openviking-server service install)")
    print(f"    {step + 2}. Print the Claude Code plugin install commands")

    if args.dry_run:
        print("\n  Resulting ov.conf:\n")
        rendered = json.dumps(config, indent=2, ensure_ascii=False)
        if vlm_api_key and vlm_api_key != "<your-vlm-api-key>":
            rendered = rendered.replace(vlm_api_key, "********")
        for line in rendered.splitlines():
            print(f"    {line}")
        print(f"\n  {_dim('Dry run — nothing was written.')}\n")
        return 0

    # --- Ollama ---
    if not is_ollama_installed():
        print("\n  Ollama not found — installing...")
        if not install_ollama():
            return _fail("could not install Ollama. Install it from https://ollama.com/download and re-run.")
    if not check_ollama_running():
        result = start_ollama()
        if not result.success:
            return _fail(f"could not start Ollama ({result.message}). Run `ollama serve` and re-run.")

    available = get_ollama_models()
    for model in models_to_pull:
        if is_model_available(model, available):
            print(f"  {_green('OK')} {model} already downloaded")
            continue
        print(f"  Pulling {model}...")
        if not ollama_pull_model(model):
            return _fail(f"failed to pull '{model}'. Run `ollama pull {model}` and re-run.")

    # --- Write config ---
    if not _write_config(config, config_path):
        return 1
    print(f"  {_green('OK')} Configuration written to {config_path}")

    # --- Service registration ---
    from openviking_cli.service import main as service_main

    if service_main(["install"]) != 0:
        print(f"  {_dim('Service registration failed — the plugin will lazy-start the server per session instead.')}")

    # --- Plugin instructions ---
    print(f"  {_green('Done.')} Final step, inside Claude Code:\n")
    print("    /plugin marketplace add Castor6/openviking-plugins")
    print("    /plugin install claude-code-memory-plugin@openviking-plugin")
    print(f"\n  {_dim('Then run /ov-init inside each project you want an isolated memory namespace for.')}")
    print(f"  {_dim(f'Embedding model is fixed at {embedding.model} for this machine — changing it later requires re-embedding stored memories.')}\n")
    return 0
