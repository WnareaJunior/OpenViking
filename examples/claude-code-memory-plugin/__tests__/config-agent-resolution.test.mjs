import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadConfig } from "../scripts/config.mjs";

let workDir;
let ovConfPath;
const originalEnv = { ...process.env };

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ov-config-test-"));
  ovConfPath = join(workDir, "ov.conf");
});

afterEach(() => {
  process.env = { ...originalEnv };
  rmSync(workDir, { recursive: true, force: true });
});

function writeOvConf(contents) {
  writeFileSync(ovConfPath, JSON.stringify(contents));
  process.env.OPENVIKING_CONFIG_FILE = ovConfPath;
}

describe("loadConfig agentId resolution", () => {
  it("with no claude_code.agentId and no marker, defaults to the legacy id (zero breakage)", () => {
    writeOvConf({ server: { host: "127.0.0.1", port: 1933 } });
    const projectDir = join(workDir, "project");
    mkdirSync(projectDir, { recursive: true });

    const cfg = loadConfig({ cwd: projectDir });
    expect(cfg.agentId).toBe("claude-code");
    expect(cfg.agentIdSource).toBe("legacy");
    expect(cfg.agentIdOverride).toBeNull();
  });

  it("uses the nearest .ovproject marker when present", () => {
    writeOvConf({ server: { host: "127.0.0.1", port: 1933 } });
    const projectDir = join(workDir, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, ".ovproject"),
      JSON.stringify({ projectId: "cafebabe01", name: "widgets", createdAt: "2026-01-01T00:00:00Z" }),
    );

    const cfg = loadConfig({ cwd: projectDir });
    expect(cfg.agentId).toBe("cc-widgets-cafebabe01");
    expect(cfg.agentIdSource).toBe("marker");
  });

  it("claude_code.agentId override wins over a present marker", () => {
    writeOvConf({
      server: { host: "127.0.0.1", port: 1933 },
      claude_code: { agentId: "pinned-machine-wide" },
    });
    const projectDir = join(workDir, "project");
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      join(projectDir, ".ovproject"),
      JSON.stringify({ projectId: "cafebabe01", name: "widgets", createdAt: null }),
    );

    const cfg = loadConfig({ cwd: projectDir });
    expect(cfg.agentId).toBe("pinned-machine-wide");
    expect(cfg.agentIdSource).toBe("override");
    expect(cfg.agentIdOverride).toBe("pinned-machine-wide");
  });
});
