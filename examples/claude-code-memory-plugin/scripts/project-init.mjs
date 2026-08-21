#!/usr/bin/env node

/**
 * Register a project with OpenViking so its memories get their own namespace.
 *
 * Driven by the `/ov-init` slash command, but usable directly:
 *
 *   node scripts/project-init.mjs --path /path/to/project [--name "My App"]
 *                                 [--force] [--json]
 *
 * What it does (all of it O(1) — nothing is scanned, indexed, or re-embedded):
 *   1. writes `.ovproject` at the project root with a random project id
 *   2. adds the marker to `.git/info/exclude` when inside a git repo, so it
 *      stays local to this clone and is never committed
 *   3. appends the project to the ~/.openviking/projects.json registry
 *
 * Idempotent: an existing marker is reported and left alone; `--force` mints a
 * new project id (which starts a brand new, empty namespace).
 *
 * Node stdlib only.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve as resolvePath, sep } from "node:path";

import { MARKER_FILENAME, composeAgentId, readMarker } from "./project-marker.mjs";

const REGISTRY_PATH = join(homedir(), ".openviking", "projects.json");
const PROJECT_ID_BYTES = 5; // 10 hex chars

// ---------------------------------------------------------------------------
// Args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { path: process.cwd(), name: "", force: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case "--path":
        args.path = argv[++i] ?? args.path;
        break;
      case "--name":
        args.name = argv[++i] ?? "";
        break;
      case "--force":
        args.force = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "-h":
      case "--help":
        args.help = true;
        break;
      default:
        if (arg?.startsWith("--")) throw new Error(`Unknown option: ${arg}`);
    }
  }
  return args;
}

const USAGE = `Usage: node project-init.mjs --path <project-root> [--name <display name>] [--force] [--json]

  --path   Project root to register (default: current directory)
  --name   Display name for the namespace (default: directory basename)
  --force  Replace an existing marker with a new project id
  --json   Emit machine-readable JSON instead of the human summary
`;

// ---------------------------------------------------------------------------
// git exclude
// ---------------------------------------------------------------------------

/**
 * Locate the repository containing `startDir`, returning both the work tree
 * root and the git directory that owns `info/exclude`. Handles worktrees and
 * submodules, where `.git` is a file pointing elsewhere.
 *
 * @returns {{ workTreeRoot: string, gitDir: string } | null}
 */
function findGitRepo(startDir) {
  let dir = resolvePath(startDir);
  for (;;) {
    const dotGit = join(dir, ".git");
    let info;
    try {
      info = statSync(dotGit);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
      continue;
    }

    if (info.isDirectory()) return { workTreeRoot: dir, gitDir: dotGit };

    if (info.isFile()) {
      // "gitdir: <path>" — relative paths resolve against the containing dir.
      try {
        const pointer = readFileSync(dotGit, "utf-8").trim();
        const match = pointer.match(/^gitdir:\s*(.+)$/);
        if (match) {
          const gitDir = resolvePath(dir, match[1].trim());
          // Linked worktrees keep the shared exclude file in the common dir.
          let excludeOwner = gitDir;
          try {
            const commonDir = readFileSync(join(gitDir, "commondir"), "utf-8").trim();
            if (commonDir) excludeOwner = resolvePath(gitDir, commonDir);
          } catch { /* no commondir — gitDir owns its own exclude */ }
          return { workTreeRoot: dir, gitDir: excludeOwner };
        }
      } catch { /* unreadable pointer — treat as "not a repo" */ }
      return null;
    }

    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Append the marker to `.git/info/exclude` — a per-clone ignore file that is
 * itself never committed, so the team's `.gitignore` stays untouched.
 *
 * @returns {{ status: "added" | "already-present" | "not-a-repo" | "failed",
 *             excludePath?: string, entry?: string, error?: string }}
 */
function addToGitExclude(projectRoot) {
  const repo = findGitRepo(projectRoot);
  if (!repo) return { status: "not-a-repo" };

  // The exclude file is repo-root relative, so a monorepo package needs its
  // full path, e.g. "packages/app/.ovproject".
  const relDir = relative(repo.workTreeRoot, projectRoot);
  const entry = relDir && !relDir.startsWith("..")
    ? `/${relDir.split(sep).join("/")}/${MARKER_FILENAME}`
    : `/${MARKER_FILENAME}`;

  const excludePath = join(repo.gitDir, "info", "exclude");

  try {
    let existing = "";
    try {
      existing = readFileSync(excludePath, "utf-8");
    } catch { /* no exclude file yet — created below */ }

    const alreadyPresent = existing
      .split("\n")
      .some((line) => line.trim() === entry || line.trim() === entry.replace(/^\//, ""));
    if (alreadyPresent) return { status: "already-present", excludePath, entry };

    mkdirSync(dirname(excludePath), { recursive: true });
    const prefix = existing && !existing.endsWith("\n") ? "\n" : "";
    appendFileSync(excludePath, `${prefix}${entry}\n`);
    return { status: "added", excludePath, entry };
  } catch (err) {
    return { status: "failed", excludePath, entry, error: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * Append (or replace by path) an entry in ~/.openviking/projects.json. The
 * registry is a convenience index for humans and `doctor` — it is never the
 * source of truth, so any failure here is reported, not fatal.
 *
 * @returns {{ status: "written" | "failed", path: string, reset?: boolean, error?: string }}
 */
function updateRegistry(entry) {
  let projects = [];
  let reset = false;

  try {
    const parsed = JSON.parse(readFileSync(REGISTRY_PATH, "utf-8"));
    if (Array.isArray(parsed?.projects)) projects = parsed.projects;
    else if (Array.isArray(parsed)) projects = parsed; // tolerate a bare array
    else reset = true;
  } catch (err) {
    if (err?.code !== "ENOENT") reset = true;
  }

  const kept = projects.filter((p) => p && typeof p === "object" && p.path !== entry.path);
  kept.push(entry);

  try {
    mkdirSync(dirname(REGISTRY_PATH), { recursive: true });
    writeFileSync(REGISTRY_PATH, `${JSON.stringify({ version: 1, projects: kept }, null, 2)}\n`);
    return { status: "written", path: REGISTRY_PATH, reset };
  } catch (err) {
    return { status: "failed", path: REGISTRY_PATH, error: err?.message || String(err) };
  }
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

function tildeify(p) {
  const home = homedir();
  return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function renderExisting(result) {
  return [
    `This project is already registered with OpenViking.`,
    ``,
    `  Project     ${result.name}`,
    `  Root        ${result.projectRoot}`,
    `  Namespace   ${result.agentId}`,
    ``,
    `Nothing changed. Re-run with --force to mint a new project id — note that`,
    `this starts a brand new, empty namespace and leaves the current one behind.`,
  ].join("\n");
}

function renderCreated(result) {
  const lines = [
    `Registered this project with OpenViking.`,
    ``,
    `  Project     ${result.name}`,
    `  Root        ${result.projectRoot}`,
    `  Namespace   ${result.agentId}`,
    ``,
    `From now on, memories captured in this project are stored under this`,
    `namespace and are invisible to your other projects. User-scope memories`,
    `(your preferences, who you are) still follow you everywhere.`,
    ``,
    `Nothing was deleted, re-indexed, or re-embedded — this only wrote one small`,
    `file. The namespace simply starts empty: memories captured here before now`,
    `were saved under the previous shared namespace, are still there, and just`,
    `won't surface in this project any more.`,
    ``,
  ];

  if (result.git.status === "added") {
    lines.push(`  Marker      ${MARKER_FILENAME} (excluded via ${tildeify(result.git.excludePath)} — never committed)`);
  } else if (result.git.status === "already-present") {
    lines.push(`  Marker      ${MARKER_FILENAME} (already excluded in ${tildeify(result.git.excludePath)})`);
  } else if (result.git.status === "not-a-repo") {
    lines.push(`  Marker      ${MARKER_FILENAME} (not a git repo — nothing to exclude)`);
  } else {
    lines.push(`  Marker      ${MARKER_FILENAME} — WARNING: could not update ${tildeify(result.git.excludePath)}`);
    lines.push(`              (${result.git.error}) — add "${result.git.entry}" to it yourself, or the`);
    lines.push(`              marker may show up as an untracked file for your teammates.`);
  }

  if (result.registry.status === "written") {
    lines.push(`  Registry    ${tildeify(result.registry.path)}`);
  } else {
    lines.push(`  Registry    WARNING: could not write ${tildeify(result.registry.path)} (${result.registry.error})`);
  }

  lines.push(
    ``,
    `Auto-recall and auto-capture use the new namespace on your very next`,
    `message. The MCP memory tools pick it up within a few seconds.`,
  );

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err.message}\n\n${USAGE}`);
    process.exit(2);
  }

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  const projectRoot = resolvePath(args.path.replace(/^~(?=$|\/)/, homedir()));

  try {
    if (!statSync(projectRoot).isDirectory()) throw new Error("not a directory");
  } catch {
    process.stderr.write(`[ov-init] Not a directory: ${projectRoot}\n`);
    process.exit(1);
  }

  const markerPath = join(projectRoot, MARKER_FILENAME);
  const existing = readMarker(markerPath);

  if (existing.projectId && !args.force) {
    const result = {
      status: "already-registered",
      projectRoot,
      projectId: existing.projectId,
      name: existing.name,
      agentId: composeAgentId(existing.name, existing.projectId),
      markerPath,
    };
    process.stdout.write(`${args.json ? JSON.stringify(result, null, 2) : renderExisting(result)}\n`);
    return;
  }

  const name = (args.name || "").trim() || basename(projectRoot) || "project";
  const projectId = randomBytes(PROJECT_ID_BYTES).toString("hex");
  const createdAt = new Date().toISOString();
  const agentId = composeAgentId(name, projectId);

  try {
    writeFileSync(markerPath, `${JSON.stringify({ projectId, name, createdAt }, null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`[ov-init] Failed to write ${markerPath}: ${err?.message || err}\n`);
    process.exit(1);
  }

  const git = addToGitExclude(projectRoot);
  const registry = updateRegistry({ projectId, name, path: projectRoot, agentId, createdAt });

  const result = {
    status: args.force && existing.projectId ? "replaced" : "registered",
    projectRoot,
    projectId,
    name,
    agentId,
    markerPath,
    git,
    registry,
  };

  process.stdout.write(`${args.json ? JSON.stringify(result, null, 2) : renderCreated(result)}\n`);
}

main();
