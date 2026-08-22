/**
 * Make sure an OpenViking server is running, without the user thinking about it.
 *
 * The intended setup is a machine-wide daemon registered by
 * `openviking-server service install`. This module is the safety net for
 * everything else: the daemon was never installed, it crashed past its restart
 * limit, or the user is on Windows where there is no supervisor yet. In those
 * cases a Claude Code session starts the server itself and adopts it.
 *
 * Two things keep that safe:
 *   - a lockfile, so ten sessions opening at once spawn one server, not ten;
 *   - `detached` + `unref`, so the server outlives the hook that started it.
 *
 * Node stdlib only. Every failure is reported, never thrown — a session must
 * start even when OpenViking cannot.
 */

import { spawn } from "node:child_process";
import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const LOCK_STALE_MS = 2 * 60 * 1000;
const HEALTH_TIMEOUT_MS = 1500;

export function stateDir() {
  return join(homedir(), ".openviking");
}

export function lockPath() {
  return join(stateDir(), "server-start.lock");
}

export function serverLogPath() {
  return join(stateDir(), "logs", "server.autostart.log");
}

/** @returns {Promise<boolean>} */
export async function isHealthy(baseUrl, timeoutMs = HEALTH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: controller.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Exclusive-create lock. Returns a release function, or null if another
 * process holds a fresh lock.
 *
 * @returns {(() => void) | null}
 */
export function acquireStartLock(path = lockPath(), staleMs = LOCK_STALE_MS) {
  mkdirSync(dirname(path), { recursive: true });

  const claim = () => {
    // wx fails if the file exists — the atomic part.
    const fd = openSync(path, "wx");
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    } finally {
      closeSync(fd);
    }
    return () => {
      try {
        unlinkSync(path);
      } catch { /* already gone */ }
    };
  };

  try {
    return claim();
  } catch (err) {
    if (err?.code !== "EEXIST") return null;
  }

  // A lock left behind by a killed process would otherwise block every future
  // session, so time it out.
  let age = Infinity;
  try {
    age = Date.now() - Date.parse(JSON.parse(readFileSync(path, "utf-8")).at);
  } catch { /* unparsable — treat as stale */ }

  if (!(age >= 0) || age > staleMs) {
    try {
      rmSync(path, { force: true });
      return claim();
    } catch { /* lost the race to another session */ }
  }
  return null;
}

/**
 * Spawn `openviking-server` detached, so it survives this hook exiting.
 *
 * A missing executable is reported through the child's `error` event, not by
 * throwing. That event MUST be listened for: an unhandled `error` on a
 * ChildProcess takes the whole process down, which for a SessionStart hook
 * means a user with no `openviking-server` on PATH cannot start a session.
 * `spawnError()` exposes it so callers can give up early instead of polling
 * for a server that will never exist.
 *
 * @returns {{ ok: boolean, pid?: number, error?: string, spawnError: () => string | null }}
 */
export function spawnServer({ command = "openviking-server", args = [], env = process.env } = {}) {
  let out;
  try {
    mkdirSync(dirname(serverLogPath()), { recursive: true });
    out = openSync(serverLogPath(), "a");
  } catch {
    out = "ignore";
  }

  const closeOut = () => {
    if (typeof out === "number") {
      try { closeSync(out); } catch { /* already closed */ }
    }
  };

  let asyncError = null;
  const spawnError = () => asyncError;

  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: ["ignore", out, out],
      env,
    });
    child.on("error", (err) => {
      asyncError = err?.message || String(err);
    });
    child.unref();
    closeOut();
    return { ok: true, pid: child.pid, spawnError };
  } catch (err) {
    closeOut();
    const message = err?.message || String(err);
    asyncError = message;
    return { ok: false, error: message, spawnError };
  }
}

/**
 * Health-check, and start the server if it is down.
 *
 * @param {{ baseUrl: string, readyTimeoutMs?: number, pollMs?: number,
 *           command?: string, args?: string[], env?: NodeJS.ProcessEnv,
 *           lockFile?: string }} options
 * @returns {Promise<{ status: "already-running"|"started"|"started-by-other"|"timeout"|"spawn-failed"|"busy",
 *                     detail?: string, waitedMs?: number }>}
 */
export async function ensureServerRunning(options) {
  const {
    baseUrl,
    readyTimeoutMs = 60000,
    pollMs = 500,
    command,
    args,
    env,
    lockFile = lockPath(),
  } = options;

  if (await isHealthy(baseUrl)) return { status: "already-running" };

  const release = acquireStartLock(lockFile);
  if (!release) {
    // Another session is already starting one — wait for its server rather
    // than racing it.
    const deadline = Date.now() + readyTimeoutMs;
    while (Date.now() < deadline) {
      await wait(pollMs);
      if (await isHealthy(baseUrl)) return { status: "started-by-other" };
    }
    return { status: "busy", detail: "another session is still starting the server" };
  }

  try {
    // Re-check under the lock: the holder we just waited out may have finished.
    if (await isHealthy(baseUrl)) return { status: "already-running" };

    const spawned = spawnServer({ command, args, env });
    if (!spawned.ok) return { status: "spawn-failed", detail: spawned.error };

    const startedAt = Date.now();
    while (Date.now() - startedAt < readyTimeoutMs) {
      await wait(pollMs);
      if (await isHealthy(baseUrl)) {
        return { status: "started", waitedMs: Date.now() - startedAt };
      }
      // e.g. ENOENT — no point waiting out the full timeout for a binary that
      // does not exist.
      const failure = spawned.spawnError();
      if (failure) return { status: "spawn-failed", detail: failure };
    }
    return {
      status: "timeout",
      detail: `server did not answer within ${Math.round(readyTimeoutMs / 1000)}s`,
      waitedMs: Date.now() - startedAt,
    };
  } finally {
    release();
  }
}
