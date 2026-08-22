#!/bin/sh
# Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
# SPDX-License-Identifier: AGPL-3.0
#
# One-command OpenViking install.
#
#   curl -fsSL https://openviking.ai/install.sh | sh -s -- --profile claude-code
#
# It installs uv if missing, installs OpenViking as a uv tool, then hands off
# to `openviking-server init --profile <name> --yes`, which picks models from
# this machine's RAM, pulls them, writes ov.conf, and registers the background
# service.
#
# POSIX sh on purpose — it has to run under whatever /bin/sh the machine has.

set -eu

PROFILE="claude-code"
DRY_RUN=""
EXTRA=""

usage() {
    cat <<'EOF'
Usage: install.sh [--profile <name>] [--dry-run] [--no-service]

  --profile <name>  claude-code         fully local (default)
                    claude-code-hybrid  local embedding + cloud VLM
                    codex               fully local, for Codex users
  --dry-run         Show what would happen, change nothing
  --no-service      Skip registering the background service
EOF
}

while [ $# -gt 0 ]; do
    case "$1" in
        --profile) PROFILE="${2:-}"; shift 2 ;;
        --profile=*) PROFILE="${1#*=}"; shift ;;
        --dry-run) DRY_RUN="--dry-run"; shift ;;
        --no-service) EXTRA="$EXTRA --no-service"; shift ;;
        -h|--help) usage; exit 0 ;;
        *) printf 'Unknown option: %s\n\n' "$1" >&2; usage >&2; exit 2 ;;
    esac
done

if [ -z "$PROFILE" ]; then
    printf 'error: --profile needs a name\n\n' >&2
    usage >&2
    exit 2
fi

say() { printf '\n==> %s\n' "$1"; }
die() { printf '\nerror: %s\n' "$1" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

case "$(uname -s)" in
    Darwin|Linux) ;;
    *) die "unsupported OS: $(uname -s). On Windows, use: pip install openviking && openviking-server init --profile $PROFILE" ;;
esac

# --- 1. uv -----------------------------------------------------------------
if have uv; then
    say "uv already installed"
else
    say "Installing uv"
    have curl || die "curl is required to install uv. Install curl, or install uv yourself: https://docs.astral.sh/uv/"
    curl -LsSf https://astral.sh/uv/install.sh | sh || die "uv install failed"

    # uv lands in ~/.local/bin, which is often not yet on PATH in this shell.
    for candidate in "$HOME/.local/bin" "$HOME/.cargo/bin"; do
        [ -x "$candidate/uv" ] && PATH="$candidate:$PATH"
    done
    export PATH
    have uv || die "uv installed but not on PATH. Open a new terminal and re-run this script."
fi

# --- 2. openviking ---------------------------------------------------------
say "Installing OpenViking"
# `uv tool install` is idempotent; --force makes a re-run an upgrade rather
# than a no-op that silently keeps an old version.
uv tool install --force openviking || die "openviking install failed"

if ! have openviking-server; then
    # `uv tool` puts entry points in ~/.local/bin.
    [ -x "$HOME/.local/bin/openviking-server" ] && PATH="$HOME/.local/bin:$PATH"
    export PATH
fi
have openviking-server || die "openviking-server is not on PATH. Add \$HOME/.local/bin to PATH and re-run."

# --- 3. configure ----------------------------------------------------------
say "Configuring profile: $PROFILE"
# shellcheck disable=SC2086
openviking-server init --profile "$PROFILE" --yes $DRY_RUN $EXTRA
