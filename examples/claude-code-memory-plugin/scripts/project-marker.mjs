/**
 * Project marker resolution for the Claude Code OpenViking memory plugin.
 *
 * A project opts into its own memory namespace by placing a `.ovproject`
 * marker at its root (written by `scripts/project-init.mjs`, driven by the
 * `/ov-init` slash command). The marker is an opaque ID card — it holds a
 * random project id and a display name, never memories or config. All data
 * stays in ~/.openviking.
 *
 * Identity resolution priority:
 *   1. `claude_code.agentId` in ov.conf — machine-wide override / escape hatch
 *   2. nearest `.ovproject` walking up from cwd
 *   3. legacy `"claude-code"` — exactly today's behavior for unregistered dirs
 *
 * Node stdlib only, and cheap enough for the 8s auto-recall hook budget:
 * resolution is a handful of `stat` calls plus one small file read.
 *
 * The same logic is mirrored in `src/memory-server.ts` for the MCP server.
 * Keep the two in sync — they are deliberately small.
 */

import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";

export const MARKER_FILENAME = ".ovproject";
export const LEGACY_AGENT_ID = "claude-code";
export const AGENT_ID_PREFIX = "cc-";

const PROJECT_ID_RE = /^[0-9a-f]{4,64}$/i;
const MAX_SLUG_LENGTH = 32;

/**
 * Lowercase, letters/digits/dash only. Empty or symbol-only names collapse to
 * "project" so the composed agent id is always well formed.
 *
 * @param {unknown} name
 * @returns {string}
 */
export function slugify(name) {
  const slug = String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
  return slug || "project";
}

/**
 * @param {unknown} name
 * @param {string} projectId
 * @returns {string} e.g. "cc-my-app-a1b2c3d4e5"
 */
export function composeAgentId(name, projectId) {
  return `${AGENT_ID_PREFIX}${slugify(name)}-${projectId}`;
}

/**
 * Walk up from `startDir` to the filesystem root, returning the first
 * directory that contains a readable `.ovproject`. Nearest marker wins, so a
 * monorepo package can carve out its own namespace inside a marked repo.
 *
 * @param {string} startDir
 * @returns {{ dir: string, markerPath: string } | null}
 */
export function findNearestMarker(startDir) {
  let dir;
  try {
    dir = resolvePath(startDir || ".");
  } catch {
    return null;
  }

  // Bounded by the path depth; `dirname("/") === "/"` terminates the walk.
  for (;;) {
    const markerPath = join(dir, MARKER_FILENAME);
    try {
      if (statSync(markerPath).isFile()) return { dir, markerPath };
    } catch { /* not here — keep walking up */ }

    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Parse a marker file. Anything unreadable, non-JSON, or missing a usable
 * `projectId` is treated as absent — a corrupt marker must never crash a hook
 * or silently reroute memories to a garbage namespace.
 *
 * @param {string} markerPath
 * @returns {{ projectId: string, name: string, createdAt?: string, warning?: undefined }
 *          | { warning: string, projectId?: undefined }}
 */
export function readMarker(markerPath) {
  let raw;
  try {
    raw = readFileSync(markerPath, "utf-8");
  } catch (err) {
    return { warning: `unreadable marker at ${markerPath}: ${err?.message || err}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { warning: `malformed JSON in marker at ${markerPath}: ${err?.message || err}` };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { warning: `marker at ${markerPath} is not a JSON object` };
  }

  const projectId = typeof parsed.projectId === "string" ? parsed.projectId.trim() : "";
  if (!PROJECT_ID_RE.test(projectId)) {
    return { warning: `marker at ${markerPath} has a missing or invalid projectId` };
  }

  const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : "project";
  const createdAt = typeof parsed.createdAt === "string" ? parsed.createdAt : undefined;

  return { projectId: projectId.toLowerCase(), name, createdAt };
}

/**
 * The single resolver every surface goes through — MCP server, auto-recall,
 * auto-capture. Capture and recall MUST agree, or memories land in a namespace
 * recall never searches.
 *
 * @param {{ cwd?: string, ovConfOverride?: unknown }} [options]
 * @returns {{
 *   agentId: string,
 *   source: "override" | "marker" | "legacy",
 *   projectRoot: string | null,
 *   projectId: string | null,
 *   projectName: string | null,
 *   warnings: string[],
 * }}
 */
export function resolveAgentId(options = {}) {
  const { cwd = process.cwd(), ovConfOverride } = options;
  const warnings = [];

  const override = typeof ovConfOverride === "string" ? ovConfOverride.trim() : "";
  if (override) {
    return {
      agentId: override,
      source: "override",
      projectRoot: null,
      projectId: null,
      projectName: null,
      warnings,
    };
  }

  const found = findNearestMarker(cwd);
  if (found) {
    const marker = readMarker(found.markerPath);
    if (marker.projectId) {
      return {
        agentId: composeAgentId(marker.name, marker.projectId),
        source: "marker",
        projectRoot: found.dir,
        projectId: marker.projectId,
        projectName: marker.name,
        warnings,
      };
    }
    warnings.push(`${marker.warning} — falling back to the shared "${LEGACY_AGENT_ID}" namespace`);
  }

  return {
    agentId: LEGACY_AGENT_ID,
    source: "legacy",
    projectRoot: null,
    projectId: null,
    projectName: null,
    warnings,
  };
}
