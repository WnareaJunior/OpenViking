/**
 * The autostart safety net: a session must never be blocked because OpenViking
 * happened to be down, and ten sessions opening at once must not spawn ten
 * servers.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import {
  acquireStartLock,
  ensureServerRunning,
  isHealthy,
  spawnServer,
} from "../scripts/server-lifecycle.mjs";
import { makeSandbox, runScript, startStubServer } from "./helpers.mjs";

const sandbox = makeSandbox();
let stub;

before(async () => {
  stub = await startStubServer();
});

after(async () => {
  await stub?.close();
  sandbox.cleanup();
});

const baseUrl = () => `http://127.0.0.1:${stub.port}`;
const deadUrl = "http://127.0.0.1:1"; // reserved port, never listening

describe("isHealthy", () => {
  it("is true for a live server", async () => {
    assert.equal(await isHealthy(baseUrl()), true);
  });

  it("is false, not thrown, when nothing is listening", async () => {
    assert.equal(await isHealthy(deadUrl, 500), false);
  });

  it("is false, not thrown, for a malformed url", async () => {
    assert.equal(await isHealthy("not-a-url", 500), false);
  });
});

describe("acquireStartLock", () => {
  it("grants the lock and creates the file", () => {
    const path = join(sandbox.dir("lock-basic"), "server.lock");
    const release = acquireStartLock(path);
    assert.ok(release);
    assert.ok(existsSync(path));
    release();
    assert.equal(existsSync(path), false);
  });

  it("refuses a second holder while the first is fresh", () => {
    const path = join(sandbox.dir("lock-contended"), "server.lock");
    const release = acquireStartLock(path);
    assert.equal(acquireStartLock(path), null);
    release();
    // Freed again once released.
    const second = acquireStartLock(path);
    assert.ok(second);
    second();
  });

  it("breaks a stale lock left by a killed process", () => {
    const path = join(sandbox.dir("lock-stale"), "server.lock");
    writeFileSync(path, JSON.stringify({ pid: 999999, at: new Date(Date.now() - 3600_000).toISOString() }));

    const release = acquireStartLock(path, 60_000);
    assert.ok(release, "an hour-old lock must not block sessions forever");
    assert.equal(JSON.parse(readFileSync(path, "utf-8")).pid, process.pid);
    release();
  });

  it("breaks an unparsable lock", () => {
    const path = join(sandbox.dir("lock-corrupt"), "server.lock");
    writeFileSync(path, "not json");
    const release = acquireStartLock(path);
    assert.ok(release);
    release();
  });

  it("releasing twice is harmless", () => {
    const path = join(sandbox.dir("lock-double-release"), "server.lock");
    const release = acquireStartLock(path);
    release();
    release();
  });
});

describe("spawnServer", () => {
  it("captures a missing executable instead of crashing the process", async () => {
    // An unhandled 'error' on a ChildProcess kills the whole process. In a
    // SessionStart hook that means a user without openviking-server on PATH
    // cannot start a session at all.
    const result = spawnServer({ command: "definitely-not-a-real-binary-xyz" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match(result.spawnError() ?? "", /ENOENT/);
  });

  it("detaches the child so it outlives this process", () => {
    const result = spawnServer({ command: process.execPath, args: ["-e", "setTimeout(()=>{},50)"] });
    assert.equal(result.ok, true);
    assert.equal(typeof result.pid, "number");
    assert.equal(result.spawnError(), null);
  });
});

describe("ensureServerRunning", () => {
  it("does nothing when the server is already up", async () => {
    const result = await ensureServerRunning({ baseUrl: baseUrl() });
    assert.equal(result.status, "already-running");
  });

  it("starts the server and reports how long it waited", async () => {
    // Stand in for openviking-server with a node one-liner that serves /health.
    const port = 45000 + (process.pid % 1000);
    const result = await ensureServerRunning({
      baseUrl: `http://127.0.0.1:${port}`,
      readyTimeoutMs: 10000,
      pollMs: 100,
      command: process.execPath,
      args: [
        "-e",
        `require("node:http").createServer((q,s)=>{s.writeHead(200,{"Content-Type":"application/json"});s.end('{"status":"ok"}')}).listen(${port},"127.0.0.1");setTimeout(()=>process.exit(0),8000)`,
      ],
      lockFile: join(sandbox.dir("start-real"), "server.lock"),
    });

    assert.equal(result.status, "started");
    assert.ok(result.waitedMs >= 0);
  });

  it("reports a timeout rather than hanging when the server never answers", async () => {
    const result = await ensureServerRunning({
      baseUrl: deadUrl,
      readyTimeoutMs: 1200,
      pollMs: 200,
      command: process.execPath,
      args: ["-e", "setTimeout(()=>{}, 5000)"],
      lockFile: join(sandbox.dir("start-timeout"), "server.lock"),
    });
    assert.equal(result.status, "timeout");
  });

  it("gives up promptly on a command that does not exist", async () => {
    const startedAt = Date.now();
    const result = await ensureServerRunning({
      baseUrl: deadUrl,
      readyTimeoutMs: 30000,
      pollMs: 100,
      command: "definitely-not-a-real-binary-xyz",
      lockFile: join(sandbox.dir("start-nocmd"), "server.lock"),
    });

    assert.equal(result.status, "spawn-failed");
    assert.match(result.detail, /ENOENT/);
    // Must not sit out the full 30s timeout waiting for a binary that is not there.
    assert.ok(Date.now() - startedAt < 5000, `took ${Date.now() - startedAt}ms`);
  });

  it("releases the lock even when starting fails", async () => {
    const lockFile = join(sandbox.dir("start-lock-released"), "server.lock");
    await ensureServerRunning({
      baseUrl: deadUrl,
      readyTimeoutMs: 800,
      pollMs: 200,
      command: process.execPath,
      args: ["-e", ""],
      lockFile,
    });
    assert.equal(existsSync(lockFile), false, "a failed start must not leave the lock behind");
  });

  it("concurrent sessions start at most one server", async () => {
    const lockFile = join(sandbox.dir("start-concurrent"), "server.lock");
    const port = 46000 + (process.pid % 1000);
    let spawnCount = 0;

    const attempt = () =>
      ensureServerRunning({
        baseUrl: `http://127.0.0.1:${port}`,
        readyTimeoutMs: 8000,
        pollMs: 100,
        command: process.execPath,
        args: [
          "-e",
          `${(spawnCount += 1, "")}require("node:http").createServer((q,s)=>{s.writeHead(200,{"Content-Type":"application/json"});s.end('{"status":"ok"}')}).listen(${port},"127.0.0.1");setTimeout(()=>process.exit(0),6000)`,
        ],
        lockFile,
      });

    const results = await Promise.all([attempt(), attempt(), attempt()]);
    const statuses = results.map((r) => r.status);

    // Exactly one session does the starting; the others adopt its server.
    assert.equal(statuses.filter((s) => s === "started").length, 1, `got ${statuses}`);
    assert.ok(statuses.every((s) => ["started", "started-by-other", "already-running"].includes(s)));
  });
});

describe("SessionStart hook with autostart", () => {
  async function bootstrap(cwd, conf) {
    sandbox.writeConf(conf);
    return runScript("bootstrap-runtime.mjs", {
      cwd,
      env: sandbox.env({ CLAUDE_PLUGIN_ROOT: sandbox.dir("no-plugin-root") }),
    });
  }

  it("says nothing about the server when it is already healthy", async () => {
    const project = sandbox.dir("autostart-healthy");
    writeFileSync(join(project, ".ovproject"), JSON.stringify({ projectId: "aaaaaaaaaa", name: "x" }));

    const { stdout } = await bootstrap(project, { server: { host: "127.0.0.1", port: stub.port } });
    assert.equal(stdout.trim(), "", "a healthy server must add no context");
  });

  it("tells the user when the server could not be started", async () => {
    const project = sandbox.dir("autostart-broken");
    writeFileSync(join(project, ".ovproject"), JSON.stringify({ projectId: "bbbbbbbbbb", name: "y" }));

    const { stdout, code } = await bootstrap(project, {
      server: { host: "127.0.0.1", port: 1 },
      claude_code: { serverCommand: "definitely-not-a-real-binary-xyz" },
    });

    assert.equal(code, 0, "a dead server must never fail the session start");
    const context = JSON.parse(stdout).hookSpecificOutput.additionalContext;
    assert.match(context, /OpenViking/);
    assert.match(context, /doctor|PATH/);
  });

  it("can be turned off with autoStartServer:false", async () => {
    const project = sandbox.dir("autostart-disabled");
    writeFileSync(join(project, ".ovproject"), JSON.stringify({ projectId: "cccccccccc", name: "z" }));

    const { stdout } = await bootstrap(project, {
      server: { host: "127.0.0.1", port: 1 },
      claude_code: { autoStartServer: false },
    });
    assert.equal(stdout.trim(), "");
  });

  it("still nudges about /ov-init when the server is down", async () => {
    const project = sandbox.dir("autostart-unregistered");
    const { stdout } = await bootstrap(project, {
      server: { host: "127.0.0.1", port: 1 },
      claude_code: { autoStartServer: false },
    });
    assert.match(JSON.parse(stdout).hookSpecificOutput.additionalContext, /\/ov-init/);
  });
});
