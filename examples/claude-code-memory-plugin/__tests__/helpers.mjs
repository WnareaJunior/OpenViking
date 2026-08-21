/**
 * Shared test helpers: throwaway HOME sandboxes, a stub OpenViking HTTP API,
 * and a runner for the hook scripts.
 *
 * The stub matters more than it looks — it is what lets these tests assert
 * real namespace isolation (the `X-OpenViking-Agent` header each hook sends)
 * without a running OpenViking server or an embedding model.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const SCRIPTS = join(PLUGIN_ROOT, "scripts");

/** A temp dir that acts as $HOME, auto-removed by the returned cleanup(). */
export function makeSandbox() {
  const root = mkdtempSync(join(tmpdir(), "ov-plugin-test-"));
  const home = join(root, "home");
  mkdirSync(join(home, ".openviking"), { recursive: true });
  return {
    root,
    home,
    dir(...parts) {
      const p = join(root, ...parts);
      mkdirSync(p, { recursive: true });
      return p;
    },
    writeConf(config) {
      const path = join(home, ".openviking", "ov.conf");
      writeFileSync(path, JSON.stringify(config, null, 2));
      return path;
    },
    env(extra = {}) {
      return {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: join(root, "tmp"),
        OPENVIKING_CONFIG_FILE: join(home, ".openviking", "ov.conf"),
        OPENVIKING_DEBUG: "0",
        ...extra,
      };
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/**
 * Minimal stand-in for the OpenViking HTTP API. Records every request with the
 * agent header the client sent, which is the thing under test.
 */
export async function startStubServer({ memories = [] } = {}) {
  const requests = [];

  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://localhost");
      requests.push({
        method: req.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        agentId: req.headers["x-openviking-agent"] ?? null,
        apiKey: req.headers["x-api-key"] ?? null,
        body: body ? JSON.parse(body) : null,
      });

      const json = (payload) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (url.pathname === "/health") return json({ status: "ok" });
      if (url.pathname === "/api/v1/system/status") return json({ user: "default" });
      if (url.pathname === "/api/v1/fs/ls") return json([]);
      if (url.pathname === "/api/v1/search/find") return json({ memories });
      if (url.pathname === "/api/v1/content/read") return json({ result: "stub memory content" });
      if (url.pathname === "/api/v1/sessions" && req.method === "POST") return json({ session_id: "stub-session" });
      if (url.pathname.endsWith("/messages")) return json({});
      if (url.pathname.endsWith("/extract")) return json([{ uri: "viking://agent/memories/x.md" }]);
      return json({});
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  return {
    port,
    requests,
    /** Requests that carried an agent header, i.e. real namespace-scoped calls. */
    agentIdsFor(pathname) {
      return requests.filter((r) => r.path === pathname).map((r) => r.agentId);
    },
    reset() {
      requests.length = 0;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Run a plugin script with a JSON payload on stdin, like Claude Code does. */
export function runScript(scriptName, { stdin = "", env = process.env, cwd = PLUGIN_ROOT, args = [] } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(SCRIPTS, scriptName), ...args], { cwd, env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(stdin);
  });
}

/** A Claude Code transcript (JSONL) with one capturable user turn. */
export function writeTranscript(path, text) {
  writeFileSync(path, `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
  return path;
}
