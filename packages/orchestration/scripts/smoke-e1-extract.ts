/**
 * E1 闭环 · 第 1 步：sandbox 抽 signals 到 stdout（纯 JSON）。
 *
 * 不打装饰、不带 log —— 给跨语言 bridge 用：
 *
 *   pnpm tsx scripts/smoke-e1-extract.ts | python_smoke_e1_replay.py
 *
 * 链路（不绕过默认 `ask` 权限）：
 *   wrapped.execute → permission-ask 门禁拦截 → owner status 核验与批准
 *   → dispatchApproved 冻结执行 → AST 审计 → LocalSubprocessProvider 跑
 *   → strategy_v1 校验 → parsed.signals → stdout JSON
 *
 * 出错时 process.exit(1) + 把错误塞 stderr（bash 能 pipe-fail）。
 */
import { AUTH_SUB_KEY } from "../src/hooks/index.js";
import { wireToolList } from "../src/mastra/wired-tools.js";
import { PendingApprovalsStore } from "../src/permissions/pending.js";
import { sandboxRunCodeTool } from "../src/tools/index.js";

const AUTH_SUB = "smoke:e1-owner";
const SESSION_ID = "smoke-e1-extract-session";

const EVOLUTION_CODE = `
import json
import statistics

def generate_signals(bars):
    """Sample LLM-generated strategy: BUY then SELL."""
    out = []
    out.append({"ts": 1_700_010_800_000, "side": "BUY", "qty": 0.5})
    out.append({"ts": 1_700_025_200_000, "side": "SELL", "qty": 0.5})
    return out

result = {"version": "strategy_v1", "signals": generate_signals([])}
print(json.dumps(result))
`.trim();

type ApprovalGateResult = {
  isError?: boolean;
  deniedBy?: string;
  requiresApproval?: boolean;
  requestId?: string;
};

type ToolResult = {
  ok?: boolean;
  stage?: string;
  parsed?: { version: string; signals: Array<{ ts: number; side: string; qty: number }> };
  auditErrors?: string[];
  contractErrors?: string[];
  stderr?: string;
};

async function main(): Promise<void> {
  const store = new PendingApprovalsStore(() => {});
  const [wrapped] = wireToolList([sandboxRunCodeTool], {
    pendingApprovals: store,
  });
  if (!wrapped?.execute) {
    process.stderr.write("sandbox.run_code tool not wired\n");
    process.exit(1);
  }

  try {
    const requestContext = new Map<string, unknown>([
      [AUTH_SUB_KEY, AUTH_SUB],
      ["sessionId", SESSION_ID],
    ]);
    const ctx = {
      requestContext,
      agent: { threadId: SESSION_ID },
    };

    const input = {
      code: EVOLUTION_CODE,
      language: "python" as const,
      timeoutMs: 10_000,
      contractSchema: "strategy_v1" as const,
      requireFunctions: ["generate_signals"],
    };

    const gate = (await wrapped.execute(input, ctx)) as ApprovalGateResult;
    if (!gate.isError || gate.deniedBy !== "permission-ask" || !gate.requiresApproval || !gate.requestId) {
      process.stderr.write(`E1 extract gate failed: ${JSON.stringify(gate)}\n`);
      process.exit(1);
    }

    const status = await store.status(gate.requestId, AUTH_SUB);
    if (
      status.status !== "pending" ||
      status.toolName !== "sandbox.run_code" ||
      status.sandbox?.code !== EVOLUTION_CODE ||
      status.sandbox?.language !== "python" ||
      status.sandbox?.timeoutMs !== 10_000
    ) {
      process.stderr.write(`E1 extract status preview mismatch: ${JSON.stringify(status)}\n`);
      process.exit(1);
    }

    if (!(await store.respondTrusted(gate.requestId, "allow", AUTH_SUB))) {
      process.stderr.write(`E1 extract approval failed for requestId=${gate.requestId}\n`);
      process.exit(1);
    }

    const out = (await store.dispatchApproved(gate.requestId, AUTH_SUB, {
      requestContext,
    })) as ToolResult | undefined;

    if (!out || !out.ok || out.stage !== "done" || !out.parsed) {
      process.stderr.write(
        `E1 extract failed: stage=${out?.stage}\n` +
          `audit: ${JSON.stringify(out?.auditErrors)}\n` +
          `contract: ${JSON.stringify(out?.contractErrors)}\n` +
          `stderr: ${out?.stderr ?? ""}\n`,
      );
      process.exit(1);
    }

    const replay = await store.dispatchApproved(gate.requestId, AUTH_SUB, { requestContext });
    if (replay !== undefined) {
      process.stderr.write("E1 extract single-use replay was not rejected\n");
      process.exit(1);
    }

    // stdout 只输出 parsed JSON，给下游 python 消费
    process.stdout.write(JSON.stringify(out.parsed));
  } finally {
    store.clearAll();
  }
}

main().catch((err) => {
  process.stderr.write(`E1 extract crashed: ${err.message}\n`);
  process.exit(1);
});
