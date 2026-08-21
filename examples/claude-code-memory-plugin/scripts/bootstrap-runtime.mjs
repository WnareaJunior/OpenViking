import {
  computeSourceState,
  ensureRuntimeInstalled,
  getRuntimePaths,
} from "./runtime-common.mjs";
import { readOvConf } from "./config.mjs";
import { MARKER_FILENAME, resolveAgentId } from "./project-marker.mjs";

/**
 * One line of SessionStart context when this directory has no memory namespace
 * of its own, so the user learns `/ov-init` exists without being prompted.
 * Silent when a marker is present, when ov.conf sets an explicit agentId, or
 * when anything at all goes wrong — this must never block a session start.
 *
 * @returns {string | null}
 */
function unregisteredProjectNudge() {
  try {
    const { file, error } = readOvConf();
    if (error || !file) return null;

    const cc = file.claude_code || {};
    const identity = resolveAgentId({ cwd: process.cwd(), ovConfOverride: cc.agentId });
    if (identity.source !== "legacy") return null;

    return `This project has no OpenViking memory namespace of its own (no ${MARKER_FILENAME}), so its memories go to the shared "${identity.agentId}" namespace. Run /ov-init to give it private memories.`;
  } catch {
    return null;
  }
}

async function main() {
  try {
    const paths = getRuntimePaths();
    const expectedState = await computeSourceState(paths);
    await ensureRuntimeInstalled(paths, expectedState);
  } catch (err) {
    // A broken runtime install is worth reporting but must not swallow the
    // nudge below, which is the user's only hint that /ov-init exists.
    process.stderr.write(
      `[openviking-memory] Failed to prepare MCP runtime dependencies: ${err instanceof Error ? err.message : String(err)}\n`,
    );
  }

  const nudge = unregisteredProjectNudge();
  if (nudge) {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: nudge },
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
