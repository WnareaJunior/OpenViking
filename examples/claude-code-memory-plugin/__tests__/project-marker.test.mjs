import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findNearestMarker,
  readMarker,
  slugify,
  composeAgentId,
  resolveAgentId,
  LEGACY_AGENT_ID,
  MARKER_FILENAME,
} from "../scripts/project-marker.mjs";

let root;
const originalEnv = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ov-marker-test-"));
  // Hermetic by default: never let the warn-once logger read the real
  // developer machine's ov.conf/debug log. Tests that specifically exercise
  // the warning path opt back in explicitly.
  delete process.env.OPENVIKING_DEBUG;
  process.env.OPENVIKING_CONFIG_FILE = join(root, "nonexistent-ov.conf");
  process.env.OPENVIKING_DEBUG_LOG = join(root, "unused-debug.log");
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(root, { recursive: true, force: true });
});

function writeMarker(dir, marker) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, MARKER_FILENAME), JSON.stringify(marker));
}

describe("slugify / composeAgentId", () => {
  it("lowercases and replaces non-alphanumerics with dashes", () => {
    expect(slugify("My Cool Project!!")).toBe("my-cool-project");
  });

  it("trims leading/trailing dashes", () => {
    expect(slugify("--foo--")).toBe("foo");
  });

  it("falls back to 'project' for an empty/unslugifiable name", () => {
    expect(slugify("")).toBe("project");
    expect(slugify("!!!")).toBe("project");
  });

  it("composes cc-<slug>-<projectId>", () => {
    expect(composeAgentId("My App", "abc123")).toBe("cc-my-app-abc123");
  });
});

describe("findNearestMarker", () => {
  it("finds a marker in the start directory itself", () => {
    writeMarker(root, { projectId: "p1", name: "root-proj", createdAt: "2026-01-01T00:00:00Z" });
    expect(findNearestMarker(root)).toBe(root);
  });

  it("returns null when no marker exists anywhere up to the fs root", () => {
    const nested = join(root, "a", "b", "c");
    mkdirSync(nested, { recursive: true });
    expect(findNearestMarker(nested)).toBeNull();
  });

  it("nested markers: the nearest one (closest ancestor) wins", () => {
    const outer = join(root, "monorepo");
    const inner = join(outer, "packages", "app");
    mkdirSync(inner, { recursive: true });
    writeMarker(outer, { projectId: "outer-id", name: "monorepo", createdAt: null });
    writeMarker(inner, { projectId: "inner-id", name: "app", createdAt: null });

    const deepDir = join(inner, "src", "components");
    mkdirSync(deepDir, { recursive: true });

    expect(findNearestMarker(deepDir)).toBe(inner);
  });
});

describe("readMarker", () => {
  it("returns null (no warning) when the marker file is simply absent", () => {
    expect(readMarker(root)).toBeNull();
  });

  it("parses a valid marker", () => {
    writeMarker(root, { projectId: "abc12", name: "demo", createdAt: "2026-01-01T00:00:00Z" });
    expect(readMarker(root)).toEqual({ projectId: "abc12", name: "demo", createdAt: "2026-01-01T00:00:00Z" });
  });

  it("treats malformed JSON as absent", () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, MARKER_FILENAME), "{not json");
    expect(readMarker(root)).toBeNull();
  });

  it("treats a marker missing required fields as absent", () => {
    writeMarker(root, { name: "no-id" });
    expect(readMarker(root)).toBeNull();
  });

  it("logs exactly one warning to the debug log when a marker is malformed", () => {
    const logPath = join(root, "debug.log");
    process.env.OPENVIKING_DEBUG = "1";
    process.env.OPENVIKING_DEBUG_LOG = logPath;

    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, MARKER_FILENAME), "{not json");

    expect(readMarker(root)).toBeNull();

    const lines = readFileSync(logPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ hook: "project-marker", stage: "read_marker_malformed" });
  });

  it("does not write to the debug log when OPENVIKING_DEBUG is not set", () => {
    const logPath = join(root, "debug.log");
    delete process.env.OPENVIKING_DEBUG;
    // Point at a nonexistent config file so this is deterministic regardless
    // of whether the host machine's real ~/.openviking/ov.conf sets
    // claude_code.debug=true.
    process.env.OPENVIKING_CONFIG_FILE = join(root, "nonexistent-ov.conf");
    process.env.OPENVIKING_DEBUG_LOG = logPath;

    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, MARKER_FILENAME), "{not json");

    expect(readMarker(root)).toBeNull();
    expect(() => readFileSync(logPath, "utf-8")).toThrow();
  });
});

describe("resolveAgentId", () => {
  it("no marker anywhere -> legacy agent id (today's behavior, zero breakage)", () => {
    const nested = join(root, "unregistered");
    mkdirSync(nested, { recursive: true });
    const result = resolveAgentId({ cwd: nested });
    expect(result.agentId).toBe(LEGACY_AGENT_ID);
    expect(result.source).toBe("legacy");
  });

  it("marker present -> composed agent id from marker", () => {
    writeMarker(root, { projectId: "deadbeef01", name: "my-app", createdAt: null });
    const result = resolveAgentId({ cwd: root });
    expect(result.agentId).toBe("cc-my-app-deadbeef01");
    expect(result.source).toBe("marker");
  });

  it("malformed marker -> legacy agent id", () => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, MARKER_FILENAME), "not json at all");
    const result = resolveAgentId({ cwd: root });
    expect(result.agentId).toBe(LEGACY_AGENT_ID);
    expect(result.source).toBe("legacy");
  });

  it("ov.conf override beats a present marker", () => {
    writeMarker(root, { projectId: "deadbeef01", name: "my-app", createdAt: null });
    const result = resolveAgentId({ cwd: root, ovConfOverride: "pinned-agent-id" });
    expect(result.agentId).toBe("pinned-agent-id");
    expect(result.source).toBe("override");
  });

  it("ov.conf override applies even with no marker at all", () => {
    const result = resolveAgentId({ cwd: root, ovConfOverride: "pinned-agent-id" });
    expect(result.agentId).toBe("pinned-agent-id");
    expect(result.source).toBe("override");
  });

  it("nested markers: resolution walks up and uses the nearest", () => {
    const outer = join(root, "monorepo");
    const inner = join(outer, "packages", "app");
    mkdirSync(inner, { recursive: true });
    writeMarker(outer, { projectId: "outer-id", name: "monorepo", createdAt: null });
    writeMarker(inner, { projectId: "inner-id", name: "app", createdAt: null });

    const result = resolveAgentId({ cwd: inner });
    expect(result.agentId).toBe("cc-app-inner-id");
  });
});
