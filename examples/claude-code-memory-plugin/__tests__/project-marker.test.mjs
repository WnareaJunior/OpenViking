import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
  LEGACY_AGENT_ID,
  composeAgentId,
  findNearestMarker,
  readMarker,
  resolveAgentId,
  slugify,
} from "../scripts/project-marker.mjs";
import { makeSandbox } from "./helpers.mjs";

const sandbox = makeSandbox();
after(() => sandbox.cleanup());

function marker(dir, contents) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".ovproject"), typeof contents === "string" ? contents : JSON.stringify(contents));
  return dir;
}

describe("slugify", () => {
  it("keeps lowercase letters, digits and dashes", () => {
    assert.equal(slugify("My App"), "my-app");
    assert.equal(slugify("OpenViking_2.0!"), "openviking-2-0");
    assert.equal(slugify("  --Trim--  "), "trim");
  });

  it("falls back to 'project' when nothing survives", () => {
    assert.equal(slugify(""), "project");
    assert.equal(slugify("!!!"), "project");
    assert.equal(slugify(undefined), "project");
  });

  it("truncates without leaving a trailing dash", () => {
    const slug = slugify("a".repeat(31) + " b");
    assert.ok(slug.length <= 32);
    assert.ok(!slug.endsWith("-"));
  });
});

describe("composeAgentId", () => {
  it("is cc-<slug>-<projectId>", () => {
    assert.equal(composeAgentId("My App", "a1b2c3d4e5"), "cc-my-app-a1b2c3d4e5");
  });
});

describe("findNearestMarker", () => {
  it("finds a marker in the starting directory", () => {
    const root = marker(sandbox.dir("find-self"), { projectId: "aaaaaaaaaa", name: "self" });
    assert.equal(findNearestMarker(root)?.dir, root);
  });

  it("walks up to find an ancestor's marker", () => {
    const root = marker(sandbox.dir("find-up"), { projectId: "bbbbbbbbbb", name: "up" });
    const deep = sandbox.dir("find-up", "src", "lib", "nested");
    assert.equal(findNearestMarker(deep)?.dir, root);
  });

  it("returns null when no marker exists up to the filesystem root", () => {
    assert.equal(findNearestMarker(sandbox.dir("find-none", "a", "b")), null);
  });
});

describe("resolveAgentId", () => {
  it("uses the nearest marker when several are nested (monorepo package wins)", () => {
    marker(sandbox.dir("mono"), { projectId: "1111111111", name: "repo" });
    const pkg = marker(sandbox.dir("mono", "packages", "app"), { projectId: "2222222222", name: "app" });
    const deep = sandbox.dir("mono", "packages", "app", "src");

    assert.equal(resolveAgentId({ cwd: deep }).agentId, "cc-app-2222222222");
    assert.equal(resolveAgentId({ cwd: pkg }).agentId, "cc-app-2222222222");
    assert.equal(resolveAgentId({ cwd: sandbox.dir("mono", "docs") }).agentId, "cc-repo-1111111111");
  });

  it("falls back to the legacy shared namespace with no marker", () => {
    const result = resolveAgentId({ cwd: sandbox.dir("unregistered") });
    assert.equal(result.agentId, LEGACY_AGENT_ID);
    assert.equal(result.source, "legacy");
    assert.deepEqual(result.warnings, []);
  });

  it("treats a malformed marker as absent and warns once", () => {
    const dir = marker(sandbox.dir("malformed"), "{ not json");
    const result = resolveAgentId({ cwd: dir });
    assert.equal(result.agentId, LEGACY_AGENT_ID);
    assert.equal(result.source, "legacy");
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /malformed JSON/);
  });

  it("treats a marker with an invalid projectId as absent", () => {
    for (const contents of [{ name: "no-id" }, { projectId: "not-hex!", name: "x" }, { projectId: "", name: "x" }]) {
      const dir = marker(sandbox.dir(`bad-id-${Math.random().toString(36).slice(2)}`), contents);
      const result = resolveAgentId({ cwd: dir });
      assert.equal(result.agentId, LEGACY_AGENT_ID, `expected legacy for ${JSON.stringify(contents)}`);
      assert.equal(result.warnings.length, 1);
    }
  });

  it("lets an explicit ov.conf agentId beat a marker", () => {
    const dir = marker(sandbox.dir("override"), { projectId: "3333333333", name: "ignored" });
    const result = resolveAgentId({ cwd: dir, ovConfOverride: "my-fixed-agent" });
    assert.equal(result.agentId, "my-fixed-agent");
    assert.equal(result.source, "override");
    assert.equal(result.projectRoot, null);
  });

  it("ignores a blank override", () => {
    const dir = marker(sandbox.dir("blank-override"), { projectId: "4444444444", name: "real" });
    assert.equal(resolveAgentId({ cwd: dir, ovConfOverride: "   " }).agentId, "cc-real-4444444444");
  });

  it("reports the project root and id it resolved from", () => {
    const root = marker(sandbox.dir("reported"), { projectId: "5555555555", name: "Reported App" });
    const result = resolveAgentId({ cwd: sandbox.dir("reported", "deep") });
    assert.equal(result.source, "marker");
    assert.equal(result.projectRoot, root);
    assert.equal(result.projectId, "5555555555");
    assert.equal(result.projectName, "Reported App");
  });
});

describe("readMarker", () => {
  it("reports unreadable markers instead of throwing", () => {
    const result = readMarker(join(sandbox.dir("missing"), ".ovproject"));
    assert.equal(result.projectId, undefined);
    assert.match(result.warning, /unreadable marker/);
  });

  it("rejects a JSON array", () => {
    const dir = marker(sandbox.dir("array-marker"), []);
    assert.match(readMarker(join(dir, ".ovproject")).warning, /not a JSON object/);
  });

  it("defaults a missing name to 'project'", () => {
    const dir = marker(sandbox.dir("no-name"), { projectId: "6666666666" });
    assert.equal(readMarker(join(dir, ".ovproject")).name, "project");
  });
});
