// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import {
  SandboxApprovalSummary,
  SandboxExecutionResultView,
  parseSandboxApprovalPayload,
} from "./SandboxApprovalSummary";
import { ToolOutput } from "./ToolOutput";

let locale: "en" | "zh" = "en";

vi.mock("@/i18n/navigation", () => ({
  Link: ({ children, href }: { children: React.ReactNode; href: string }) =>
    createElement("a", { href }, children),
}));

vi.mock("next-intl", () => ({
  useTranslations: (namespace = "activity.approval") => {
    return (key: string, values: Record<string, unknown> = {}) => {
      const root = (locale === "zh" ? zh : en) as Record<string, unknown>;
      const base = namespace
        .split(".")
        .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)[part], root);
      const msg = key
        .split(".")
        .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)[part], base);
      return String(msg).replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? name));
    };
  },
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  locale = "en";
});

describe("SandboxApprovalSummary", () => {
  it("renders full source code in monospace block with language and timeoutMs in both locales", () => {
    const code = "import math\nprint(math.factorial(5))";
    for (const lang of ["en", "zh"] as const) {
      locale = lang;
      const html = renderToStaticMarkup(
        createElement(SandboxApprovalSummary, {
          sandbox: {
            code,
            language: "python",
            timeoutMs: 15_000,
            contractSchema: "strategy_v1",
            requireFunctions: ["generate_signals"],
          },
        }),
      );
      expect(html).toContain("import math");
      expect(html).toContain("print(math.factorial(5))");
      expect(html).toContain("python");
      expect(html).toContain("15000 ms");
      expect(html).toContain("strategy_v1");
      expect(html).toContain("generate_signals");
      expect(html).toContain("font-mono");
      expect(html).toContain("<pre");
      expect(html).toContain("<code");
    }
  });

  it("renders sandbox execution results cleanly for success and blocked stages", () => {
    locale = "en";
    const okHtml = renderToStaticMarkup(
      createElement(SandboxExecutionResultView, {
        result: {
          ok: true,
          stage: "done",
          exitCode: 0,
          durationMs: 24,
          provider: "local-subprocess",
          stdout: "720\n",
        },
      }),
    );
    expect(okHtml).toContain("Execution succeeded");
    expect(okHtml).toContain("done");
    expect(okHtml).toContain("720");
    expect(okHtml).toContain("local-subprocess");

    const failHtml = renderToStaticMarkup(
      createElement(SandboxExecutionResultView, {
        result: {
          ok: false,
          stage: "audit",
          auditErrors: ["denied import: os"],
        },
      }),
    );
    expect(failHtml).toContain("Execution blocked or failed");
    expect(failHtml).toContain("denied import: os");
  });

  it("rejects malformed sandbox payloads", () => {
    expect(parseSandboxApprovalPayload(null)).toBeNull();
    expect(parseSandboxApprovalPayload({ code: "", language: "python", timeoutMs: 1000 })).toBeNull();
    expect(parseSandboxApprovalPayload({ code: "print(1)", language: "ruby", timeoutMs: 1000 })).toBeNull();
    expect(parseSandboxApprovalPayload({ code: "print(1)", language: "python" })).toBeNull();
  });
});

describe("ToolOutput sandbox approval flow", () => {
  it("renders server-stored code/language/timeoutMs before enabling Approve and displays direct execution result", async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    let resolveStatus!: (value: Response) => void;
    const pendingStatusPromise = new Promise<Response>((resolve) => {
      resolveStatus = resolve;
    });

    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return pendingStatusPromise;
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ok: true,
            decision: "allow",
            requestId: "req-sandbox-1",
            execution: {
              ok: true,
              stage: "done",
              stdout: "SERVER_FROZEN_OUT\n",
              stderr: "",
              exitCode: 0,
              timedOut: false,
              durationMs: 18,
              provider: "local-subprocess",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const onTerminal = vi.fn();
    const rawEnvelope = JSON.stringify({
      isError: true,
      deniedBy: "permission-ask",
      requiresApproval: true,
      requestId: "req-sandbox-1",
      toolName: "sandbox.run_code",
      // Even if chat message JSON had stale/tampered text, UI must display server-stored sandbox payload.
      toolInput: { code: "print('client-stale')", language: "node", timeoutMs: 999 },
    });

    await act(async () => {
      root.render(createElement(ToolOutput, { raw: rawEnvelope, onApprovalTerminal: onTerminal }));
    });

    // Before status arrives, Approve button must NOT be rendered/enabled.
    expect(container.textContent).toContain("Checking approval status");
    expect(container.querySelector("button")).toBeNull();

    // Server returns frozen payload.
    await act(async () => {
      resolveStatus(
        new Response(
          JSON.stringify({
            status: "pending",
            deadline: new Date(Date.now() + 20_000).toISOString(),
            remainingMs: 20_000,
            toolName: "sandbox.run_code",
            sandbox: {
              code: "print('SERVER_FROZEN_CODE')",
              language: "python",
              timeoutMs: 12_345,
              contractSchema: "raw",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("print('SERVER_FROZEN_CODE')");
    expect(container.textContent).not.toContain("print('client-stale')");
    expect(container.textContent).toContain("python");
    expect(container.textContent).toContain("12345 ms");

    const buttons = Array.from(container.querySelectorAll("button"));
    const approveBtn = buttons.find((b) => b.textContent === "Approve");
    expect(approveBtn).toBeDefined();
    expect(approveBtn?.disabled).toBe(false);

    // Clicking Approve executes frozen payload directly and displays result.
    await act(async () => {
      approveBtn!.click();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/permissions/req-sandbox-1/respond",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ decision: "allow" }),
      }),
    );
    expect(container.textContent).toContain("Execution succeeded");
    expect(container.textContent).toContain("SERVER_FROZEN_OUT");
    expect(onTerminal).toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });

  it("refuses to enable Approve if server status omits sandbox payload for sandbox.run_code", async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            status: "pending",
            deadline: new Date(Date.now() + 20_000).toISOString(),
            remainingMs: 20_000,
            toolName: "sandbox.run_code",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    const rawEnvelope = JSON.stringify({
      requiresApproval: true,
      requestId: "req-sandbox-missing",
      toolName: "sandbox.run_code",
    });

    await act(async () => {
      root.render(createElement(ToolOutput, { raw: rawEnvelope }));
      await Promise.resolve();
    });

    expect(container.textContent).toContain("Approval status is unavailable");
    const buttons = Array.from(container.querySelectorAll("button"));
    expect(buttons.find((b) => b.textContent === "Approve")).toBeUndefined();

    await act(async () => {
      root.unmount();
    });
  });
});
