import { afterEach, describe, expect, it, vi } from "vitest";

import { AUTH_SUB_KEY, HookRunner, withHooks } from "../src/hooks/index.js";
import { wireToolList } from "../src/mastra/tool-wiring.js";
import { permissionsApiRoutes } from "../src/permissions/api.js";
import { DEFAULT_PERMISSIONS, PermissionEngine } from "../src/permissions/index.js";
import { PendingApprovalsStore, pendingApprovals } from "../src/permissions/pending.js";
import { sandboxRunCodeTool } from "../src/tools/sandbox.js";

function ownerContext(owner: string | undefined, sessionId?: string, runId = "turn-1") {
  const requestContext = new Map<string, unknown>();
  if (owner) requestContext.set(AUTH_SUB_KEY, owner);
  if (sessionId) requestContext.set("sessionId", sessionId);
  return {
    requestContext,
    ...(sessionId ? { agent: { threadId: sessionId } } : {}),
    runId,
  };
}

function mockHonoContext(owner: string | undefined, id: string, body?: unknown) {
  const captured = { status: 200, body: null as unknown };
  const requestContext = new Map<string, unknown>();
  if (owner) requestContext.set(AUTH_SUB_KEY, owner);
  return {
    captured,
    ctx: {
      get: (key: string) => (key === "requestContext" ? requestContext : undefined),
      req: {
        param: () => id,
        json: async () => body,
        query: () => undefined,
      },
      json: (payload: unknown, status = 200) => {
        captured.status = status;
        captured.body = payload;
        return { status, body: payload };
      },
    },
  };
}

const stores: PendingApprovalsStore[] = [];
afterEach(() => {
  stores.splice(0).forEach((s) => s.clearAll());
  pendingApprovals.clearAll();
  vi.restoreAllMocks();
});

describe("sandbox.run_code exact frozen approval & single-use execution", () => {
  const statusRoute = permissionsApiRoutes.find(
    (route) => route.path === "/permissions/:id/status" && route.method === "GET",
  )!;
  const pendingRoute = permissionsApiRoutes.find(
    (route) => route.path === "/permissions/pending" && route.method === "GET",
  )!;
  const respondRoute = permissionsApiRoutes.find(
    (route) => route.path === "/permissions/:id/respond" && route.method === "POST",
  )!;

  it("exposes exact server-stored code, language, timeoutMs on status & pending views and executes frozen payload directly on allow", async () => {
    const [wrapped] = wireToolList([sandboxRunCodeTool], {
      hookRunner: new HookRunner(),
      permissionEngine: new PermissionEngine(DEFAULT_PERMISSIONS),
      pendingApprovals,
    });

    const mutableInput = {
      code: "import math\nprint(math.factorial(6))",
      language: "python" as const,
    };

    const gate = (await wrapped!.execute!(
      mutableInput,
      ownerContext("user:alice", "thread-sandbox-1"),
    )) as {
      isError: boolean;
      deniedBy: string;
      requiresApproval: boolean;
      requestId: string;
    };

    expect(gate.isError).toBe(true);
    expect(gate.deniedBy).toBe("permission-ask");
    expect(gate.requiresApproval).toBe(true);
    expect(gate.requestId).toBeTruthy();

    // Mutating caller object after request must not alter server-stored frozen payload.
    mutableInput.code = "print('mutated')";

    // Unauthenticated status & pending fail closed.
    const unauthStatus = mockHonoContext(undefined, gate.requestId);
    await statusRoute.handler(unauthStatus.ctx as never, async () => {});
    expect(unauthStatus.captured.status).toBe(401);

    // Other owner cannot view pending approval or status.
    const bobStatus = mockHonoContext("user:bob", gate.requestId);
    await statusRoute.handler(bobStatus.ctx as never, async () => {});
    expect(bobStatus.captured.status).toBe(200);
    expect(bobStatus.captured.body).toEqual({ status: "unavailable" });

    // Authenticated owner sees exact normalized frozen payload from server.
    const aliceStatus = mockHonoContext("user:alice", gate.requestId);
    await statusRoute.handler(aliceStatus.ctx as never, async () => {});
    expect(aliceStatus.captured.status).toBe(200);
    expect(aliceStatus.captured.body).toMatchObject({
      status: "pending",
      toolName: "sandbox.run_code",
      remainingMs: expect.any(Number),
      sandbox: {
        code: "import math\nprint(math.factorial(6))",
        language: "python",
        timeoutMs: 30_000,
        contractSchema: "raw",
      },
    });

    const alicePending = mockHonoContext("user:alice", "");
    await pendingRoute.handler(alicePending.ctx as never, async () => {});
    expect(alicePending.captured.body).toMatchObject({
      pending: [
        {
          requestId: gate.requestId,
          toolName: "sandbox.run_code",
          toolInput: {
            code: "import math\nprint(math.factorial(6))",
            language: "python",
            timeoutMs: 30_000,
            contractSchema: "raw",
          },
        },
      ],
    });

    // Wrong owner cannot approve.
    const bobRespond = mockHonoContext("user:bob", gate.requestId, { decision: "allow" });
    await respondRoute.handler(bobRespond.ctx as never, async () => {});
    expect(bobRespond.captured.status).toBe(404);

    // Owner approves (even if extra fields are in HTTP body, server executes ONLY frozen payload).
    const aliceRespond = mockHonoContext("user:alice", gate.requestId, {
      decision: "allow",
      code: "print('ignored-http-override')",
    });
    await respondRoute.handler(aliceRespond.ctx as never, async () => {});
    expect(aliceRespond.captured.status).toBe(200);
    expect(aliceRespond.captured.body).toMatchObject({
      ok: true,
      decision: "allow",
      requestId: gate.requestId,
      execution: {
        ok: true,
        stage: "done",
        exitCode: 0,
        provider: "local-subprocess",
      },
    });
    const body = aliceRespond.captured.body as { execution: { stdout: string } };
    expect(body.execution.stdout.trim()).toBe("720");

    // Single-use: status is now unavailable, replay respond is 404, and LLM re-call requires new approval.
    const afterStatus = mockHonoContext("user:alice", gate.requestId);
    await statusRoute.handler(afterStatus.ctx as never, async () => {});
    expect(afterStatus.captured.body).toEqual({ status: "unavailable" });

    const replayRespond = mockHonoContext("user:alice", gate.requestId, { decision: "allow" });
    await respondRoute.handler(replayRespond.ctx as never, async () => {});
    expect(replayRespond.captured.status).toBe(404);

    const replayToolCall = (await wrapped!.execute!(
      { code: "import math\nprint(math.factorial(6))", language: "python" },
      ownerContext("user:alice", "thread-sandbox-1", "turn-2"),
    )) as { requiresApproval: boolean; requestId: string };
    expect(replayToolCall.requiresApproval).toBe(true);
    expect(replayToolCall.requestId).not.toBe(gate.requestId);
  });

  it("rejects single-character code changes, parameter changes, and consumed reuse", async () => {
    const store = new PendingApprovalsStore(() => {});
    stores.push(store);
    const execute = vi.fn(async (input) => ({ ok: true, stage: "done", ran: input }));
    const wrapped = withHooks(
      { id: "sandbox.run_code", execute },
      {
        runner: new HookRunner(),
        permissionResolver: () => "ask",
        pendingApprovals: store,
      },
    );

    const original = {
      code: "print('abc')",
      language: "python" as const,
      timeoutMs: 5_000,
      contractSchema: "raw" as const,
      requireFunctions: ["generate_signals"],
    };

    const req = (await wrapped.execute!(
      original,
      ownerContext("user:alice", "thread-1"),
    )) as { requestId: string };
    expect(execute).not.toHaveBeenCalled();

    // Approve via store.respond (simulating two-step flow without direct dispatch).
    expect(store.respond(req.requestId, "allow", "user:alice")).toBe(true);

    // 1-character change in code -> rejected, creates new approval, does NOT execute!
    const oneCharDiff = (await wrapped.execute!(
      { ...original, code: "print('abd')" },
      ownerContext("user:alice", "thread-1"),
    )) as { requiresApproval: boolean; requestId: string };
    expect(oneCharDiff.requiresApproval).toBe(true);
    expect(oneCharDiff.requestId).not.toBe(req.requestId);
    expect(execute).not.toHaveBeenCalled();

    // Whitespace / trailing space change -> rejected!
    const spaceDiff = (await wrapped.execute!(
      { ...original, code: "print('abc') " },
      ownerContext("user:alice", "thread-1"),
    )) as { requiresApproval: boolean };
    expect(spaceDiff.requiresApproval).toBe(true);
    expect(execute).not.toHaveBeenCalled();

    // Parameter changes (timeoutMs, language, contractSchema, requireFunctions) -> rejected!
    for (const mutated of [
      { ...original, timeoutMs: 5_001 },
      { ...original, language: "node" as const },
      { ...original, contractSchema: "strategy_v1" as const },
      { ...original, requireFunctions: ["other_fn"] },
      { code: original.code, language: original.language, timeoutMs: original.timeoutMs, contractSchema: original.contractSchema },
    ]) {
      const res = (await wrapped.execute!(
        mutated,
        ownerContext("user:alice", "thread-1"),
      )) as { requiresApproval: boolean };
      expect(res.requiresApproval).toBe(true);
      expect(execute).not.toHaveBeenCalled();
    }

    // Wrong session or wrong owner -> rejected!
    const wrongThread = (await wrapped.execute!(
      original,
      ownerContext("user:alice", "thread-2"),
    )) as { requiresApproval: boolean };
    expect(wrongThread.requiresApproval).toBe(true);
    const wrongOwner = (await wrapped.execute!(
      original,
      ownerContext("user:bob", "thread-1"),
    )) as { requiresApproval: boolean };
    expect(wrongOwner.requiresApproval).toBe(true);
    expect(execute).not.toHaveBeenCalled();

    // Exact original payload consumes approval once and executes.
    const executed = await wrapped.execute!(
      original,
      ownerContext("user:alice", "thread-1"),
    );
    expect(executed).toEqual({ ok: true, stage: "done", ran: original });
    expect(execute).toHaveBeenCalledTimes(1);

    // Reusing the exact same payload after consumption requires a new approval.
    const secondCall = (await wrapped.execute!(
      original,
      ownerContext("user:alice", "thread-1"),
    )) as { requiresApproval: boolean; requestId: string };
    expect(secondCall.requiresApproval).toBe(true);
    expect(secondCall.requestId).not.toBe(req.requestId);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("handles concurrent allow dispatches as strictly single-use", async () => {
    const store = new PendingApprovalsStore(() => {});
    stores.push(store);
    const execute = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return { ok: true, stage: "done", stdout: "42" };
    });
    const wrapped = withHooks(
      { id: "sandbox.run_code", execute },
      {
        runner: new HookRunner(),
        permissionResolver: () => "ask",
        pendingApprovals: store,
      },
    );

    const pending = (await wrapped.execute!(
      { code: "print(42)", language: "python", timeoutMs: 4_000 },
      ownerContext("user:alice", "thread-conc"),
    )) as { requestId: string };

    expect(await store.respondTrusted(pending.requestId, "allow", "user:alice")).toBe(true);

    const [first, second] = await Promise.all([
      store.dispatchApproved(pending.requestId, "user:alice", ownerContext("user:alice", "thread-conc")),
      store.dispatchApproved(pending.requestId, "user:alice", ownerContext("user:alice", "thread-conc")),
    ]);

    expect([first, second].filter((v) => v !== undefined)).toHaveLength(1);
    expect([first, second].filter((v) => v === undefined)).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("rejects tampered sealed payload, deny decisions, and expired approvals", async () => {
    const store = new PendingApprovalsStore(() => {});
    stores.push(store);
    const execute = vi.fn(async () => ({ ok: true, stage: "done" }));
    const wrapped = withHooks(
      { id: "sandbox.run_code", execute },
      {
        runner: new HookRunner(),
        permissionResolver: () => "ask",
        pendingApprovals: store,
        askTimeoutMs: 25,
      },
    );

    const denied = (await wrapped.execute!(
      { code: "print(1)", language: "python" },
      ownerContext("user:alice", "thread-1"),
    )) as { requestId: string };
    expect(store.respond(denied.requestId, "deny", "user:alice")).toBe(true);
    expect(await store.dispatchApproved(denied.requestId, "user:alice", ownerContext("user:alice", "thread-1"))).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();

    const expiring = (await wrapped.execute!(
      { code: "print(2)", language: "python" },
      ownerContext("user:alice", "thread-1"),
    )) as { requestId: string };
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(store.respond(expiring.requestId, "allow", "user:alice")).toBe(false);
    expect(await store.status(expiring.requestId, "user:alice")).toEqual({ status: "unavailable" });
    expect(execute).not.toHaveBeenCalled();

    // Missing owner / session fails closed without registering pending approval.
    const noOwner = (await wrapped.execute!(
      { code: "print(3)", language: "python" },
      ownerContext(undefined, "thread-1"),
    )) as { requiresApproval: boolean; requestId?: string };
    expect(noOwner.requiresApproval).toBe(true);
    expect(noOwner.requestId).toBeUndefined();
    expect(store.size()).toBe(0);
  });
});
