#!/bin/sh
# OpenViking one-command installer.
#
#   curl -fsSL https://openviking.ai/install.sh | sh -s -- --profile claude-code
#
# Ensures uv, installs the openviking CLI as an isolated uv tool, then runs
# the requested non-interactive installer profile. Extra flags after
# --profile <name> are forwarded to `openviking-server init` (e.g.
# --vlm-api-key for claude-code-hybrid, --dry-run to preview).
set -eu

PROFILE=""
EXTRA_ARGS=""

usage() {
    echo "usage: install.sh --profile claude-code|claude-code-hybrid [init flags...]" >&2
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --profile)
            [ $# -ge 2 ] || usage
            PROFILE="$2"
            shift 2
            ;;
        --profile=*)
            PROFILE="${1#--profile=}"
            shift
            ;;
        -h|--help)
            usage
            ;;
        *)
            EXTRA_ARGS="$EXTRA_ARGS $1"
            shift
            ;;
    esac
done

[ -n "$PROFILE" ] || usage

case "$(uname -s)" in
    Darwin|Linux) ;;
    *)
        echo "This installer supports macOS and Linux. On Windows, follow:" >&2
        echo "  https://github.com/volcengine/OpenViking/blob/main/docs/en/guides/12-local-embedding-for-claude-code.md" >&2
        exit 1
        ;;
esac

# 1. Ensure uv
if ! command -v uv >/dev/null 2>&1; then
    echo "Installing uv..."
    curl -fsSL https://astral.sh/uv/install.sh | sh
    # uv installs into ~/.local/bin (or XDG equivalent) — pick it up now.
    PATH="$HOME/.local/bin:$PATH"
    export PATH
    command -v uv >/dev/null 2>&1 || {
        echo "uv installed but not on PATH. Open a new shell and re-run this installer." >&2
        exit 1
    }
fi

# 2. Install (or upgrade) the OpenViking CLI in an isolated tool environment
echo "Installing openviking..."
uv tool install --upgrade openviking

# Make sure uv's tool bin dir is on PATH for this run
PATH="$(uv tool dir --bin 2>/dev/null || echo "$HOME/.local/bin"):$PATH"
export PATH

# 3. Run the profile non-interactively
# shellcheck disable=SC2086 — EXTRA_ARGS is intentionally word-split
openviking-server init --profile "$PROFILE" --yes $EXTRA_ARGS
