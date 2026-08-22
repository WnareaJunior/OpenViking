# V1 Status — Where We Are (updated 2026-07-21)

Parent docs: `v1-agent-handoff.md` (brief), `v1-implementation-plan.md` (plan),
`local-embedding-installer-spec.md` (spec).

## Branch structure (stacked, one PR per milestone)

```
main
└── feat/cc-plugin-project-isolation   M1 — per-project memory via /ov-init
    └── feat/openviking-server-service M2 — service install + lazy start + doctor
        └── feat/installer-profiles    M3 — init --profile + install.sh + docs
```

Merge in order: M1 → M2 → M3.

## What's done

- **M1 (complete):** `.ovproject` marker + shared resolver
  (`scripts/project-marker.mjs`, mirrored in `src/memory-server.ts`),
  `/ov-init` command + `scripts/project-init.mjs`, per-invocation resolution in
  both hooks via `config.mjs`, SessionStart nudge, plugin 0.2.0, 34 vitest
  tests incl. the capture/recall isolation acceptance test.
- **M2 (complete):** `openviking-server service install|uninstall|status`
  (`openviking_cli/service.py` — launchd/systemd user units, Windows prints
  instructions), SessionStart lazy start with lockfile
  (`scripts/server-launcher.mjs`), doctor additions (embedding-model banner,
  Service + Daemon checks), guide-12 service section, 12 pytest + 7 vitest
  tests.
- **M3 (complete):** `openviking_cli/profiles.py`
  (`init --profile claude-code|claude-code-hybrid --yes --dry-run`,
  `--embedding/--vlm/--vlm-provider/--vlm-api-key` overrides),
  `scripts/install.sh`, guide-12 fast path + README pointer, 15 pytest tests.
- **Decision (2026-07-21): profile embedding defaults are English-first, not
  the wizard's Qwen tiers** — `embeddinggemma:300m` (≤8 GB RAM) /
  `snowflake-arctic-embed2` (above; added to `EMBEDDING_PRESETS`). The
  interactive wizard's recommendations are unchanged.

## Verified vs. needs a real machine

Verified in-repo: all vitest (41) and the new/adjacent pytest (92 via the pipx
env; the source tree's full pytest run needs the native build). `service
status` exercised on this macOS machine (correct "not registered" report).

Manual checklist remaining (per handoff M2/M3 acceptance):

- [ ] `service install` → reboot → `claude` in a registered project → recall
      works with no manual server start.
- [ ] Fresh-machine run of `scripts/install.sh --profile claude-code`
      end-to-end (Ollama install path, model pulls, plugin commands).
- [ ] Lazy start observed live: kill the server, start a session, confirm
      single spawn with two concurrent sessions.
- [ ] Confirm the server auto-creates a namespace on first write with a novel
      agentId (plan task 1.6) — implied by openclaw flow, not yet observed.

## Deferred (unchanged from plan)

Codex profile installer, Windows service, legacy-namespace migration/split
tool, automated headless plugin install, re-embedding tooling.
