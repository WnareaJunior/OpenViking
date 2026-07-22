/**
 * Integration-style test (M1 acceptance criteria in
 * explaining/v1-agent-handoff.md): stubs the OpenViking HTTP API and asserts
 * that, with markers registered in two temp dirs A and B, auto-capture from
 * A and auto-recall from B use different X-OpenViking-Agent identities, and
 * auto-recall from A matches A's auto-capture identity (locked decision 7 —
 * capture and recall share one resolver).
 *
 * The plugin's OpenViking client is plain `fetch` against `baseUrl`
 * (scripts/config.mjs), so no server SDK/mocking library is needed — a
 * bare node:http stub is enough.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { composeAgentId } from "../scripts/project-marker.mjs";

const ROOT_DIR = join(new URL(".", import.meta.url).pathname, "..");
const AUTO_CAPTURE_SCRIPT = join(ROOT_DIR, "scripts", "auto-capture.mjs");
const AUTO_RECALL_SCRIPT = join(ROOT_DIR, "scripts", "auto-recall.mjs");

let workDir;
let server;
let baseUrl;
let requests;

beforeEach(async () => {
  workDir = mkdtempSync(join(tmpdir(), "ov-isolation-test-"));
  requests = [];
  ({ server, baseUrl } = await startStubServer());
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(workDir, { recursive: true, force: true });
});

function startStubServer() {
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        requests.push({ method: req.method, url: req.url, agentId: req.headers["x-openviking-agent"] || null });

        res.setHeader("Content-Type", "application/json");
        const url = req.url || "";

        if (url === "/health") return res.end(JSON.stringify({ status: "ok" }));
        if (url === "/api/v1/system/status") return res.end(JSON.stringify({ result: { user: "default" } }));
        if (url.startsWith("/api/v1/fs/ls")) return res.end(JSON.stringify({ result: [] }));
        if (url === "/api/v1/search/find") return res.end(JSON.stringify({ result: { memories: [] } }));
        if (url === "/api/v1/sessions" && req.method === "POST") {
          return res.end(JSON.stringify({ result: { session_id: "sess-1" } }));
        }
        if (/^\/api\/v1\/sessions\/[^/]+\/messages$/.test(url)) return res.end(JSON.stringify({ result: {} }));
        if (/^\/api\/v1\/sessions\/[^/]+\/extract$/.test(url)) return res.end(JSON.stringify({ result: [] }));
        if (/^\/api\/v1\/sessions\/[^/]+$/.test(url) && req.method === "DELETE") {
          return res.end(JSON.stringify({ result: {} }));
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ status: "error", error: { message: "not found" } }));
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({ server: srv, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function writeOvConf() {
  const url = new URL(baseUrl);
  const path = join(workDir, "ov.conf");
  writeFileSync(path, JSON.stringify({ server: { host: url.hostname, port: Number(url.port) } }));
  return path;
}

function registerProject(name, projectId) {
  const dir = mkdtempSync(join(workDir, `${name}-`));
  writeFileSync(join(dir, ".ovproject"), JSON.stringify({ projectId, name, createdAt: "2026-01-01T00:00:00Z" }));
  return dir;
}

// IMPORTANT: async spawn, not spawnSync. The stub server lives in this same
// process — spawnSync would block this process's event loop, and the
// server would never be able to accept the child's HTTP requests
// (a self-deadlock, only broken by the child's own fetch timeout).
function runScript(scriptPath, input, ovConfPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, OPENVIKING_CONFIG_FILE: ovConfPath, OPENVIKING_DEBUG: "" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => {
      if (status !== 0) {
        reject(new Error(`${scriptPath} exited ${status}\nstdout: ${stdout}\nstderr: ${stderr}`));
        return;
      }
      resolve({ stdout, stderr });
    });
    child.stdin.write(JSON.stringify(input));
    child.stdin.end();
  });
}

function writeTranscript() {
  const path = join(workDir, "transcript.jsonl");
  writeFileSync(
    path,
    JSON.stringify({ role: "user", content: "remember I always prefer dark mode and decided to use TypeScript" }) + "\n",
  );
  return path;
}

describe("capture/recall project isolation (M1 acceptance)", () => {
  it("capture from A and recall from B use different agent identities; recall from A matches A's capture identity", async () => {
    const ovConfPath = writeOvConf();
    const dirA = registerProject("project-a", "aaaa111122");
    const dirB = registerProject("project-b", "bbbb333344");
    const transcriptPath = writeTranscript();

    // Capture from project A
    await runScript(AUTO_CAPTURE_SCRIPT, { transcript_path: transcriptPath, session_id: "s1", cwd: dirA }, ovConfPath);
    const captureAgentIds = requests.map((r) => r.agentId).filter(Boolean);
    expect(captureAgentIds.length).toBeGreaterThan(0);
    const captureAgentIdA = captureAgentIds[0];
    expect(captureAgentIdA).toBe(composeAgentId("project-a", "aaaa111122"));

    requests.length = 0;

    // Recall from project B — must NOT reuse A's identity
    await runScript(AUTO_RECALL_SCRIPT, { prompt: "what do I prefer", cwd: dirB }, ovConfPath);
    const recallAgentIdsB = requests.map((r) => r.agentId).filter(Boolean);
    expect(recallAgentIdsB.length).toBeGreaterThan(0);
    const recallAgentIdB = recallAgentIdsB[0];
    expect(recallAgentIdB).toBe(composeAgentId("project-b", "bbbb333344"));
    expect(recallAgentIdB).not.toBe(captureAgentIdA);

    requests.length = 0;

    // Recall from project A — must match A's capture identity exactly
    await runScript(AUTO_RECALL_SCRIPT, { prompt: "what do I prefer", cwd: dirA }, ovConfPath);
    const recallAgentIdsA = requests.map((r) => r.agentId).filter(Boolean);
    const recallAgentIdA = recallAgentIdsA[0];
    expect(recallAgentIdA).toBe(captureAgentIdA);
  });

  it("an unregistered directory falls back to the shared legacy namespace", async () => {
    const ovConfPath = writeOvConf();
    const unregisteredDir = mkdtempSync(join(workDir, "unregistered-"));

    await runScript(AUTO_RECALL_SCRIPT, { prompt: "anything at all here", cwd: unregisteredDir }, ovConfPath);
    const agentIds = requests.map((r) => r.agentId).filter(Boolean);
    expect(agentIds[0]).toBe("claude-code");
  });
});
