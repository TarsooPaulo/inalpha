/**
 * Sandbox 端到端 smoke —— 验证 owner-scoped ask 审批流、单次冻结执行与安全策略。
 *
 * 不依赖任何 service / LLM：直接用 wiredOrchestratorTools 同款 wireToolList 包装
 * `sandbox.run_code`，不绕过默认 `ask` 权限，完整走：
 *   1. 未授权 / 未审批调用被 `permission-ask` 门禁拦截（requiresApproval=true）
 *   2. 服务端 status 暴露精确冻结的 code / language / timeoutMs（跨 owner 不可见）
 *   3. owner 批准后通过 `dispatchApproved` 直接单次执行冻结 payload（重放被拒）
 *   4. Python 超时 SIGKILL（timedOut=true）
 *   5. `language: "node"` 在 audit 与 LocalSubprocessProvider 均被安全策略拒绝
 *
 * 用法：
 *
 *   pnpm smoke:sandbox
 */
import { AUTH_SUB_KEY } from "../src/hooks/index.js";
import { wireToolList } from "../src/mastra/wired-tools.js";
import { PendingApprovalsStore } from "../src/permissions/pending.js";
import { LocalSubprocessProvider } from "../src/sandbox/index.js";
import { sandboxRunCodeTool } from "../src/tools/index.js";

const AUTH_SUB = "smoke:sandbox-owner";
const OTHER_SUB = "smoke:sandbox-other";
const SESSION_ID = "smoke-sandbox-session";

type ApprovalGateResult = {
  isError?: boolean;
  deniedBy?: string;
  requiresApproval?: boolean;
  requestId?: string;
  toolName?: string;
  message?: string;
};

type SandboxToolResult = {
  ok?: boolean;
  stage?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  provider?: string;
  auditErrors?: string[];
  isError?: boolean;
  deniedBy?: string;
};

function divider(title: string): void {
  console.log("\n" + "─".repeat(64));
  console.log("  " + title);
  console.log("─".repeat(64));
}

function makeOwnerContext(authSub = AUTH_SUB, sessionId = SESSION_ID) {
  const requestContext = new Map<string, unknown>([
    [AUTH_SUB_KEY, authSub],
    ["sessionId", sessionId],
  ]);
  return {
    requestContext,
    agent: { threadId: sessionId },
  };
}

async function main(): Promise<void> {
  const store = new PendingApprovalsStore(() => {});
  const [wrapped] = wireToolList([sandboxRunCodeTool], {
    pendingApprovals: store,
  });
  if (!wrapped?.execute) {
    throw new Error("sandbox.run_code tool not wired");
  }

  try {
    const ctx = makeOwnerContext();

    // ────────────────────────────────────────────────────────────────────
    // Case 1：默认 ask 门禁拦截 + owner 预览校验 + 冻结单次执行 python sum(range(100))
    // ────────────────────────────────────────────────────────────────────
    divider("Case 1 · ask 门禁拦截 → owner 审批 → frozen python sum(range(100)) 期望 4950");
    const case1Input = {
      code: "print(sum(range(100)))",
      language: "python" as const,
      timeoutMs: 5_000,
    };
    const gate1 = (await wrapped.execute(case1Input, ctx)) as ApprovalGateResult;
    console.log("gate:", {
      isError: gate1.isError,
      deniedBy: gate1.deniedBy,
      requiresApproval: gate1.requiresApproval,
      requestId: gate1.requestId,
    });
    if (!gate1.isError || gate1.deniedBy !== "permission-ask" || !gate1.requiresApproval || !gate1.requestId) {
      throw new Error(`case 1 gate 失败：期望 permission-ask 拦截，实际 ${JSON.stringify(gate1)}`);
    }

    // 跨 owner 无法读取状态或批准
    const otherStatus = await store.status(gate1.requestId, OTHER_SUB);
    if (otherStatus.status !== "unavailable") {
      throw new Error(`case 1 隔离失败：非 owner 读取状态应为 unavailable，实际 ${JSON.stringify(otherStatus)}`);
    }
    if (await store.respondTrusted(gate1.requestId, "allow", OTHER_SUB)) {
      throw new Error("case 1 隔离失败：非 owner 不应能批准");
    }

    // owner 从服务端 status 验证精确冻结内容
    const ownerStatus = await store.status(gate1.requestId, AUTH_SUB);
    if (
      ownerStatus.status !== "pending" ||
      ownerStatus.toolName !== "sandbox.run_code" ||
      ownerStatus.sandbox?.code !== case1Input.code ||
      ownerStatus.sandbox?.language !== "python" ||
      ownerStatus.sandbox?.timeoutMs !== 5_000
    ) {
      throw new Error(`case 1 status 预览不匹配：${JSON.stringify(ownerStatus)}`);
    }

    const approved1 = await store.respondTrusted(gate1.requestId, "allow", AUTH_SUB);
    if (!approved1) {
      throw new Error("case 1 owner respondTrusted 失败");
    }

    const r1 = (await store.dispatchApproved(gate1.requestId, AUTH_SUB, {
      requestContext: ctx.requestContext,
    })) as SandboxToolResult | undefined;
    if (!r1) {
      throw new Error("case 1 dispatchApproved 返回 undefined");
    }
    console.log("executed:", {
      ok: r1.ok,
      stage: r1.stage,
      stdout: r1.stdout?.trim(),
      exitCode: r1.exitCode,
      durationMs: r1.durationMs,
      provider: r1.provider,
    });
    if (!r1.ok || r1.stage !== "done" || r1.stdout?.trim() !== "4950") {
      throw new Error(`case 1 执行失败：期望 ok=true stdout=4950，实际 ${JSON.stringify(r1)}`);
    }

    // 单次消费：再次 dispatchApproved 必须返回 undefined，重新调 tool 必须再走审批
    const replayDispatch = await store.dispatchApproved(gate1.requestId, AUTH_SUB, {
      requestContext: ctx.requestContext,
    });
    if (replayDispatch !== undefined) {
      throw new Error(`case 1 单次消费失败：重放应返回 undefined，实际 ${JSON.stringify(replayDispatch)}`);
    }
    const replayGate = (await wrapped.execute(case1Input, ctx)) as ApprovalGateResult;
    if (!replayGate.requiresApproval || replayGate.deniedBy !== "permission-ask" || replayGate.requestId === gate1.requestId) {
      throw new Error(`case 1 重调门禁失败：应要求新审批，实际 ${JSON.stringify(replayGate)}`);
    }

    // ────────────────────────────────────────────────────────────────────
    // Case 2：Python 超时被 SIGKILL
    // ────────────────────────────────────────────────────────────────────
    divider("Case 2 · owner 审批后 python 超时被 SIGKILL 期望 timedOut=true");
    const gate2 = (await wrapped.execute(
      {
        code: "import time\ntime.sleep(5)",
        language: "python",
        timeoutMs: 300,
      },
      ctx,
    )) as ApprovalGateResult;
    if (!gate2.requiresApproval || gate2.deniedBy !== "permission-ask" || !gate2.requestId) {
      throw new Error(`case 2 gate 失败：${JSON.stringify(gate2)}`);
    }
    if (!(await store.respondTrusted(gate2.requestId, "allow", AUTH_SUB))) {
      throw new Error("case 2 respondTrusted 失败");
    }
    const r2 = (await store.dispatchApproved(gate2.requestId, AUTH_SUB, {
      requestContext: ctx.requestContext,
    })) as SandboxToolResult | undefined;
    console.log({
      ok: r2?.ok,
      stage: r2?.stage,
      timedOut: r2?.timedOut,
      exitCode: r2?.exitCode,
      durationMs: r2?.durationMs,
    });
    if (!r2 || r2.ok !== false || r2.stage !== "execute" || !r2.timedOut) {
      throw new Error(`case 2 失败：期望 stage=execute timedOut=true，实际 ${JSON.stringify(r2)}`);
    }

    // ────────────────────────────────────────────────────────────────────
    // Case 3：language: "node" 被安全策略拒绝（审批门禁 → Stage 1 audit & LocalSubprocessProvider）
    // ────────────────────────────────────────────────────────────────────
    divider("Case 3 · language='node' 被 audit 与 LocalSubprocessProvider 策略拒绝");
    const gate3 = (await wrapped.execute(
      {
        code: "console.log(1 + 1)",
        language: "node",
        timeoutMs: 5_000,
      },
      ctx,
    )) as ApprovalGateResult;
    if (!gate3.requiresApproval || gate3.deniedBy !== "permission-ask" || !gate3.requestId) {
      throw new Error(`case 3 gate 失败：${JSON.stringify(gate3)}`);
    }
    if (!(await store.respondTrusted(gate3.requestId, "allow", AUTH_SUB))) {
      throw new Error("case 3 respondTrusted 失败");
    }
    const r3 = (await store.dispatchApproved(gate3.requestId, AUTH_SUB, {
      requestContext: ctx.requestContext,
    })) as SandboxToolResult | undefined;
    console.log("tool audit rejection:", {
      ok: r3?.ok,
      stage: r3?.stage,
      auditErrors: r3?.auditErrors,
    });
    if (
      !r3 ||
      r3.ok !== false ||
      r3.stage !== "audit" ||
      !r3.auditErrors?.some((e) => /node.*blocked|security policy/i.test(e))
    ) {
      throw new Error(`case 3 失败：期望 node 在 audit 阶段被拒，实际 ${JSON.stringify(r3)}`);
    }

    const provider = new LocalSubprocessProvider();
    let localNodeError = "";
    try {
      await provider.execute({ code: "console.log(1 + 1)", language: "node" });
      throw new Error("LocalSubprocessProvider 应拒绝 language='node'");
    } catch (err) {
      localNodeError = err instanceof Error ? err.message : String(err);
    }
    console.log("provider rejection:", { localNodeError });
    if (!/disabled by security policy/i.test(localNodeError)) {
      throw new Error(`case 3 LocalSubprocessProvider 拒因异常：${localNodeError}`);
    }

    // ────────────────────────────────────────────────────────────────────
    // Case 4：缺 owner / session 时 fail closed，不创建挂起审批
    // ────────────────────────────────────────────────────────────────────
    divider("Case 4 · 缺认证 owner/session fail closed");
    const beforeSize = store.size();
    const r4 = (await wrapped.execute(
      {
        code: "print('should not run')",
        language: "python",
        timeoutMs: 5_000,
      },
      {},
    )) as ApprovalGateResult;
    console.log({
      isError: r4.isError,
      deniedBy: r4.deniedBy,
      requiresApproval: r4.requiresApproval,
      requestId: r4.requestId,
    });
    if (!r4.isError || r4.deniedBy !== "permission-ask" || !r4.requiresApproval || r4.requestId !== undefined) {
      throw new Error(`case 4 失败：缺 owner 应 fail closed 且无 requestId，实际 ${JSON.stringify(r4)}`);
    }
    if (store.size() !== beforeSize) {
      throw new Error("case 4 失败：缺 owner 不应写入 PendingApprovalsStore");
    }

    divider("✅ Sandbox owner-scoped 审批与安全策略端到端通过");
  } finally {
    store.clearAll();
  }
}

main().catch((err) => {
  console.error("smoke-sandbox 失败:", err);
  process.exit(1);
});
