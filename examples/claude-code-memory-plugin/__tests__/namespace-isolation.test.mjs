/**
 * Milestone 1 acceptance, against a stubbed OpenViking HTTP API.
 *
 * The plugin only *selects* a namespace; the server enforces the blindness
 * between them. So what these tests can and must prove is that the right
 * namespace is selected on every surface — in particular that capture and
 * recall agree, since a mismatch would write memories where recall never
 * looks.
 */

import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { makeSandbox, runScript, startStubServer, writeTranscript } from "./helpers.mjs";

const sandbox = makeSandbox();
let stub;

const projects = {};
let sessionCounter = 0;

before(async () => {
  stub = await startStubServer({
    memories: [
      { uri: "viking://agent/memories/facts/stub.md", level: 2, score: 0.9, abstract: "stub memory", category: "facts" },
    ],
  });
  sandbox.writeConf({ server: { host: "127.0.0.1", port: stub.port } });

  for (const name of ["alpha", "beta"]) {
    const path = sandbox.dir(`proj-${name}`);
    const result = await runScript("project-init.mjs", {
      env: sandbox.env(),
      args: ["--path", path, "--name", name, "--json"],
    });
    assert.equal(result.code, 0, result.stderr);
    projects[name] = { path, ...JSON.parse(result.stdout) };
  }
  projects.unregistered = { path: sandbox.dir("proj-unregistered") };
});

after(async () => {
  await stub?.close();
  sandbox.cleanup();
});

/** Run auto-recall as the UserPromptSubmit hook would, from `cwd`. */
async function recall(cwd, prompt = "what did we decide about deployments?") {
  stub.reset();
  const result = await runScript("auto-recall.mjs", {
    env: sandbox.env(),
    stdin: JSON.stringify({ prompt, cwd, session_id: `s${++sessionCounter}` }),
  });
  assert.equal(result.code, 0, result.stderr);
  const agentIds = new Set(stub.agentIdsFor("/api/v1/search/find"));
  assert.equal(agentIds.size, 1, `recall used ${agentIds.size} namespaces: ${[...agentIds]}`);
  return { agentId: [...agentIds][0], stdout: result.stdout };
}

/** Run auto-capture as the Stop hook would, from `cwd`. */
async function capture(cwd, text = "Remember: we always deploy on Tuesdays, never on Fridays.") {
  stub.reset();
  const sessionId = `s${++sessionCounter}`;
  const transcript = writeTranscript(join(sandbox.root, `transcript-${sessionId}.jsonl`), text);
  const result = await runScript("auto-capture.mjs", {
    env: sandbox.env(),
    stdin: JSON.stringify({ transcript_path: transcript, cwd, session_id: sessionId }),
  });
  assert.equal(result.code, 0, result.stderr);
  const agentIds = new Set(stub.agentIdsFor("/api/v1/sessions"));
  assert.equal(agentIds.size, 1, `capture used ${agentIds.size} namespaces: ${[...agentIds]}`);
  return { agentId: [...agentIds][0], stdout: result.stdout };
}

describe("namespace isolation across projects", () => {
  it("captures into the namespace of the project the turn came from", async () => {
    assert.equal((await capture(projects.alpha.path)).agentId, projects.alpha.agentId);
    assert.equal((await capture(projects.beta.path)).agentId, projects.beta.agentId);
  });

  it("recalls from a different project under a different namespace", async () => {
    const fromAlpha = await recall(projects.alpha.path);
    const fromBeta = await recall(projects.beta.path);

    assert.equal(fromAlpha.agentId, projects.alpha.agentId);
    assert.equal(fromBeta.agentId, projects.beta.agentId);
    assert.notEqual(fromAlpha.agentId, fromBeta.agentId);
  });

  it("resolves the same namespace for capture and recall in one project", async () => {
    // The load-bearing invariant: memories written by the Stop hook must be
    // searchable by the UserPromptSubmit hook.
    for (const project of [projects.alpha, projects.beta]) {
      const captured = await capture(project.path);
      const recalled = await recall(project.path);
      assert.equal(captured.agentId, recalled.agentId);
      assert.equal(captured.agentId, project.agentId);
    }
  });

  it("resolves from a subdirectory the same as from the project root", async () => {
    const deep = sandbox.dir("proj-alpha", "src", "components");
    assert.equal((await recall(deep)).agentId, projects.alpha.agentId);
    assert.equal((await capture(deep)).agentId, projects.alpha.agentId);
  });

  it("leaves an unregistered project on the legacy shared namespace", async () => {
    assert.equal((await recall(projects.unregistered.path)).agentId, "claude-code");
    assert.equal((await capture(projects.unregistered.path)).agentId, "claude-code");
  });

  it("lets an ov.conf agentId override every project", async () => {
    sandbox.writeConf({
      server: { host: "127.0.0.1", port: stub.port },
      claude_code: { agentId: "my-fixed-agent" },
    });
    try {
      assert.equal((await recall(projects.alpha.path)).agentId, "my-fixed-agent");
      assert.equal((await capture(projects.beta.path)).agentId, "my-fixed-agent");
    } finally {
      sandbox.writeConf({ server: { host: "127.0.0.1", port: stub.port } });
    }
  });

  it("still injects recalled memories as hook context", async () => {
    const { stdout } = await recall(projects.alpha.path);
    const payload = JSON.parse(stdout);
    assert.equal(payload.decision, "approve");
    assert.match(payload.hookSpecificOutput.additionalContext, /<relevant-memories>/);
  });
});

describe("hook resilience", () => {
  it("approves the turn on an unparsable payload instead of blocking it", async () => {
    for (const script of ["auto-recall.mjs", "auto-capture.mjs"]) {
      const result = await runScript(script, { env: sandbox.env(), stdin: "not json" });
      assert.equal(result.code, 0, `${script} exited ${result.code}`);
      assert.equal(JSON.parse(result.stdout).decision, "approve");
    }
  });

  it("approves the turn when the payload carries no cwd", async () => {
    stub.reset();
    const result = await runScript("auto-recall.mjs", {
      cwd: projects.alpha.path,
      env: sandbox.env(),
      stdin: JSON.stringify({ prompt: "anything at all", session_id: "no-cwd" }),
    });
    assert.equal(result.code, 0);
    // Falls back to the hook process's own directory.
    assert.deepEqual([...new Set(stub.agentIdsFor("/api/v1/search/find"))], [projects.alpha.agentId]);
  });

  it("falls back to the legacy namespace when a marker is corrupt", async () => {
    const broken = sandbox.dir("proj-broken");
    writeFileSync(join(broken, ".ovproject"), "{ not json");
    try {
      assert.equal((await recall(broken)).agentId, "claude-code");
      assert.equal((await capture(broken)).agentId, "claude-code");
    } finally {
      rmSync(join(broken, ".ovproject"));
    }
  });
});

describe("SessionStart nudge", () => {
  async function bootstrap(cwd) {
    return runScript("bootstrap-runtime.mjs", {
      cwd,
      env: sandbox.env({ CLAUDE_PLUGIN_ROOT: sandbox.dir("no-such-plugin-root") }),
    });
  }

  it("suggests /ov-init in an unregistered project", async () => {
    const { stdout } = await bootstrap(projects.unregistered.path);
    const payload = JSON.parse(stdout);
    assert.equal(payload.hookSpecificOutput.hookEventName, "SessionStart");
    assert.match(payload.hookSpecificOutput.additionalContext, /\/ov-init/);
  });

  it("stays quiet in a registered project", async () => {
    assert.equal((await bootstrap(projects.alpha.path)).stdout.trim(), "");
  });

  it("stays quiet when ov.conf pins an agentId", async () => {
    sandbox.writeConf({
      server: { host: "127.0.0.1", port: stub.port },
      claude_code: { agentId: "my-fixed-agent" },
    });
    try {
      assert.equal((await bootstrap(projects.unregistered.path)).stdout.trim(), "");
    } finally {
      sandbox.writeConf({ server: { host: "127.0.0.1", port: stub.port } });
    }
  });
});

describe("ov-status", () => {
  async function status(cwd) {
    const result = await runScript("project-status.mjs", {
      env: sandbox.env(),
      args: ["--path", cwd, "--json", "--no-health"],
    });
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  it("reports a registered project as isolated", async () => {
    const result = await status(projects.alpha.path);
    assert.equal(result.isolated, true);
    assert.equal(result.agentId, projects.alpha.agentId);
    assert.equal(result.source, "marker");
  });

  it("reports an unregistered project as shared", async () => {
    const result = await status(projects.unregistered.path);
    assert.equal(result.isolated, false);
    assert.equal(result.source, "legacy");
    assert.equal(result.agentId, "claude-code");
  });

  it("flags a marker that an ov.conf override is shadowing", async () => {
    sandbox.writeConf({
      server: { host: "127.0.0.1", port: stub.port },
      claude_code: { agentId: "my-fixed-agent" },
    });
    try {
      const result = await status(projects.alpha.path);
      assert.equal(result.source, "override");
      assert.equal(result.warnings.length, 1);
      assert.match(result.warnings[0], /overrides it/);
    } finally {
      sandbox.writeConf({ server: { host: "127.0.0.1", port: stub.port } });
    }
  });
});
