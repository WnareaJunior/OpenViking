/**
 * Per-project memory namespace resolver for the Claude Code OpenViking plugin.
 *
 * Resolution priority (see explaining/v1-agent-handoff.md, locked decision 4):
 *   1. Explicit `claude_code.agentId` override from ov.conf (escape hatch)
 *   2. Nearest `.ovproject` marker, walking up from cwd
 *   3. Legacy static id ("claude-code") — zero breakage for existing users
 *
 * Stdlib-only. Kept intentionally small; mirrored (not shared) in
 * src/memory-server.ts because the server resolves once at startup while
 * hooks resolve per invocation from the hook's stdin `cwd`.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse as parsePath, resolve as resolvePath } from "node:path";

export const MARKER_FILENAME = ".ovproject";
export const LEGACY_AGENT_ID = "claude-code";

// ---------------------------------------------------------------------------
// Minimal warn-once logger. Deliberately does NOT import config.mjs/debug-log.mjs
// (both would create an import cycle, since config.mjs needs resolveAgentId).
// Same activation/format convention as scripts/debug-log.mjs.
// ---------------------------------------------------------------------------

function isDebugEnabled() {
  if (process.env.OPENVIKING_DEBUG === "1") return true;
  try {
    const configPath = (process.env.OPENVIKING_CONFIG_FILE || join(homedir(), ".openviking", "ov.conf"))
      .replace(/^~/, homedir());
    const file = JSON.parse(readFileSync(configPath, "utf-8"));
    return file?.claude_code?.debug === true;
  } catch {
    return false;
  }
}

function warn(stage, err) {
  if (!isDebugEnabled()) return;
  const logPath = process.env.OPENVIKING_DEBUG_LOG || join(homedir(), ".openviking", "logs", "cc-hooks.log");
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      hook: "project-marker",
      stage,
      error: err instanceof Error ? { message: err.message } : String(err),
    });
    appendFileSync(logPath, line + "\n");
  } catch { /* never crash a hook over a logging failure */ }
}

// ---------------------------------------------------------------------------
// Marker discovery
// ---------------------------------------------------------------------------

/**
 * Walk up from startDir to the filesystem root looking for a `.ovproject`
 * marker file. Returns the containing directory, or null if none found.
 */
export function findNearestMarker(startDir) {
  let dir = resolvePath(startDir || ".");
  const { root } = parsePath(dir);

  while (true) {
    if (existsSync(join(dir, MARKER_FILENAME))) return dir;
    if (dir === root) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Read and validate a `.ovproject` marker from a directory. Missing file is
 * treated as absent silently; malformed/unreadable (but present) is treated
 * as absent with one logged warning.
 */
export function readMarker(dir) {
  const filePath = join(dir, MARKER_FILENAME);
  if (!existsSync(filePath)) return null;

  try {
    const raw = readFileSync(filePath, "utf-8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") throw new Error("marker is not a JSON object");
    if (typeof data.projectId !== "string" || !data.projectId.trim()) {
      throw new Error("marker missing projectId");
    }
    if (typeof data.name !== "string" || !data.name.trim()) {
      throw new Error("marker missing name");
    }
    return {
      projectId: data.projectId.trim(),
      name: data.name.trim(),
      createdAt: typeof data.createdAt === "string" ? data.createdAt : null,
    };
  } catch (err) {
    warn("read_marker_malformed", err);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Identity composition
// ---------------------------------------------------------------------------

/** lowercase, letters/digits/dash only, collapsed and trimmed. */
export function slugify(name) {
  const slug = String(name)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "project";
}

export function composeAgentId(name, projectId) {
  return `cc-${slugify(name)}-${projectId}`;
}

/**
 * Resolve the agentId to use, following the locked priority order.
 * @param {{ cwd?: string, ovConfOverride?: string | null }} [opts]
 * @returns {{ agentId: string, source: "override"|"marker"|"legacy", markerDir?: string, marker?: object }}
 */
export function resolveAgentId(opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const override = typeof opts.ovConfOverride === "string" ? opts.ovConfOverride.trim() : "";

  if (override) {
    return { agentId: override, source: "override" };
  }

  const markerDir = findNearestMarker(cwd);
  if (markerDir) {
    const marker = readMarker(markerDir);
    if (marker) {
      return { agentId: composeAgentId(marker.name, marker.projectId), source: "marker", markerDir, marker };
    }
  }

  return { agentId: LEGACY_AGENT_ID, source: "legacy" };
}
