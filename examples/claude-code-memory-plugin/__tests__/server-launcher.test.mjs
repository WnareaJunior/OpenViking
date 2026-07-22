import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireStartLock,
  releaseStartLock,
  ensureServerRunning,
} from "../scripts/server-launcher.mjs";

let dir;
let lockPath;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ov-launcher-"));
  lockPath = join(dir, "start.lock");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const BASE_URL = "http://127.0.0.1:19339";

function stubHealth(sequence) {
  // sequence: array of booleans consumed per fetch call; last value repeats.
  let i = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      const healthy = sequence[Math.min(i, sequence.length - 1)];
      i += 1;
      if (!healthy) throw new Error("ECONNREFUSED");
      return { ok: true, json: async () => ({ status: "ok" }) };
    }),
  );
}

function fakeChild() {
  return { once: () => {}, unref: () => {} };
}

describe("start lock", () => {
  it("acquires when absent, refuses when held, releases cleanly", () => {
    expect(acquireStartLock(lockPath)).toBe(true);
    expect(existsSync(lockPath)).toBe(true);
    expect(acquireStartLock(lockPath)).toBe(false);
    releaseStartLock(lockPath);
    expect(existsSync(lockPath)).toBe(false);
    expect(acquireStartLock(lockPath)).toBe(true);
  });

  it("takes over a stale lock", () => {
    writeFileSync(lockPath, "99999");
    const old = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(lockPath, old, old);
    expect(acquireStartLock(lockPath, 120_000)).toBe(true);
  });

  it("releasing a missing lock does not throw", () => {
    expect(() => releaseStartLock(lockPath)).not.toThrow();
  });
});

describe("ensureServerRunning", () => {
  it("returns already-running when health is up", async () => {
    stubHealth([true]);
    const spawnFn = vi.fn();
    const result = await ensureServerRunning({ baseUrl: BASE_URL, lockPath, spawnFn });
    expect(result.status).toBe("already-running");
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("spawns and waits until healthy", async () => {
    stubHealth([false, false, true]);
    const spawnFn = vi.fn(() => fakeChild());
    const result = await ensureServerRunning({
      baseUrl: BASE_URL,
      lockPath,
      spawnFn,
      readyTimeoutMs: 5000,
    });
    expect(result.status).toBe("started");
    expect(spawnFn).toHaveBeenCalledOnce();
    // Lock must be released afterwards.
    expect(existsSync(lockPath)).toBe(false);
  });

  it("does not spawn when another session holds the lock; waits for health instead", async () => {
    writeFileSync(lockPath, "12345"); // fresh lock held by "another session"
    stubHealth([false, false, true]);
    const spawnFn = vi.fn();
    const result = await ensureServerRunning({
      baseUrl: BASE_URL,
      lockPath,
      spawnFn,
      readyTimeoutMs: 5000,
    });
    expect(result.status).toBe("waited");
    expect(spawnFn).not.toHaveBeenCalled();
    // The other session's lock is left alone.
    expect(existsSync(lockPath)).toBe(true);
  });

  it("reports failure and releases the lock when the server never comes up", async () => {
    stubHealth([false]);
    const spawnFn = vi.fn(() => fakeChild());
    const result = await ensureServerRunning({
      baseUrl: BASE_URL,
      lockPath,
      spawnFn,
      readyTimeoutMs: 1200,
    });
    expect(result.status).toBe("failed");
    expect(existsSync(lockPath)).toBe(false);
  }, 10_000);
});
