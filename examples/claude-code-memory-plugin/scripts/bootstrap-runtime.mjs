import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  computeSourceState,
  ensureRuntimeInstalled,
  getRuntimePaths,
} from "./runtime-common.mjs";
import { resolveAgentId } from "./project-marker.mjs";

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
function readAgentIdOverrideLeniently() {
  try {
    const configPath = (process.env.OPENVIKING_CONFIG_FILE || join(homedir(), ".openviking", "ov.conf"))
      .replace(/^~/, homedir());
    const file = JSON.parse(readFileSync(configPath, "utf-8"));
    const val = file?.claude_code?.agentId;
    return typeof val === "string" && val.trim() ? val.trim() : null;
  } catch {
    return null;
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
