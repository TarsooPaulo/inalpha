/**
 * Sandbox 三道闭环端到端 demo —— Phase B 验收点（走真实 owner-scoped ask 审批流）。
 *
 * 演示 ADR-0020 "三道沙盒"完整流程，不绕过默认 `ask` 权限：
 *
 *   wrapped.execute → permission-ask 门禁拦截 → owner 审批 → dispatchApproved 冻结执行
 *   → AST 审计 → 沙盒跑 → strategy_v1 契约校验 → 拿 signals
 *
 * 用法：
 *
 *   pnpm smoke:sandbox-loop
 *
 * 7 个 case 覆盖三道每个失败路径 + node 拒批 + 三道全过 happy path：
 *
 *   1. raw 模式三道全过（先验证 permission-ask 门禁拦截，再经 owner 审批执行）
 *   2. 第一道挡：危险 import（os）
 *   3. 第一道挡：language='node' 被安全策略拒绝
 *   4. 第一道挡：缺 generate_signals
 *   5. 第二道挡：python 运行时崩
 *   6. 第三道挡：strategy_v1 + 输出不是 JSON
 *   7. 三道全过 + strategy_v1：拿到 parsed.signals
 */
import { AUTH_SUB_KEY } from "../src/hooks/index.js";
import { wireToolList, type WiredTool } from "../src/mastra/wired-tools.js";
import { PendingApprovalsStore } from "../src/permissions/pending.js";
import { sandboxRunCodeTool } from "../src/tools/index.js";

const AUTH_SUB = "smoke:loop-owner";
const SESSION_ID = "smoke-sandbox-loop-session";

type ApprovalGateResult = {
  isError?: boolean;
  deniedBy?: string;
  requiresApproval?: boolean;
  requestId?: string;
};

type ToolResult = {
  ok?: boolean;
  stage?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  parsed?: { version?: string; signals?: Array<{ ts: number; side: string; qty: number }> };
  auditErrors?: string[];
  contractErrors?: string[];
  auditDurationMs?: number;
  durationMs?: number;
};

function divider(title: string): void {
  console.log("\n" + "─".repeat(70));
  console.log("  " + title);
  console.log("─".repeat(70));
}

function expectOk(out: ToolResult, expectedStage: string): void {
  if (!out.ok || out.stage !== expectedStage) {
    throw new Error(`expected ok + stage=${expectedStage}, got: ${JSON.stringify(out)}`);
  }
}

function expectFail(out: ToolResult, expectedStage: string): void {
  if (out.ok !== false || out.stage !== expectedStage) {
    throw new Error(`expected ok=false + stage=${expectedStage}, got: ${JSON.stringify(out)}`);
  }
}

async function runWithOwnerApproval(
  wrapped: WiredTool,
  store: PendingApprovalsStore,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  const requestContext = new Map<string, unknown>([
    [AUTH_SUB_KEY, AUTH_SUB],
    ["sessionId", SESSION_ID],
  ]);
  const ctx = {
    requestContext,
    agent: { threadId: SESSION_ID },
  };

  const gate = (await wrapped.execute!(input, ctx)) as ApprovalGateResult;
  if (!gate.isError || gate.deniedBy !== "permission-ask" || !gate.requiresApproval || !gate.requestId) {
    throw new Error(`expected permission-ask gate, got: ${JSON.stringify(gate)}`);
  }

  const approved = await store.respondTrusted(gate.requestId, "allow", AUTH_SUB);
  if (!approved) {
    throw new Error(`respondTrusted failed for requestId=${gate.requestId}`);
  }

  const result = (await store.dispatchApproved(gate.requestId, AUTH_SUB, {
    requestContext,
  })) as ToolResult | undefined;
  if (!result) {
    throw new Error(`dispatchApproved returned undefined for requestId=${gate.requestId}`);
  }

  // Verify single-use consumption
  const replay = await store.dispatchApproved(gate.requestId, AUTH_SUB, { requestContext });
  if (replay !== undefined) {
    throw new Error(`expected single-use dispatch to return undefined on replay, got: ${JSON.stringify(replay)}`);
  }

  return result;
}

async function main(): Promise<void> {
  const store = new PendingApprovalsStore(() => {});
  const [wrapped] = wireToolList([sandboxRunCodeTool], {
    pendingApprovals: store,
  });
  if (!wrapped?.execute) throw new Error("sandbox.run_code tool not wired");

  try {
    // ────────────────────────────────────────────────────────────────────
    // 1. raw 模式三道全过（走真实 permission-ask 审批 + 冻结执行）
    // ────────────────────────────────────────────────────────────────────
    divider("Case 1 · ask 审批 + python + raw + 安全 import → 三道全过 → stage=done");
    const r1 = await runWithOwnerApproval(wrapped, store, {
      code: "import math\nprint(math.factorial(5))",
      language: "python",
      timeoutMs: 10_000,
      contractSchema: "raw",
    });
    console.log({
      ok: r1.ok,
      stage: r1.stage,
      stdout: r1.stdout?.trim(),
      auditDurationMs: r1.auditDurationMs?.toFixed(1),
      executeDurationMs: r1.durationMs?.toFixed(1),
    });
    expectOk(r1, "done");
    if (r1.stdout?.trim() !== "120") throw new Error("case 1 stdout mismatch");

    // ────────────────────────────────────────────────────────────────────
    // 2. 第一道挡：危险 import
    // ────────────────────────────────────────────────────────────────────
    divider("Case 2 · 第一道挡：import os → stage=audit");
    const r2 = await runWithOwnerApproval(wrapped, store, {
      code: "import os\nprint(os.getcwd())",
      language: "python",
      timeoutMs: 5_000,
    });
    console.log({ ok: r2.ok, stage: r2.stage, auditErrors: r2.auditErrors });
    expectFail(r2, "audit");

    // ────────────────────────────────────────────────────────────────────
    // 3. 第一道挡：language='node' 被安全策略拒绝
    // ────────────────────────────────────────────────────────────────────
    divider("Case 3 · 第一道挡：language='node' 被安全策略拒绝 → stage=audit");
    const r3 = await runWithOwnerApproval(wrapped, store, {
      code: "console.log('node-blocked')",
      language: "node",
      timeoutMs: 5_000,
    });
    console.log({ ok: r3.ok, stage: r3.stage, auditErrors: r3.auditErrors });
    expectFail(r3, "audit");
    if (!r3.auditErrors?.some((e) => /node.*blocked|security policy/i.test(e))) {
      throw new Error(`case 3 expected node policy error, got: ${JSON.stringify(r3)}`);
    }

    // ────────────────────────────────────────────────────────────────────
    // 4. 第一道挡：缺 generate_signals（evolution-loop 结构性要求）
    // ────────────────────────────────────────────────────────────────────
    divider("Case 4 · 第一道挡：缺 generate_signals → stage=audit");
    const r4 = await runWithOwnerApproval(wrapped, store, {
      code: "import math\nprint(math.pi)",
      language: "python",
      timeoutMs: 5_000,
      requireFunctions: ["generate_signals"],
    });
    console.log({ ok: r4.ok, stage: r4.stage, auditErrors: r4.auditErrors });
    expectFail(r4, "audit");

    // ────────────────────────────────────────────────────────────────────
    // 5. 第二道挡：python 运行时崩
    // ────────────────────────────────────────────────────────────────────
    divider("Case 5 · 第二道挡：python raise → stage=execute");
    const r5 = await runWithOwnerApproval(wrapped, store, {
      code: "raise ValueError('boom')",
      language: "python",
      timeoutMs: 5_000,
    });
    console.log({ ok: r5.ok, stage: r5.stage, exitCode: r5.exitCode, stderr: r5.stderr?.trim().split("\n").pop() });
    expectFail(r5, "execute");

    // ────────────────────────────────────────────────────────────────────
    // 6. 第三道挡：strategy_v1 + 输出非 JSON
    // ────────────────────────────────────────────────────────────────────
    divider("Case 6 · 第三道挡：contract=strategy_v1 + 输出非 JSON → stage=contract");
    const r6 = await runWithOwnerApproval(wrapped, store, {
      code: "print('not json')",
      language: "python",
      timeoutMs: 5_000,
      contractSchema: "strategy_v1",
    });
    console.log({ ok: r6.ok, stage: r6.stage, contractErrors: r6.contractErrors, stdout: r6.stdout?.trim() });
    expectFail(r6, "contract");

    // ────────────────────────────────────────────────────────────────────
    // 7. 三道全过 + strategy_v1：evolution-loop 真闭环
    // ────────────────────────────────────────────────────────────────────
    divider("Case 7 · evolution-loop 雏形：generate_signals + strategy_v1 → parsed.signals");
    const evolutionCode = `
import json
import statistics

def generate_signals(bars):
    # Simple moving-average proxy for LLM-generated strategy signals
    fast = statistics.mean([1.0, 2.0, 3.0])
    slow = statistics.mean([0.5, 1.0, 1.5, 2.0])
    if fast > slow:
        return [{"ts": 1700000000000, "side": "BUY", "qty": 0.01}]
    return []

result = {"version": "strategy_v1", "signals": generate_signals([])}
print(json.dumps(result))
`.trim();

    const r7 = await runWithOwnerApproval(wrapped, store, {
      code: evolutionCode,
      language: "python",
      timeoutMs: 10_000,
      contractSchema: "strategy_v1",
      requireFunctions: ["generate_signals"],
    });
    console.log({
      ok: r7.ok,
      stage: r7.stage,
      parsed: r7.parsed,
      auditDurationMs: r7.auditDurationMs?.toFixed(1),
      executeDurationMs: r7.durationMs?.toFixed(1),
    });
    expectOk(r7, "done");
    if (r7.parsed?.version !== "strategy_v1") throw new Error("case 7 parsed version mismatch");
    if (!r7.parsed.signals || r7.parsed.signals.length !== 1) throw new Error("case 7 signals mismatch");

    divider("✅ Phase B 三道闭环端到端通过 —— ADR-0020 + owner-scoped ask 完整");
  } finally {
    store.clearAll();
  }
}

main().catch((err) => {
  console.error("smoke-sandbox-loop 失败:", err);
  process.exit(1);
});
