import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { makeSandbox, runScript } from "./helpers.mjs";

const sandbox = makeSandbox();
after(() => sandbox.cleanup());

async function init(projectPath, extraArgs = []) {
  const result = await runScript("project-init.mjs", {
    env: sandbox.env(),
    args: ["--path", projectPath, "--json", ...extraArgs],
  });
  assert.equal(result.code, 0, `project-init failed: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

function readMarkerJson(projectPath) {
  return JSON.parse(readFileSync(join(projectPath, ".ovproject"), "utf-8"));
}

/** A bare-bones git repo — enough for the exclude logic, no git binary needed. */
function fakeGitRepo(dir) {
  mkdirSync(join(dir, ".git", "info"), { recursive: true });
  return dir;
}

describe("project-init", () => {
  it("writes a marker and reports the composed namespace", async () => {
    const project = sandbox.dir("init-basic");
    const result = await init(project, ["--name", "My App"]);

    assert.equal(result.status, "registered");
    assert.match(result.projectId, /^[0-9a-f]{10}$/);
    assert.equal(result.agentId, `cc-my-app-${result.projectId}`);

    const marker = readMarkerJson(project);
    assert.equal(marker.name, "My App");
    assert.equal(marker.projectId, result.projectId);
    assert.ok(Date.parse(marker.createdAt) > 0);
  });

  it("defaults the name to the directory basename", async () => {
    const project = sandbox.dir("init-default-name");
    const result = await init(project);
    assert.equal(result.name, "init-default-name");
    assert.equal(result.agentId, `cc-init-default-name-${result.projectId}`);
  });

  it("holds no memories or config — only the id card fields", async () => {
    const project = sandbox.dir("init-shape");
    await init(project);
    assert.deepEqual(Object.keys(readMarkerJson(project)).sort(), ["createdAt", "name", "projectId"]);
  });

  it("is idempotent: a second run reports the same id and changes nothing", async () => {
    const project = sandbox.dir("init-idempotent");
    const first = await init(project, ["--name", "Stable"]);
    const before = readFileSync(join(project, ".ovproject"), "utf-8");

    const second = await init(project, ["--name", "Different Name"]);
    assert.equal(second.status, "already-registered");
    assert.equal(second.projectId, first.projectId);
    assert.equal(second.agentId, first.agentId);
    assert.equal(readFileSync(join(project, ".ovproject"), "utf-8"), before);
  });

  it("--force mints a new project id", async () => {
    const project = sandbox.dir("init-force");
    const first = await init(project);
    const forced = await init(project, ["--force"]);

    assert.equal(forced.status, "replaced");
    assert.notEqual(forced.projectId, first.projectId);
    assert.equal(readMarkerJson(project).projectId, forced.projectId);
  });

  it("adds the marker to .git/info/exclude, idempotently", async () => {
    const project = fakeGitRepo(sandbox.dir("init-git"));
    const excludePath = join(project, ".git", "info", "exclude");
    writeFileSync(excludePath, "# existing rules\n*.log\n");

    const first = await init(project);
    assert.equal(first.git.status, "added");

    const afterFirst = readFileSync(excludePath, "utf-8");
    assert.ok(afterFirst.includes("# existing rules"), "must not clobber existing rules");
    assert.equal(afterFirst.match(/\.ovproject/g).length, 1);

    const second = await init(project, ["--force"]);
    assert.equal(second.git.status, "already-present");
    assert.equal(readFileSync(excludePath, "utf-8").match(/\.ovproject/g).length, 1);
  });

  it("creates the exclude file when the repo has none", async () => {
    const project = sandbox.dir("init-git-no-exclude");
    mkdirSync(join(project, ".git"), { recursive: true });

    const result = await init(project);
    assert.equal(result.git.status, "added");
    assert.equal(readFileSync(join(project, ".git", "info", "exclude"), "utf-8"), "/.ovproject\n");
  });

  it("appends a newline first when the exclude file lacks one", async () => {
    const project = fakeGitRepo(sandbox.dir("init-git-no-trailing-newline"));
    const excludePath = join(project, ".git", "info", "exclude");
    writeFileSync(excludePath, "*.log");

    await init(project);
    assert.equal(readFileSync(excludePath, "utf-8"), "*.log\n/.ovproject\n");
  });

  it("excludes a monorepo package by its repo-relative path", async () => {
    const repo = fakeGitRepo(sandbox.dir("init-mono"));
    const pkg = sandbox.dir("init-mono", "packages", "app");

    const result = await init(pkg);
    assert.equal(result.git.entry, "/packages/app/.ovproject");
    assert.ok(
      readFileSync(join(repo, ".git", "info", "exclude"), "utf-8").includes("/packages/app/.ovproject"),
    );
  });

  it("reports 'not-a-repo' outside git instead of failing", async () => {
    const result = await init(sandbox.dir("init-no-git"));
    assert.equal(result.git.status, "not-a-repo");
    assert.equal(result.registry.status, "written");
  });

  it("records each project once in the registry, replacing by path", async () => {
    const a = sandbox.dir("registry-a");
    const b = sandbox.dir("registry-b");
    await init(a, ["--name", "A"]);
    await init(b, ["--name", "B"]);
    const forcedA = await init(a, ["--force", "--name", "A2"]);

    const registry = JSON.parse(readFileSync(join(sandbox.home, ".openviking", "projects.json"), "utf-8"));
    assert.equal(registry.version, 1);

    const forA = registry.projects.filter((p) => p.path === a);
    assert.equal(forA.length, 1, "a re-registered project must not be duplicated");
    assert.equal(forA[0].projectId, forcedA.projectId);
    assert.equal(registry.projects.filter((p) => p.path === b).length, 1);
  });

  it("rewrites a corrupt registry rather than failing the init", async () => {
    writeFileSync(join(sandbox.home, ".openviking", "projects.json"), "{ broken");
    const result = await init(sandbox.dir("registry-corrupt"));
    assert.equal(result.registry.status, "written");
    assert.equal(result.registry.reset, true);
  });

  it("exits non-zero for a path that is not a directory", async () => {
    const result = await runScript("project-init.mjs", {
      env: sandbox.env(),
      args: ["--path", join(sandbox.root, "does-not-exist")],
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Not a directory/);
  });

  it("tells the user nothing was deleted or recomputed", async () => {
    const result = await runScript("project-init.mjs", {
      env: sandbox.env(),
      args: ["--path", sandbox.dir("init-message")],
    });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Nothing was deleted, re-indexed, or re-embedded/);
    assert.match(result.stdout, /User-scope memories/);
  });
});
