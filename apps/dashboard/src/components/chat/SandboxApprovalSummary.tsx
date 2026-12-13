"use client";

import { useTranslations } from "next-intl";

import { CodeViewer } from "@/components/ui/CodeViewer";
import { StatusBadge } from "@/components/ui/StatusBadge";
import type { SandboxExecutionResult } from "@/lib/approval-execution";

export interface SandboxApprovalPayload {
  code: string;
  language: "python" | "node";
  timeoutMs: number;
  contractSchema?: string;
  requireFunctions?: string[];
}

/** Validates the server-stored sandbox payload before rendering approval controls. */
export function parseSandboxApprovalPayload(value: unknown): SandboxApprovalPayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  if (
    typeof obj.code !== "string" ||
    obj.code.length === 0 ||
    (obj.language !== "python" && obj.language !== "node") ||
    typeof obj.timeoutMs !== "number" ||
    !Number.isFinite(obj.timeoutMs)
  ) {
    return null;
  }
  return {
    code: obj.code,
    language: obj.language,
    timeoutMs: obj.timeoutMs,
    ...(typeof obj.contractSchema === "string" && obj.contractSchema.length > 0
      ? { contractSchema: obj.contractSchema }
      : {}),
    ...(Array.isArray(obj.requireFunctions)
      ? { requireFunctions: obj.requireFunctions.filter((v): v is string => typeof v === "string") }
      : {}),
  };
}

/** Renders the exact server-frozen sandbox code, language, and timeoutMs before approval. */
export function SandboxApprovalSummary({ sandbox }: { sandbox: SandboxApprovalPayload }) {
  const t = useTranslations("activity.approval.sandbox");

  return (
    <section className="border-b border-border-subtle px-3 py-3">
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-fg">{t("title")}</h4>
        <div className="flex flex-wrap items-center gap-1.5">
          <StatusBadge
            label={sandbox.language}
            tone={sandbox.language === "node" ? "fox" : "cyan"}
          />
          <StatusBadge
            label={`${sandbox.timeoutMs} ms`}
            tone="gold"
          />
        </div>
      </div>

      <dl className="mb-2.5 grid gap-x-4 gap-y-1.5 text-xs sm:grid-cols-[auto_1fr]">
        <dt className="text-fg-muted">{t("language")}</dt>
        <dd className="font-mono text-fg">{sandbox.language}</dd>
        <dt className="text-fg-muted">{t("timeout")}</dt>
        <dd className="font-mono tabular-nums text-fg">{sandbox.timeoutMs} ms</dd>
        {sandbox.contractSchema && (
          <>
            <dt className="text-fg-muted">{t("contract")}</dt>
            <dd className="font-mono text-fg">{sandbox.contractSchema}</dd>
          </>
        )}
        {sandbox.requireFunctions && sandbox.requireFunctions.length > 0 && (
          <>
            <dt className="text-fg-muted">{t("requireFunctions")}</dt>
            <dd className="break-all font-mono text-fg">{sandbox.requireFunctions.join(", ")}</dd>
          </>
        )}
      </dl>

      <CodeViewer
        code={sandbox.code}
        lang={sandbox.language}
        copyLabel={t("copy")}
        copiedLabel={t("copied")}
      />

      <p className="mt-2.5 text-xs text-fg-muted">{t("scope")}</p>
    </section>
  );
}

/** Renders the direct sandbox execution result returned upon single-use approval. */
export function SandboxExecutionResultView({ result }: { result: SandboxExecutionResult }) {
  const t = useTranslations("activity.approval.sandboxResult");

  return (
    <section className="space-y-2 px-3 py-2.5 text-xs" role="status">
      <div className="flex flex-wrap items-center gap-2">
        <StatusBadge
          label={result.ok ? t("passed") : t("failed")}
          tone={result.ok ? "bull" : "fox"}
        />
        <span className="font-mono text-[11px] text-fg-muted">
          {t("stage")}: <span className="text-fg">{result.stage}</span>
        </span>
        {typeof result.exitCode === "number" && (
          <span className="font-mono text-[11px] tabular-nums text-fg-muted">
            {t("exitCode")}: <span className="text-fg">{result.exitCode}</span>
          </span>
        )}
        {typeof result.durationMs === "number" && (
          <span className="font-mono text-[11px] tabular-nums text-fg-muted">
            {t("duration")}: <span className="text-fg">{Math.round(result.durationMs)} ms</span>
          </span>
        )}
        {result.provider && (
          <span className="font-mono text-[11px] text-fg-muted">
            {t("provider")}: <span className="text-fg">{result.provider}</span>
          </span>
        )}
        {result.timedOut && (
          <StatusBadge label={t("timedOut")} tone="fox" />
        )}
      </div>

      {result.auditErrors && result.auditErrors.length > 0 && (
        <div>
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-fox-red">
            {t("auditErrors")}
          </div>
          <pre className="max-h-40 overflow-auto rounded-md border border-fox-red/30 bg-fox-red/5 px-2.5 py-2 font-mono text-[11px] text-fox-red">
            {result.auditErrors.join("\n")}
          </pre>
        </div>
      )}

      {result.contractErrors && result.contractErrors.length > 0 && (
        <div>
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-fox-red">
            {t("contractErrors")}
          </div>
          <pre className="max-h-40 overflow-auto rounded-md border border-fox-red/30 bg-fox-red/5 px-2.5 py-2 font-mono text-[11px] text-fox-red">
            {result.contractErrors.join("\n")}
          </pre>
        </div>
      )}

      {typeof result.stdout === "string" && result.stdout.length > 0 && (
        <div>
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-fg-muted/70">
            {t("stdout")}
          </div>
          <pre className="max-h-48 overflow-auto rounded-md border border-border-subtle bg-bg-deep px-2.5 py-2 font-mono text-[11px] leading-relaxed text-fg">
            {result.stdout}
          </pre>
        </div>
      )}

      {typeof result.stderr === "string" && result.stderr.length > 0 && (
        <div>
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-fox-red/80">
            {t("stderr")}
          </div>
          <pre className="max-h-40 overflow-auto rounded-md border border-fox-red/30 bg-bg-deep px-2.5 py-2 font-mono text-[11px] leading-relaxed text-fox-red">
            {result.stderr}
          </pre>
        </div>
      )}

      {result.parsed !== undefined && (
        <div>
          <div className="mb-1 font-mono text-[10px] uppercase tracking-[0.14em] text-fg-muted/70">
            {t("parsed")}
          </div>
          <pre className="max-h-48 overflow-auto rounded-md border border-border-subtle bg-bg-deep px-2.5 py-2 font-mono text-[11px] leading-relaxed text-fg-muted">
            {JSON.stringify(result.parsed, null, 2)}
          </pre>
        </div>
      )}
    </section>
  );
}
