export interface SandboxExecutionResult {
  ok: boolean;
  stage: "audit" | "execute" | "contract" | "done";
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  timedOut?: boolean;
  truncated?: boolean;
  durationMs?: number;
  auditDurationMs?: number;
  provider?: string;
  auditErrors?: string[];
  contractErrors?: string[];
  parsed?: unknown;
}

export type ApprovalExecutionReceipt =
  | { kind: "resume" }
  | { kind: "submitted"; runId: string; loop?: boolean }
  | { kind: "sandbox"; result: SandboxExecutionResult }
  | { kind: "failed" };

function parseSandboxExecution(execution: Record<string, unknown>): SandboxExecutionResult | null {
  if (execution.isError === true || typeof execution.ok !== "boolean") return null;
  if (
    execution.stage !== "audit" &&
    execution.stage !== "execute" &&
    execution.stage !== "contract" &&
    execution.stage !== "done"
  ) {
    return null;
  }
  return {
    ok: execution.ok,
    stage: execution.stage,
    ...(typeof execution.stdout === "string" ? { stdout: execution.stdout } : {}),
    ...(typeof execution.stderr === "string" ? { stderr: execution.stderr } : {}),
    ...(typeof execution.exitCode === "number" ? { exitCode: execution.exitCode } : {}),
    ...(typeof execution.timedOut === "boolean" ? { timedOut: execution.timedOut } : {}),
    ...(typeof execution.truncated === "boolean" ? { truncated: execution.truncated } : {}),
    ...(typeof execution.durationMs === "number" ? { durationMs: execution.durationMs } : {}),
    ...(typeof execution.auditDurationMs === "number" ? { auditDurationMs: execution.auditDurationMs } : {}),
    ...(typeof execution.provider === "string" ? { provider: execution.provider } : {}),
    ...(Array.isArray(execution.auditErrors)
      ? { auditErrors: execution.auditErrors.filter((v): v is string => typeof v === "string") }
      : {}),
    ...(Array.isArray(execution.contractErrors)
      ? { contractErrors: execution.contractErrors.filter((v): v is string => typeof v === "string") }
      : {}),
    ...("parsed" in execution && execution.parsed !== undefined ? { parsed: execution.parsed } : {}),
  };
}

/** Distinguishes direct submission receipts from approvals requiring legacy chat continuation. */
export function approvalExecutionReceipt(value: unknown): ApprovalExecutionReceipt {
  if (!value || typeof value !== "object") return { kind: "failed" };
  if (!("execution" in value)) return { kind: "resume" };
  const execution = (value as { execution: unknown }).execution;
  if (!execution || typeof execution !== "object" || Array.isArray(execution)) return { kind: "failed" };
  const sandboxResult = parseSandboxExecution(execution as Record<string, unknown>);
  if (sandboxResult) return { kind: "sandbox", result: sandboxResult };
  const receipt = execution as { run_id?: unknown; loop_id?: unknown; isError?: unknown };
  if (!receipt.isError && typeof receipt.loop_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.loop_id)) return { kind: "submitted", runId: receipt.loop_id, loop: true };
  if (receipt.isError || typeof receipt.run_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(receipt.run_id)) return { kind: "failed" };
  return { kind: "submitted", runId: receipt.run_id };
}
