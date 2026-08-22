#!/usr/bin/env node

/**
 * /ov-init backing script — registers the current directory as a
 * per-project OpenViking memory namespace.
 *
 * Usage:
 *   node project-init.mjs --path <root> [--name <name>] [--force]
 *
 * What it does (and only this — see explaining/v1-agent-handoff.md,
 * locked decision 6, "nothing is ever re-embedded, re-indexed, or scanned"):
 *   1. Generates a random projectId (crypto.randomBytes(5).toString("hex")).
 *   2. Writes `.ovproject` at <root> (a plain opaque ID card — no memories,
 *      preferences, embeddings, or config; that all stays in ~/.openviking).
 *   3. If <root> is inside a git repo, appends ".ovproject" to
 *      `.git/info/exclude` (idempotently) — never touches the team's
 *      .gitignore, and the exclude entry itself is never committed.
 *   4. Appends a registry record to ~/.openviking/projects.json.
 *   5. Prints the resulting agentId.
 *
 * Idempotent: an existing marker prints its identity and exits 0 without
 * writing anything, unless --force is passed (which mints a fresh
 * projectId and a fresh, empty namespace).
 */

import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { readMarker, composeAgentId, MARKER_FILENAME } from "./project-marker.mjs";

const PROJECTS_REGISTRY_PATH = join(homedir(), ".openviking", "projects.json");

function parseArgs(argv) {
  const out = { path: null, name: null, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--path") out.path = argv[++i];
    else if (arg === "--name") out.name = argv[++i];
    else if (arg === "--force") out.force = true;
    else {
      process.stderr.write(`Unknown argument: ${arg}\n`);
      process.exit(1);
    }
  }
  return out;
}

function findGitCommonDir(root) {
  try {
    const out = execFileSync("git", ["-C", root, "rev-parse", "--git-common-dir"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!out) return null;
    return isAbsolute(out) ? out : resolvePath(root, out);
  } catch {
    return null;
  }
}

function addToGitExclude(root) {
  const gitCommonDir = findGitCommonDir(root);
  if (!gitCommonDir) return { added: false, reason: "not a git repo" };

  const excludePath = join(gitCommonDir, "info", "exclude");
  mkdirSync(dirname(excludePath), { recursive: true });

  let existing = "";
  try {
    existing = readFileSync(excludePath, "utf-8");
  } catch { /* file may not exist yet */ }

  const alreadyPresent = existing
    .split("\n")
    .some((line) => line.trim() === MARKER_FILENAME);
  if (alreadyPresent) return { added: false, reason: "already present", excludePath };

  const needsNewline = existing.length > 0 && !existing.endsWith("\n");
  appendFileSync(excludePath, `${needsNewline ? "\n" : ""}${MARKER_FILENAME}\n`);
  return { added: true, excludePath };
}

function appendToRegistry(entry) {
  mkdirSync(dirname(PROJECTS_REGISTRY_PATH), { recursive: true });

  let registry = [];
  try {
    const raw = readFileSync(PROJECTS_REGISTRY_PATH, "utf-8");
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) registry = parsed;
  } catch { /* missing or malformed — start fresh */ }

  registry.push(entry);
  writeFileSync(PROJECTS_REGISTRY_PATH, JSON.stringify(registry, null, 2) + "\n");
}

const DONE_NOTE = [
  "",
  "Nothing was re-embedded, re-indexed, or scanned — this only wrote one",
  "marker file and one registry entry. Previously captured project memories",
  "under the old shared namespace won't appear here; user-scope memories",
  "(preferences) still follow you everywhere across every project.",
  "Nothing was deleted or recomputed.",
].join("\n");

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.path) {
    process.stderr.write("Usage: project-init.mjs --path <root> [--name <name>] [--force]\n");
    process.exit(1);
  }

  const root = resolvePath(args.path);
  if (!existsSync(root)) {
    process.stderr.write(`Path does not exist: ${root}\n`);
    process.exit(1);
  }

  const name = (args.name && args.name.trim()) || root.split("/").filter(Boolean).pop() || "project";
  const markerPath = join(root, MARKER_FILENAME);

  const existingMarker = readMarker(root);
  if (existingMarker && !args.force) {
    const agentId = composeAgentId(existingMarker.name, existingMarker.projectId);
    process.stdout.write(
      `Project already registered at ${root}\n` +
      `  name:    ${existingMarker.name}\n` +
      `  agentId: ${agentId}\n` +
      `  marker:  ${markerPath}\n\n` +
      `Use --force to regenerate (this creates a new, empty namespace and\n` +
      `does not touch any existing memories).\n`,
    );
    process.exit(0);
  }

  const projectId = randomBytes(5).toString("hex");
  const createdAt = new Date().toISOString();
  const marker = { projectId, name, createdAt };

  writeFileSync(markerPath, JSON.stringify(marker, null, 2) + "\n");

  const excludeResult = addToGitExclude(root);

  appendToRegistry({ projectId, name, path: root, createdAt });

  const agentId = composeAgentId(name, projectId);

  const excludeLine = excludeResult.excludePath
    ? (excludeResult.added
      ? `  excluded: added to ${excludeResult.excludePath}`
      : `  excluded: already present in ${excludeResult.excludePath}`)
    : `  excluded: skipped (${excludeResult.reason})`;

  process.stdout.write(
    `Registered project "${name}" at ${root}\n` +
    `  agentId:  ${agentId}\n` +
    `  marker:   ${markerPath}\n` +
    `${excludeLine}\n` +
    `  registry: ${PROJECTS_REGISTRY_PATH}\n` +
    `${DONE_NOTE}\n`,
  );
}

main();
