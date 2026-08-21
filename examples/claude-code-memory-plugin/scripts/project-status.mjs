#!/usr/bin/env node

/**
 * Report which OpenViking memory namespace the current directory resolves to,
 * and why. Read-only — it writes nothing and never exits non-zero for an
 * unregistered project, only for a broken config.
 *
 *   node scripts/project-status.mjs [--path <dir>] [--json] [--no-health]
 *
 * Driven by the `/ov-status` slash command.
 */

import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";

import { readOvConf } from "./config.mjs";
import { LEGACY_AGENT_ID, MARKER_FILENAME, findNearestMarker, readMarker, resolveAgentId } from "./project-marker.mjs";

const HEALTH_TIMEOUT_MS = 3000;

function parseArgs(argv) {
  const args = { path: process.cwd(), json: false, health: true };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--path") args.path = argv[++i] ?? args.path;
    else if (arg === "--json") args.json = true;
    else if (arg === "--no-health") args.health = false;
  }
  return args;
}

async function checkHealth(baseUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: controller.signal });
    return res.ok ? "healthy" : `unhealthy (HTTP ${res.status})`;
  } catch {
    return "unreachable";
  } finally {
    clearTimeout(timer);
  }
}

function tildeify(p) {
  const home = homedir();
  return p && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function render(status) {
  const lines = [`OpenViking memory — ${status.cwd}`, ``];

  if (status.source === "override") {
    lines.push(
      `  Namespace   ${status.agentId}`,
      `  Source      claude_code.agentId in ${tildeify(status.configPath)}`,
      ``,
      `Per-project isolation is off: this override applies machine-wide, so`,
      `every project shares this namespace. Remove it from ov.conf to let`,
      `.ovproject markers take over.`,
    );
  } else if (status.source === "marker") {
    lines.push(
      `  Project     ${status.projectName}`,
      `  Namespace   ${status.agentId}`,
      `  Marker      ${join(status.projectRoot, MARKER_FILENAME)}`,
      ``,
      `This project has private memories. Other projects cannot see them, and`,
      `you cannot see theirs. User-scope memories follow you everywhere.`,
    );
  } else {
    lines.push(
      `  Namespace   ${status.agentId} (shared)`,
      `  Source      no ${MARKER_FILENAME} found walking up from here`,
      ``,
      `This directory shares one namespace with every other unregistered`,
      `project on this machine. Run /ov-init to give it private memories.`,
    );
  }

  for (const warning of status.warnings) lines.push(``, `  ! ${warning}`);

  if (status.server) lines.push(``, `  Server      ${status.server.baseUrl} — ${status.server.health}`);

  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cwd = resolvePath(args.path.replace(/^~(?=$|\/)/, homedir()));

  const { configPath, file, error } = readOvConf();
  if (error) {
    process.stderr.write(`[ov-status] ${error}\n`);
    process.exit(1);
  }

  const cc = file.claude_code || {};
  const serverCfg = file.server || {};
  const identity = resolveAgentId({ cwd, ovConfOverride: cc.agentId });

  // A shadowed marker is worth surfacing: the user registered the project but
  // an ov.conf override is quietly winning.
  const warnings = [...identity.warnings];
  if (identity.source === "override") {
    const found = findNearestMarker(cwd);
    if (found && readMarker(found.markerPath).projectId) {
      warnings.push(`A ${MARKER_FILENAME} exists at ${found.dir} but claude_code.agentId overrides it.`);
    }
  }

  const host = String(serverCfg.host || "127.0.0.1").replace("0.0.0.0", "127.0.0.1");
  const port = Number(serverCfg.port) || 1933;
  const baseUrl = `http://${host}:${port}`;

  const status = {
    cwd,
    configPath,
    agentId: identity.agentId,
    source: identity.source,
    projectRoot: identity.projectRoot,
    projectId: identity.projectId,
    projectName: identity.projectName,
    isolated: identity.source === "marker",
    legacyAgentId: LEGACY_AGENT_ID,
    warnings,
    server: args.health ? { baseUrl, health: await checkHealth(baseUrl) } : null,
  };

  process.stdout.write(`${args.json ? JSON.stringify(status, null, 2) : render(status)}\n`);
}

main().catch((err) => {
  process.stderr.write(`[ov-status] ${err?.message || err}\n`);
  process.exit(1);
});
