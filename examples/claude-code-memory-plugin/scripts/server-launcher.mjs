/**
 * Lazy-start support for the OpenViking server (SessionStart hook).
 *
 * If the server is not answering /health when a session starts, spawn
 * `openviking-server` detached and poll readiness. A lockfile under
 * ~/.openviking/ prevents two concurrent sessions from double-spawning;
 * the loser of the lock race just polls health until the winner's server
 * comes up.
 *
 * Ported from examples/openclaw-plugin/process-manager.ts (health/poll
 * pattern), kept dependency-free for the hook path.
 */

import { openSync, closeSync, readFileSync, writeFileSync, unlinkSync, statSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";

export const DEFAULT_LOCK_PATH = join(homedir(), ".openviking", "cc-plugin-server-start.lock");
const LOCK_STALE_MS = 120_000;

/** GET /health with a hard timeout; true only on {status:"ok"}. */
export async function quickHealthCheck(baseUrl, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}/health`, { signal: controller.signal });
    if (!response.ok) return false;
    const body = await response.json().catch(() => ({}));
    return body?.status === "ok";
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Poll /health until ok or deadline. Returns true if healthy. */
export async function waitForHealth(baseUrl, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await quickHealthCheck(baseUrl, 1000)) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return false;
}

/**
 * Try to acquire the spawn lock. Returns true if this process should spawn
 * the server; false if another live process holds the lock. A lock older
 * than `staleMs` is treated as abandoned (crashed hook) and taken over.
 */
export function acquireStartLock(lockPath = DEFAULT_LOCK_PATH, staleMs = LOCK_STALE_MS) {
  mkdirSync(dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, String(process.pid));
      closeSync(fd);
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") return false;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
          unlinkSync(lockPath);
          continue; // retry the exclusive create
        }
      } catch {
        // Lock vanished between EEXIST and stat — retry.
        continue;
      }
      return false;
    }
  }
  return false;
}

export function releaseStartLock(lockPath = DEFAULT_LOCK_PATH) {
  try {
    unlinkSync(lockPath);
  } catch {
    // Already gone — fine.
  }
}

/** Spawn `openviking-server` fully detached, logging to ~/.openviking/logs. */
export function spawnServerDetached() {
  const bin = process.env.OPENVIKING_SERVER_BIN || "openviking-server";
  const logDir = join(homedir(), ".openviking", "logs");
  mkdirSync(logDir, { recursive: true });
  const logFd = openSync(join(logDir, "server-lazy-start.log"), "a");
  const child = spawn(bin, [], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  closeSync(logFd);
  return child;
}

/**
 * Ensure the OpenViking server is reachable, spawning it if needed.
 *
 * @returns {Promise<{status: "already-running"|"started"|"waited"|"failed", detail?: string}>}
 */
export async function ensureServerRunning({
  baseUrl,
  lockPath = DEFAULT_LOCK_PATH,
  readyTimeoutMs = 60_000,
  spawnFn = spawnServerDetached,
} = {}) {
  if (await quickHealthCheck(baseUrl, 1500)) {
    return { status: "already-running" };
  }

  if (!acquireStartLock(lockPath)) {
    // Another session is already starting the server — just wait for it.
    const healthy = await waitForHealth(baseUrl, readyTimeoutMs);
    return healthy
      ? { status: "waited" }
      : { status: "failed", detail: "server did not become healthy (started by another session)" };
  }

  try {
    let child;
    try {
      child = spawnFn();
    } catch (err) {
      return { status: "failed", detail: `spawn failed: ${err?.message || err}` };
    }

    let exited = false;
    child.once?.("error", () => {
      exited = true;
    });
    child.once?.("exit", () => {
      exited = true;
    });

    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      if (await quickHealthCheck(baseUrl, 1000)) return { status: "started" };
      if (exited) {
        return { status: "failed", detail: "openviking-server exited before becoming healthy" };
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return { status: "failed", detail: `server not healthy after ${readyTimeoutMs / 1000}s` };
  } finally {
    releaseStartLock(lockPath);
  }
}
