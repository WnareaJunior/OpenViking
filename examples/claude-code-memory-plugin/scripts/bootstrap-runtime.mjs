import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  computeSourceState,
  ensureRuntimeInstalled,
  getRuntimePaths,
} from "./runtime-common.mjs";
import { resolveAgentId } from "./project-marker.mjs";
import { ensureServerRunning } from "./server-launcher.mjs";

async function readStdin() {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    if (chunks.length === 0) return {};
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return {};
  }
}

// Deliberately lenient — unlike config.mjs's loadConfig(), this never exits
// the process. Bootstrap must not fail a session just because ov.conf is
// missing or not set up yet.
function readOvConfLeniently() {
  try {
    const configPath = (process.env.OPENVIKING_CONFIG_FILE || join(homedir(), ".openviking", "ov.conf"))
      .replace(/^~/, homedir());
    return JSON.parse(readFileSync(configPath, "utf-8"));
  } catch {
    return null;
  }
}

function readAgentIdOverrideLeniently() {
  const val = readOvConfLeniently()?.claude_code?.agentId;
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

// Lazy-start fallback: if ov.conf exists but the server isn't answering,
// spawn it detached so recall works in this session even when the user
// hasn't registered the launchd/systemd service.
async function maybeLazyStartServer() {
  const conf = readOvConfLeniently();
  if (!conf) return; // Not configured yet — nothing to start.

  const server = conf.server || {};
  const host = (typeof server.host === "string" && server.host.trim() ? server.host.trim() : "127.0.0.1")
    .replace("0.0.0.0", "127.0.0.1");
  const port = Number.isFinite(Number(server.port)) ? Math.floor(Number(server.port)) : 1933;
  const baseUrl = `http://${host}:${port}`;

  const result = await ensureServerRunning({ baseUrl });
  if (result.status === "failed") {
    process.stderr.write(
      `[openviking-memory] OpenViking server is not running and lazy start failed: ${result.detail}. ` +
        `Start it manually with \`openviking-server\` or register the service: \`openviking-server service install\`.\n`,
    );
  } else if (result.status === "started") {
    process.stderr.write("[openviking-memory] Started OpenViking server for this session.\n");
  }
}

function maybeEmitOvInitNudge(cwd) {
  const resolved = resolveAgentId({ cwd, ovConfOverride: readAgentIdOverrideLeniently() });
  if (resolved.source !== "legacy") return;

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext:
        "This project isn't registered with OpenViking yet — memories are shared across all unregistered projects on this machine. Run /ov-init to give it an isolated memory namespace.",
    },
  }) + "\n");
}

async function main() {
  const input = await readStdin();

  const paths = getRuntimePaths();
  const expectedState = await computeSourceState(paths);

  try {
    await ensureRuntimeInstalled(paths, expectedState);
  } catch (err) {
    process.stderr.write(
      `[openviking-memory] Failed to prepare MCP runtime dependencies: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  try {
    await maybeLazyStartServer();
  } catch (err) {
    process.stderr.write(
      `[openviking-memory] Server lazy-start check failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  try {
    maybeEmitOvInitNudge(input.cwd || process.cwd());
  } catch (err) {
    process.stderr.write(
      `[openviking-memory] /ov-init nudge check failed: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }
}

main().catch(async (err) => {
  process.stderr.write(
    `[openviking-memory] Runtime bootstrap failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(0);
});
