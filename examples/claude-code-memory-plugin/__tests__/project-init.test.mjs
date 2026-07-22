import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const SCRIPT_PATH = join(new URL(".", import.meta.url).pathname, "..", "scripts", "project-init.mjs");
const REGISTRY_PATH = join(homedir(), ".openviking", "projects.json");

let root;
let fakeHome;

function run(args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: "utf-8",
    env: { ...process.env, HOME: fakeHome },
  });
}

function readMarkerFile(dir) {
  return JSON.parse(readFileSync(join(dir, ".ovproject"), "utf-8"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ov-init-test-"));
  // Isolate the ~/.openviking/projects.json registry per test via a fake HOME,
  // so tests never touch the real developer machine's registry.
  fakeHome = mkdtempSync(join(tmpdir(), "ov-init-home-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(fakeHome, { recursive: true, force: true });
});

describe("project-init.mjs", () => {
  it("writes a marker with a 10-hex-char projectId and prints the agentId", () => {
    const result = run(["--path", root, "--name", "Demo App"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/agentId:\s+cc-demo-app-[0-9a-f]{10}/);

    const marker = readMarkerFile(root);
    expect(marker.projectId).toMatch(/^[0-9a-f]{10}$/);
    expect(marker.name).toBe("Demo App");
    expect(typeof marker.createdAt).toBe("string");
  });

  it("defaults the name to the directory basename when --name is omitted", () => {
    const result = run(["--path", root]);
    expect(result.status).toBe(0);
    const marker = readMarkerFile(root);
    expect(marker.name).toBe(root.split("/").filter(Boolean).pop());
  });

  it("prints the 'nothing was deleted or recomputed' note on success", () => {
    const result = run(["--path", root, "--name", "demo"]);
    expect(result.stdout).toMatch(/nothing was deleted or recomputed/i);
    expect(result.stdout).toMatch(/re-embedded, re-indexed, or scanned/i);
  });

  it("appends an entry to ~/.openviking/projects.json", () => {
    run(["--path", root, "--name", "demo"]);
    const registry = JSON.parse(readFileSync(REGISTRY_PATH.replace(homedir(), fakeHome), "utf-8"));
    expect(registry).toHaveLength(1);
    expect(registry[0]).toMatchObject({ name: "demo", path: root });
    expect(registry[0].projectId).toMatch(/^[0-9a-f]{10}$/);
  });

  it("is idempotent: re-running without --force prints the existing identity and does not overwrite", () => {
    const first = run(["--path", root, "--name", "demo"]);
    const marker1 = readMarkerFile(root);

    const second = run(["--path", root, "--name", "demo-renamed"]);
    expect(second.status).toBe(0);
    expect(second.stdout).toMatch(/already registered/i);

    const marker2 = readMarkerFile(root);
    expect(marker2).toEqual(marker1);

    const registry = JSON.parse(readFileSync(REGISTRY_PATH.replace(homedir(), fakeHome), "utf-8"));
    expect(registry).toHaveLength(1); // no duplicate registration
  });

  it("--force regenerates a fresh projectId and marker", () => {
    run(["--path", root, "--name", "demo"]);
    const marker1 = readMarkerFile(root);

    const result = run(["--path", root, "--name", "demo", "--force"]);
    expect(result.status).toBe(0);
    const marker2 = readMarkerFile(root);

    expect(marker2.projectId).not.toBe(marker1.projectId);
  });

  it("adds .ovproject to .git/info/exclude when run inside a git repo", () => {
    spawnSync("git", ["init", "-q", root]);

    run(["--path", root, "--name", "demo"]);

    const excludePath = join(root, ".git", "info", "exclude");
    expect(existsSync(excludePath)).toBe(true);
    const contents = readFileSync(excludePath, "utf-8");
    expect(contents.split("\n").filter((l) => l.trim() === ".ovproject")).toHaveLength(1);
  });

  it("exclude-file append is idempotent across --force re-registration", () => {
    spawnSync("git", ["init", "-q", root]);
    run(["--path", root, "--name", "demo"]);
    run(["--path", root, "--name", "demo", "--force"]);

    const excludePath = join(root, ".git", "info", "exclude");
    const contents = readFileSync(excludePath, "utf-8");
    expect(contents.split("\n").filter((l) => l.trim() === ".ovproject")).toHaveLength(1);
  });

  it("does not touch .gitignore", () => {
    spawnSync("git", ["init", "-q", root]);
    run(["--path", root, "--name", "demo"]);
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
  });

  it("skips the exclude step gracefully outside a git repo", () => {
    const result = run(["--path", root, "--name", "demo"]);
    expect(result.status).toBe(0);
    expect(existsSync(join(root, ".git"))).toBe(false);
  });
});
