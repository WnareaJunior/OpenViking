import {
  computeSourceState,
  ensureRuntimeInstalled,
  getRuntimePaths,
} from "./runtime-common.mjs";
import { readOvConf } from "./config.mjs";
import { MARKER_FILENAME, resolveAgentId } from "./project-marker.mjs";
import { ensureServerRunning, serverLogPath } from "./server-lifecycle.mjs";

// The SessionStart hook budget is 120s (hooks/hooks.json). Runtime install can
// use most of it, so cap the wait for the server well under that.
const SERVER_READY_TIMEOUT_MS = 45000;

function baseUrlFrom(file) {
  const server = file.server || {};
  const host = String(server.host || "127.0.0.1").replace("0.0.0.0", "127.0.0.1");
  const port = Number(server.port) || 1933;
  return `http://${host}:${port}`;
}

/**
 * Make sure the server is up, and say so only when the user needs to know.
 *
 * Silence on the happy path is the point: with the daemon installed
 * (`openviking-server service install`) this costs one health check and adds
 * no context. It speaks up when it had to start the server itself, or when
 * memory is going to be silently unavailable this session.
 *
 * @returns {Promise<string | null>} a line of context, or null
 */
async function ensureServer(file) {
  const cc = file.claude_code || {};
  if (cc.autoStartServer === false) return null;

  const baseUrl = baseUrlFrom(file);

  try {
    const result = await ensureServerRunning({
      baseUrl,
      readyTimeoutMs: SERVER_READY_TIMEOUT_MS,
      command: typeof cc.serverCommand === "string" && cc.serverCommand.trim()
        ? cc.serverCommand.trim()
        : "openviking-server",
    });

    switch (result.status) {
      case "already-running":
      case "started-by-other":
        return null;
      case "started":
        return `OpenViking was not running, so it was started for this session (took ${Math.round((result.waitedMs ?? 0) / 1000)}s). To have it always running: \`openviking-server service install\`.`;
      case "spawn-failed":
        return `OpenViking is not running and could not be started (${result.detail}). Memory recall and capture are inactive this session. Check that \`openviking-server\` is on PATH, then run \`openviking-server doctor\`.`;
      case "timeout":
        return `OpenViking was started but did not become ready in time. Memory may be unavailable this session — see ${serverLogPath()}, then run \`openviking-server doctor\`.`;
      default:
        return `OpenViking is still starting up in another session. Memory may be unavailable for the first few messages.`;
    }
  } catch {
    return null;
  }
}

/**
 * One line of SessionStart context when this directory has no memory namespace
 * of its own, so the user learns `/ov-init` exists without being prompted.
 * Silent when a marker is present or when ov.conf sets an explicit agentId.
 *
 * @returns {string | null}
 */
function unregisteredProjectNudge(file) {
  const cc = file.claude_code || {};
  const identity = resolveAgentId({ cwd: process.cwd(), ovConfOverride: cc.agentId });
  if (identity.source !== "legacy") return null;

  return `This project has no OpenViking memory namespace of its own (no ${MARKER_FILENAME}), so its memories go to the shared "${identity.agentId}" namespace. Run /ov-init to give it private memories.`;
}

async function main() {
  try {
    const paths = getRuntimePaths();
    const expectedState = await computeSourceState(paths);
    await ensureRuntimeInstalled(paths, expectedState);
  } catch (err) {
    // A broken runtime install is worth reporting but must not swallow the
    // context below, which is the user's only signal about server or namespace
    // problems.
    process.stderr.write(
      `[openviking-memory] Failed to prepare MCP runtime dependencies: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  const lines = [];
  try {
    const { file, error } = readOvConf();
    if (!error && file) {
      const serverLine = await ensureServer(file);
      if (serverLine) lines.push(serverLine);

      const nudge = unregisteredProjectNudge(file);
      if (nudge) lines.push(nudge);
    }
  } catch { /* never block a session start */ }

  if (lines.length > 0) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: lines.join(" ") },
      }) + "\n",
    );
  }
}

main().catch(async (err) => {
  process.stderr.write(
    `[openviking-memory] Runtime bootstrap failed: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(0);
});
