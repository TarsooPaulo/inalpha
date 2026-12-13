import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const TESTS_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(TESTS_DIR, "..");
const TSX_CLI = resolve(PKG_ROOT, "node_modules/tsx/dist/cli.mjs");

function runSmokeScript(relativePath: string): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [TSX_CLI, resolve(PKG_ROOT, relativePath)], {
    cwd: PKG_ROOT,
    env: process.env,
    encoding: "utf8",
    timeout: 30_000,
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("sandbox & E1 smoke scripts (owner-scoped ask flow)", () => {
  it("smoke-sandbox.ts passes gate, owner approval, timeout SIGKILL, node rejection, and fail-closed checks", () => {
    const res = runSmokeScript("scripts/smoke-sandbox.ts");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("4950");
    expect(res.stdout).toContain("timedOut: true");
    expect(res.stdout).toContain("disabled by security policy");
  }, 30_000);

  it("smoke-sandbox-loop.ts passes all 7 ADR-0020 stages under default ask policy", () => {
    const res = runSmokeScript("scripts/smoke-sandbox-loop.ts");
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain("stage: 'done'");
    expect(res.stdout).toContain("stage: 'audit'");
    expect(res.stdout).toContain("stage: 'execute'");
    expect(res.stdout).toContain("stage: 'contract'");
  }, 30_000);

  it("smoke-e1-extract.ts prints valid strategy_v1 JSON under default ask policy", () => {
    const res = runSmokeScript("scripts/smoke-e1-extract.ts");
    expect(res.status, res.stderr).toBe(0);
    const lastLine = res.stdout
      .trim()
      .split(/\r?\n/)
      .pop();
    expect(lastLine).toBeTruthy();
    const parsed = JSON.parse(lastLine!) as {
      version: string;
      signals: Array<{ ts: number; side: string; qty: number }>;
    };
    expect(parsed.version).toBe("strategy_v1");
    expect(parsed.signals).toHaveLength(2);
    expect(parsed.signals[0]).toMatchObject({ side: "BUY", qty: 0.5 });
    expect(parsed.signals[1]).toMatchObject({ side: "SELL", qty: 0.5 });
  }, 30_000);
});
