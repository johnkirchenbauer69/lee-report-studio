import { buildBrokerInterviewSet } from "./brokerInterviewIngestion.ts";
import { brokerRestrictedTerms } from "../../src/report-engine/narratives/brokerInterviews.ts";
import { createHash, randomUUID } from "node:crypto";
import type { ReportInstanceRepository } from "../report-instances/FileSystemReportInstanceRepository.ts";
import {
  approveNarrative,
  editNarrative,
  narrativeReadinessIssues,
  narrativeRevision,
  narrativeSnapshotIssues,
  restoreNarrativeRevision,
  unlockNarrative,
} from "../../src/report-engine/narratives/workflow.ts";
import {
  countNarrativeWords,
  type NarrativeContext,
  type NarrativeRecord,
} from "../../src/report-engine/narratives/schema.ts";
import type { ReportInstance } from "../../src/report-engine/schema/generation.ts";
import type { ExternalNarrativeJob } from "../../src/report-engine/schema/generation.ts";
import {
  buildNarrativeContext,
  narrativeReportDataFingerprint,
  publicNarrativeContext,
} from "./contextBuilder.ts";
import type { NarrativeModelClient } from "./modelClient.ts";
import {
  narrativeHandoffPrompt,
  NarrativeMcpToolError,
  REQUIRED_NARRATIVE_MCP_TOOLS,
  type NarrativeMcpBridgeClient,
  type NarrativeMcpSubmittedNarrative,
} from "./NarrativeMcpBridgeClient.ts";
import { sanitizeSalesforceDisplayValue } from "../../src/shared/salesforceIds.ts";
import {
  EXTERNAL_NARRATIVE_MODEL,
  externalBatchFailureMessage,
  planExternalBatchImport,
} from "./externalBatchImport.ts";
import { detectRepeatedBatchOpenings, validateNarrativeResult } from "./validation.ts";

/**
 * How the user-facing Generate buttons produce narratives.
 *
 * chatgpt_mcp  ChatGPT writes them through the remote LEE Intelligence MCP.
 *              No OPENAI_API_KEY is required.
 * direct_model In-process model client. Retained for CI and future use.
 *
 * There is one generation workflow. This is an internal mode, never a
 * user-facing provider picker.
 */
export type NarrativeGenerationMode = "chatgpt_mcp" | "direct_model";

export interface NarrativeServiceOptions {
  mode?: NarrativeGenerationMode;
  bridge?: NarrativeMcpBridgeClient;
}

export interface ExternalNarrativeJobState {
  job?: ExternalNarrativeJob;
  instance: ReportInstance;
}

export interface NarrativeGenerationJob {
  id: string;
  reportInstanceId: string;
  status: "queued" | "running" | "complete";
  total: number;
  completed: number;
  failed: number;
  marketIds: string[];
}

const friendlyError = (error: unknown) => {
  const message =
    error instanceof Error ? error.message : "Narrative generation failed.";
  if (/rate.?limit|429/i.test(message))
    return "The narrative service is temporarily rate limited. Please retry.";
  if (/timeout|timed out|ETIMEDOUT/i.test(message))
    return "The narrative request timed out. Please retry.";
  if (/not configured/i.test(message))
    return "AI narrative generation is not configured.";
  if (/refus/i.test(message))
    return "The narrative model declined this request. Review the context and retry.";
  if (
    /support key|numeric fact|named entity|word|structured output|incomplete/i.test(
      message,
    )
  )
    return message;
  return "The narrative service is temporarily unavailable. Please retry.";
};

const applyText = (
  instance: ReportInstance,
  record: NarrativeRecord,
): ReportInstance => {
  const dataSnapshot = structuredClone(instance.dataSnapshot);
  if (record.marketKind === "overall")
    dataSnapshot.overallMarket.narrative = record.text;
  else {
    const detail = dataSnapshot.submarketDetails.find(
      (item) =>
        item.id === record.marketId ||
        item.canonicalName === record.marketName ||
        item.displayName === record.marketName ||
        item.name === record.marketName,
    );
    if (detail) detail.narrative = record.text;
  }
  return { ...instance, dataSnapshot };
};

const withNarrativeReadiness = (instance: ReportInstance): ReportInstance => {
  const nonNarrativeIssues = instance.readiness.issues.filter(
    (issue) => !issue.path.startsWith("narratives."),
  );
  const narrativeIssues = [
    ...narrativeReadinessIssues(instance.narratives),
    ...narrativeSnapshotIssues(instance),
  ];
  const issues = [...nonNarrativeIssues, ...narrativeIssues];
  const blockers = issues.filter(
    (issue) => issue.level === "blocking" || issue.level === "error",
  );
  return {
    ...instance,
    readiness: {
      ...instance.readiness,
      canApprove: blockers.length === 0,
      canPublish: blockers.length === 0,
      blockers,
      issues,
    },
  };
};

/**
 * A narrative is stale when it no longer belongs to the report data it would
 * be exported with: its context moved (any fact, page context or editorial
 * brief change), or the exact report data it was bound to moved (snapshot
 * or a data-bearing manual override). Records created before snapshot
 * binding carry no fingerprint and keep contextHash-only staleness.
 */
export function narrativeIsStale(
  record: Pick<NarrativeRecord, "contextHash" | "reportDataFingerprint">,
  current: { contextHash: string; reportDataFingerprint: string },
) {
  if (record.contextHash && record.contextHash !== current.contextHash)
    return true;
  return Boolean(
    record.reportDataFingerprint &&
      record.reportDataFingerprint !== current.reportDataFingerprint,
  );
}

const replaceRecord = (instance: ReportInstance, record: NarrativeRecord) =>
  withNarrativeReadiness(
    applyText(
      {
        ...instance,
        narratives: instance.narratives.map((item) =>
          item.marketId === record.marketId ? record : item,
        ),
      },
      record,
    ),
  );

export class NarrativeService {
  private readonly jobs = new Map<string, NarrativeGenerationJob>();
  private readonly externalPolls = new Map<
    string,
    Promise<ExternalNarrativeJobState>
  >();
  private readonly externalStarts = new Map<string, Promise<ReportInstance>>();

  readonly mode: NarrativeGenerationMode;
  get hasPendingWork(): boolean {
    return this.externalStarts.size > 0 || this.externalPolls.size > 0 ||
      [...this.jobs.values()].some(job => job.status !== "complete");
  }
  private readonly bridge?: NarrativeMcpBridgeClient;

  constructor(
    private readonly repository: ReportInstanceRepository,
    readonly modelClient: NarrativeModelClient,
    readonly concurrency = 3,
    private readonly logger: (entry: Record<string, unknown>) => void = (
      entry,
    ) => console.info(JSON.stringify(entry)),
    options: NarrativeServiceOptions = {},
  ) {
    this.mode = options.mode ?? "direct_model";
    this.bridge = options.bridge;
  }

  /**
   * Whether the Generate buttons are live, and why.
   *
   * In chatgpt_mcp mode this is decided by the bridge — remote MCP reachable
   * and all four narrative job tools present — never by OPENAI_API_KEY.
   */
  async config() {
    if (this.mode !== "chatgpt_mcp")
      return {
        mode: this.mode,
        provider: "direct_model" as const,
        configured: this.modelClient.configured,
        model: this.modelClient.model,
        concurrency: this.concurrency,
        message: this.modelClient.configured
          ? "AI narrative generation is configured."
          : "AI narrative generation is not configured.",
      };
    const health = await this.bridgeHealth();
    return {
      mode: this.mode,
      provider: "chatgpt_mcp" as const,
      configured: health.configured,
      model: EXTERNAL_NARRATIVE_MODEL,
      concurrency: this.concurrency,
      message: health.configured
        ? "ChatGPT narrative generation is ready."
        : "LEE Intelligence MCP narrative bridge is unavailable.",
      chatGptAppUrl: this.bridge?.chatGptAppUrl,
      pollIntervalMs: this.bridge?.pollIntervalMs ?? 1_500,
      bridge: health,
    };
  }

  /** Poll cadence the browser should use against this server. */
  get pollIntervalMs() {
    return this.bridge?.pollIntervalMs ?? 1_500;
  }

  async bridgeHealth(options: { force?: boolean } = {}) {
    if (!this.bridge)
      return {
        configured: false,
        reachable: false,
        requiredToolsFound: [] as string[],
        missingTools: [...REQUIRED_NARRATIVE_MCP_TOOLS],
        checkedAt: new Date().toISOString(),
        error: "The narrative MCP bridge is not configured.",
      };
    return this.bridge.health(options);
  }

  /** Repairs only process-local work that cannot survive a server restart. */
  async recoverInterruptedJobs() {
    const instances = await this.repository.list();
    for (const candidate of instances) {
      const interruptedDirect = candidate.narratives.some(
        (record) => record.status === "generating",
      );
      const interruptedExternal =
        candidate.externalNarrativeJob?.status === "creating";
      if (!interruptedDirect && !interruptedExternal) continue;
      await this.repository.update(
        candidate.id,
        (instance) =>
          withNarrativeReadiness({
            ...instance,
            narratives: instance.narratives.map((record) =>
              record.status === "generating"
                ? {
                    ...record,
                    status: "failed" as const,
                    error:
                      "Narrative generation was interrupted by a server restart. Retry generation.",
                  }
                : record,
            ),
            externalNarrativeJob:
              instance.externalNarrativeJob?.status === "creating"
                ? {
                    ...instance.externalNarrativeJob,
                    status: "failed" as const,
                    updatedAt: new Date().toISOString(),
                    error:
                      "Narrative job creation was interrupted by a server restart. Retry Generate All.",
                    errorCode: "NARRATIVE_JOB_CREATE_FAILED",
                  }
                : instance.externalNarrativeJob,
          }),
        { operation: "narrative_restart_recovery" },
      );
      this.logger({
        event: "narrative_polling_recovered",
        reportInstanceId: candidate.id,
        recovery: "interrupted_ephemeral_job_failed",
      });
    }
  }

  async context(reportInstanceId: string, marketId: string) {
    const instance = await this.required(reportInstanceId);
    return publicNarrativeContext(
      buildNarrativeContext({ reportInstance: instance, marketId }),
    );
  }

  async refreshStaleness(reportInstanceId: string) {
    return this.repository.update(reportInstanceId, (instance) => {
      const reportDataFingerprint = narrativeReportDataFingerprint(instance);
      const narratives = instance.narratives.map((record) => {
        if (
          !record.contextHash ||
          record.status === "not_generated" ||
          record.status === "generating"
        )
          return record;
        const current = buildNarrativeContext({
          reportInstance: instance,
          marketId: record.marketId,
        });
        return narrativeIsStale(record, {
          contextHash: current.contextHash,
          reportDataFingerprint,
        })
          ? { ...record, status: "stale" as const, approvedAt: undefined }
          : record;
      });
      return withNarrativeReadiness({ ...instance, narratives });
    });
  }

  /**
   * Attaches normalized broker interview context to a report instance. The
   * raw file is parsed in memory and discarded; only the classified,
   * normalized set is persisted with the instance (never to Salesforce).
   * Markets whose broker context changed become stale through the normal
   * contextHash binding; every other market is untouched.
   */
  async uploadBrokerInterviews(
    reportInstanceId: string,
    file: { fileName: string; bytes: Uint8Array },
  ) {
    const instance = await this.required(reportInstanceId);
    const set = await buildBrokerInterviewSet({
      fileName: file.fileName,
      bytes: file.bytes,
      period: instance.dataSnapshot.report.period,
    });
    await this.repository.update(reportInstanceId, (current) => ({
      ...current,
      brokerInterviews: set,
    }));
    return this.refreshStaleness(reportInstanceId);
  }

  /** Removes broker context; subsequent (re)generation runs without it. */
  async removeBrokerInterviews(reportInstanceId: string) {
    await this.repository.update(reportInstanceId, (current) => {
      const { brokerInterviews: _removed, ...rest } = current;
      return rest;
    });
    return this.refreshStaleness(reportInstanceId);
  }

  async edit(reportInstanceId: string, marketId: string, text: string) {
    return this.repository.update(reportInstanceId, (instance) => {
      const current = this.find(instance, marketId);
      const context = buildNarrativeContext({
        reportInstance: instance,
        marketId,
      });
      return replaceRecord(instance, {
        ...editNarrative(current, text),
        contextHash: context.contextHash,
        reportDataHash: instance.sourceSnapshotHash ?? current.reportDataHash,
        reportDataFingerprint: narrativeReportDataFingerprint(instance),
        overflow: false,
      });
    });
  }

  async approve(reportInstanceId: string, marketId: string) {
    return this.repository.update(reportInstanceId, (instance) => {
      const current = this.find(instance, marketId);
      const context = buildNarrativeContext({
        reportInstance: instance,
        marketId,
      });
      const reportDataFingerprint = narrativeReportDataFingerprint(instance);
      if (
        narrativeIsStale(current, {
          contextHash: context.contextHash,
          reportDataFingerprint,
        })
      )
        return replaceRecord(instance, {
          ...current,
          status: "stale",
          approvedAt: undefined,
        });
      // Approval binds the reviewed prose to the exact data it was reviewed
      // against, including records created before snapshot binding.
      return replaceRecord(
        instance,
        approveNarrative({
          ...current,
          contextHash: context.contextHash,
          reportDataFingerprint,
        }),
      );
    });
  }

  async unlock(reportInstanceId: string, marketId: string) {
    return this.repository.update(reportInstanceId, (instance) =>
      replaceRecord(instance, unlockNarrative(this.find(instance, marketId))),
    );
  }

  async restore(
    reportInstanceId: string,
    marketId: string,
    revisionId: string,
  ) {
    return this.repository.update(reportInstanceId, (instance) =>
      replaceRecord(
        instance,
        restoreNarrativeRevision(this.find(instance, marketId), revisionId),
      ),
    );
  }

  async setOverflow(
    reportInstanceId: string,
    marketId: string,
    overflow: boolean,
  ) {
    return this.repository.update(reportInstanceId, (instance) =>
      replaceRecord(instance, { ...this.find(instance, marketId), overflow }),
    );
  }

  async generate(
    reportInstanceId: string,
    marketId: string,
    options: { instruction?: string; confirmApproved?: boolean } = {},
  ) {
    const startedAt = Date.now();
    let context = buildNarrativeContext({
      reportInstance: await this.required(reportInstanceId),
      marketId,
    });
    // The exact report data this generation is bound to. Captured inside the
    // same repository transaction that builds the context.
    let generationFingerprint = "";
    let generationSnapshotHash: string | undefined;
    let restrictedTerms: string[] = [];
    const initial = await this.repository.update(
      reportInstanceId,
      (instance) => {
        const record = this.find(instance, marketId);
        if (record.status === "approved" && !options.confirmApproved)
          throw new Error(
            "Approved narratives require explicit Unlock / Revise confirmation.",
          );
        context = buildNarrativeContext({ reportInstance: instance, marketId });
        restrictedTerms = brokerRestrictedTerms(instance.brokerInterviews, marketId);
        generationFingerprint = narrativeReportDataFingerprint(instance);
        generationSnapshotHash = instance.sourceSnapshotHash;
        return replaceRecord(instance, {
          ...record,
          status: "generating",
          error: undefined,
          regenerationInstruction:
            options.instruction?.trim().slice(0, 300) || undefined,
        });
      },
    );
    const record = this.find(initial, marketId);
    this.logger({
      event: "narrative_generation_requested",
      reportInstanceId,
      marketId,
      marketName: record.marketName,
      promptVersion: context.promptVersion,
      contextHash: context.contextHash,
    });
    try {
      const response = await this.modelClient.generate(
        context,
        options.instruction,
      );
      const validation = validateNarrativeResult(context, response.result, {
        restrictedBrokerTerms: restrictedTerms,
      });
      const errors = validation.issues.filter(
        (issue) => issue.severity === "error",
      );
      if (errors.length)
        throw new Error(errors.map((issue) => issue.message).join(" "));
      const completed = await this.repository.update(
        reportInstanceId,
        (instance) => {
          const latest = this.find(instance, marketId);
          const now = new Date().toISOString();
          // The model wrote against the generation-time context. If report
          // data moved while it was writing, keep the prose for review but
          // mark it stale so it cannot be approved or exported against the
          // newer data.
          const moved = narrativeIsStale(
            {
              contextHash: context.contextHash,
              reportDataFingerprint: generationFingerprint,
            },
            {
              contextHash: buildNarrativeContext({
                reportInstance: instance,
                marketId,
              }).contextHash,
              reportDataFingerprint: narrativeReportDataFingerprint(instance),
            },
          );
          const next: NarrativeRecord = {
            ...latest,
            text: response.result.narrative,
            status: moved ? "stale" : "draft",
            source: "ai",
            promptVersion: context.promptVersion,
            model: response.model,
            contextHash: context.contextHash,
            reportDataHash: generationSnapshotHash ?? latest.reportDataHash,
            reportDataFingerprint: generationFingerprint,
            generatedAt: now,
            approvedAt: undefined,
            claims: response.result.claims,
            contextKeysUsed: response.result.contextKeysUsed,
            qualityFlags: validation.qualityFlags,
            validationWarnings: validation.warnings,
            revisions: latest.text
              ? [...latest.revisions, narrativeRevision(latest, now)]
              : latest.revisions,
            wordCount: countNarrativeWords(response.result.narrative),
            overflow: false,
            error: moved
              ? "Report data changed while this narrative was being generated. Regenerate it."
              : undefined,
            usage: response.usage,
          };
          return replaceRecord(instance, next);
        },
      );
      this.logger({
        event: "narrative_generation_completed",
        reportInstanceId,
        marketId,
        promptVersion: context.promptVersion,
        contextHash: context.contextHash,
        model: response.model,
        durationMs: Date.now() - startedAt,
        result: "success",
      });
      return completed;
    } catch (error) {
      const message = friendlyError(error);
      const failed = await this.repository.update(
        reportInstanceId,
        (instance) =>
          replaceRecord(instance, {
            ...this.find(instance, marketId),
            status: "failed",
            error: message,
            approvedAt: undefined,
          }),
      );
      this.logger({
        event: "narrative_generation_completed",
        reportInstanceId,
        marketId,
        promptVersion: context.promptVersion,
        contextHash: context.contextHash,
        durationMs: Date.now() - startedAt,
        result: "error",
        errorCode: "narrative_generation_failed",
      });
      return failed;
    }
  }

  // --- ChatGPT / MCP external generation -----------------------------------

  private requireBridge() {
    if (this.mode !== "chatgpt_mcp" || !this.bridge)
      throw new Error(
        "ChatGPT narrative generation is not enabled for this server.",
      );
    return this.bridge;
  }

  /**
   * Markets Generate All should send. Approved and edited narratives are held
   * back unless the caller explicitly confirms overwriting them, so a batch can
   * never silently replace reviewed work.
   */
  private generateAllMarketIds(
    instance: ReportInstance,
    options: { marketIds?: string[]; includeReviewed?: boolean } = {},
  ) {
    if (options.marketIds?.length) {
      for (const marketId of options.marketIds) this.find(instance, marketId);
      return [...options.marketIds];
    }
    return instance.narratives
      .filter((record) =>
        options.includeReviewed
          ? record.status !== "generating"
          : record.status === "not_generated" || record.status === "stale",
      )
      .map((record) => record.marketId);
  }

  /**
   * Creates a narrative job on the remote MCP and parks the report in
   * "Waiting for ChatGPT". Only publication-safe context leaves this process:
   * publicNarrativeContext() strips server-only provenance and throws on any
   * raw Salesforce identifier.
   */
  startExternalGeneration(
    reportInstanceId: string,
    options: {
      marketIds?: string[];
      includeReviewed?: boolean;
      instruction?: string;
      confirmApproved?: boolean;
    } = {},
  ) {
    const active = this.externalStarts.get(reportInstanceId);
    if (active) return active;
    const start = this.createExternalGeneration(
      reportInstanceId,
      options,
    ).finally(() => {
      if (this.externalStarts.get(reportInstanceId) === start)
        this.externalStarts.delete(reportInstanceId);
    });
    this.externalStarts.set(reportInstanceId, start);
    return start;
  }

  private async createExternalGeneration(
    reportInstanceId: string,
    options: {
      marketIds?: string[];
      includeReviewed?: boolean;
      instruction?: string;
      confirmApproved?: boolean;
    } = {},
  ) {
    const bridge = this.requireBridge();
    const idempotencyKey = `narrative-attempt-${randomUUID()}`;
    let ownsReservation = false;
    let contexts: NarrativeContext[] = [];
    const instruction = options.instruction?.trim().slice(0, 300) || undefined;
    const reserved = await this.repository.update(
      reportInstanceId,
      (instance) => {
        const active = instance.externalNarrativeJob;
        if (
          active &&
          ["creating", "waiting_for_chatgpt", "importing"].includes(
            active.status,
          )
        ) {
          this.logger({
            event: "narrative_generation_request_reused",
            reportInstanceId,
            jobId: active.jobId,
          });
          return instance;
        }
        const marketIds = this.generateAllMarketIds(instance, options);
        if (!marketIds.length)
          throw new Error(
            "Every narrative is already generated or approved. Unlock a narrative to regenerate it.",
          );
        if (!options.confirmApproved)
          for (const marketId of marketIds)
            if (this.find(instance, marketId).status === "approved")
              throw new Error(
                "Approved narratives require explicit Unlock / Revise confirmation.",
              );
        contexts = marketIds.map((marketId) =>
          buildNarrativeContext({ reportInstance: instance, marketId }),
        );
        const generationScope: "all" | "selected" =
          marketIds.length === instance.narratives.length ? "all" : "selected";
        const now = new Date().toISOString();
        ownsReservation = true;
        this.logger({
          event: "narrative_generation_reservation_created",
          reportInstanceId,
          idempotencyKey,
          narrativeCount: marketIds.length,
        });
        return {
          ...instance,
          externalNarrativeJob: {
            provider: "chatgpt_mcp",
            jobId: idempotencyKey,
            idempotencyKey,
            status: "creating",
            createdAt: now,
            updatedAt: now,
            marketIds,
            generationScope,
            appUrl: bridge.chatGptAppUrl,
            contextHashes: Object.fromEntries(
              contexts.map((context) => [
                context.marketId,
                context.contextHash,
              ]),
            ),
            reportDataHash: instance.sourceSnapshotHash,
            reportDataFingerprint: narrativeReportDataFingerprint(instance),
            instruction,
          },
        };
      },
      { operation: "narrative_generation_reserve" },
    );
    if (!ownsReservation) return reserved;

    const reservation = reserved.externalNarrativeJob!;
    const publicContexts = contexts.map((context) =>
      publicNarrativeContext(context),
    );
    let created: Awaited<ReturnType<NarrativeMcpBridgeClient["createJob"]>>;
    try {
      created = await bridge.createJob({
        reportInstanceId,
        templateVersion: reserved.templateVersion,
        period: reserved.dataSnapshot.report.period,
        market: reserved.generationRequest.market,
        generationScope: reservation.generationScope,
        marketIds: reservation.marketIds,
        reportDataHash: reserved.sourceSnapshotHash,
        editorialInstruction: instruction,
        contexts: publicContexts,
        idempotencyKey,
      });
    } catch (error) {
      // Preserve the remote MCP's stable structured error (code, and the
      // market it named, when present) instead of collapsing every create
      // failure into one generic banner. Falls back to a generic message
      // only when the remote gave us nothing structured to show.
      const structured = error instanceof NarrativeMcpToolError ? error : undefined;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const safeMessage = sanitizeSalesforceDisplayValue(rawMessage, "[redacted]") || undefined;
      this.logger({
        event: "narrative_external_job_create_failed",
        reportInstanceId,
        idempotencyKey,
        errorName: error instanceof Error ? error.name : "UnknownError",
        errorCode: structured?.code,
      });
      return this.repository.update(
        reportInstanceId,
        (current) =>
          current.externalNarrativeJob?.idempotencyKey === idempotencyKey
            ? {
                ...current,
                externalNarrativeJob: {
                  ...current.externalNarrativeJob,
                  status: "failed",
                  updatedAt: new Date().toISOString(),
                  error:
                    safeMessage ??
                    "The remote narrative job could not be created. Retry Generate All.",
                  errorCode: structured?.code ?? "NARRATIVE_JOB_CREATE_FAILED",
                  ...(structured?.marketId
                    ? { errorMarketId: structured.marketId }
                    : {}),
                },
              }
            : current,
        { operation: "narrative_remote_job_create_failed" },
      );
    }
    const now = new Date().toISOString();
    this.logger({
      event: "narrative_external_job_created",
      reportInstanceId,
      jobId: created.jobId,
      idempotencyKey,
      narrativeCount: reservation.marketIds.length,
      generationScope: reservation.generationScope,
    });
    return this.repository.update(
      reportInstanceId,
      (current) => {
        if (current.externalNarrativeJob?.idempotencyKey !== idempotencyKey)
          throw new Error(
            "Narrative generation reservation was replaced unexpectedly.",
          );
        return {
          ...current,
          externalNarrativeJob: {
            ...current.externalNarrativeJob,
            jobId: created.jobId,
            status: "waiting_for_chatgpt",
            createdAt: created.createdAt || reservation.createdAt,
            updatedAt: now,
            handoffPrompt: narrativeHandoffPrompt(created.jobId, {
              geographic: reserved.templateId === "industrial-market-geographic",
              brokerContext: contexts.some((context) => Boolean(context.brokerContext)),
            }),
            expiresAt: created.expiresAt || undefined,
            error: undefined,
            errorCode: undefined,
          },
        };
      },
      { operation: "narrative_remote_job_attach" },
    );
  }

  /**
   * Polls the remote job on behalf of the browser and imports the batch the
   * moment ChatGPT submits it. The browser only ever talks to this server.
   */
  async externalJobState(
    reportInstanceId: string,
  ): Promise<ExternalNarrativeJobState> {
    const current = this.externalPolls.get(reportInstanceId);
    if (current) return current;
    const poll = this.pollExternalJobState(reportInstanceId).finally(() => {
      if (this.externalPolls.get(reportInstanceId) === poll)
        this.externalPolls.delete(reportInstanceId);
    });
    this.externalPolls.set(reportInstanceId, poll);
    return poll;
  }

  private async pollExternalJobState(
    reportInstanceId: string,
  ): Promise<ExternalNarrativeJobState> {
    const instance = await this.required(reportInstanceId);
    const job = instance.externalNarrativeJob;
    if (!job) return { instance };
    if (job.status === "creating") {
      if (this.externalStarts.has(reportInstanceId)) return { job, instance };
      const recovered = await this.patchExternalJob(reportInstanceId, {
        status: "failed",
        error:
          "Narrative job creation was interrupted by a server restart. Retry Generate All.",
        errorCode: "NARRATIVE_JOB_CREATE_FAILED",
      });
      this.logger({
        event: "narrative_polling_recovered",
        reportInstanceId,
        recovery: "interrupted_creation_failed",
      });
      return { job: recovered.externalNarrativeJob, instance: recovered };
    }
    if (job.status === "complete" || job.status === "failed")
      return { job, instance };

    const bridge = this.requireBridge();
    let remote;
    try {
      remote = await bridge.getJob(job.jobId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const gone = /expired|was not found/i.test(message);
      const updated = await this.patchExternalJob(reportInstanceId, {
        status: gone ? "expired" : "waiting_for_chatgpt",
        error: message,
      });
      return { job: updated.externalNarrativeJob, instance: updated };
    }

    if (remote.status === "expired") {
      const updated = await this.patchExternalJob(reportInstanceId, {
        status: "expired",
        error:
          "The narrative job expired before ChatGPT submitted it. Start Generate All again.",
      });
      return { job: updated.externalNarrativeJob, instance: updated };
    }
    if (remote.status !== "complete" || !remote.narratives?.length) {
      const updated = await this.patchExternalJob(reportInstanceId, {
        status: "waiting_for_chatgpt",
        error: undefined,
      });
      return { job: updated.externalNarrativeJob, instance: updated };
    }

    if (job.status !== "importing")
      await this.patchExternalJob(reportInstanceId, {
        status: "importing",
        error: undefined,
      });
    const imported = await this.importExternalGenerationBatch(
      reportInstanceId,
      {
        jobId: job.jobId,
        narratives: remote.narratives,
        remoteContextHashes: remote.contextHashes,
      },
    );
    return { job: imported.externalNarrativeJob, instance: imported };
  }

  /**
   * Re-imports a batch that is still sitting on the MCP after a rejected
   * import. A grounding fix or a data refresh should not force the analyst
   * through another ChatGPT round trip while the batch is still retrievable.
   */
  async retryExternalJobImport(reportInstanceId: string) {
    const bridge = this.requireBridge();
    const instance = await this.required(reportInstanceId);
    const job = instance.externalNarrativeJob;
    if (!job)
      throw new Error("This report has no external narrative job to import.");
    const remote = await bridge.getJob(job.jobId);
    if (remote.status === "expired")
      throw new Error(
        "The narrative job expired before it could be re-imported. Start Generate All again.",
      );
    if (remote.status !== "complete" || !remote.narratives?.length)
      throw new Error("ChatGPT has not submitted this narrative job yet.");
    return this.importExternalGenerationBatch(reportInstanceId, {
      jobId: job.jobId,
      narratives: remote.narratives,
      remoteContextHashes: remote.contextHashes,
    });
  }

  /**
   * Imports an externally generated batch through Report Studio validators.
   * Atomic: if any requested market fails, nothing is imported and existing
   * narratives are left untouched, so a quarter cannot end up half-current.
   */
  async importExternalGenerationBatch(
    reportInstanceId: string,
    input: {
      jobId: string;
      narratives: NarrativeMcpSubmittedNarrative[];
      remoteContextHashes?: Record<string, string>;
    },
  ) {
    const now = new Date().toISOString();
    const importFingerprint = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex");
    return this.repository.update(reportInstanceId, (instance) => {
      const job = instance.externalNarrativeJob;
      if (!job || job.jobId !== input.jobId)
        throw new Error(
          "This narrative batch does not belong to the current job.",
        );
      if (job.status === "complete" && job.importFingerprint) {
        if (job.importFingerprint !== importFingerprint)
          throw new Error(
            "A different narrative batch was already imported for this job.",
          );
        this.logger({
          event: "narrative_external_batch_import_skipped",
          reportInstanceId,
          jobId: input.jobId,
          reason: "duplicate",
        });
        return instance;
      }
      const plan = planExternalBatchImport({
        narratives: input.narratives,
        requestedMarketIds: job.marketIds,
        jobContextHashes: job.contextHashes ?? {},
        remoteContextHashes: input.remoteContextHashes,
        currentRecord: (marketId) =>
          instance.narratives.find((item) => item.marketId === marketId),
        currentContext: (marketId) =>
          buildNarrativeContext({ reportInstance: instance, marketId }),
        reportDataHash: instance.sourceSnapshotHash ?? "",
        jobReportDataHash: job.reportDataHash,
        jobReportDataFingerprint: job.reportDataFingerprint,
        currentReportDataFingerprint: narrativeReportDataFingerprint(instance),
        restrictedBrokerTerms: (marketId) =>
          brokerRestrictedTerms(instance.brokerInterviews, marketId),
        now,
        revision: narrativeRevision,
      });

      if (!plan.ok) {
        this.logger({
          event: "narrative_external_batch_rejected",
          reportInstanceId,
          jobId: input.jobId,
          failureCount: plan.failures.length,
          staleMarketIds: plan.staleMarketIds,
        });
        const staleIds = new Set(plan.staleMarketIds);
        return withNarrativeReadiness({
          ...instance,
          narratives: instance.narratives.map((record) =>
            staleIds.has(record.marketId) && record.status !== "approved"
              ? { ...record, status: "stale" as const, approvedAt: undefined }
              : record,
          ),
          externalNarrativeJob: {
            ...job,
            status: "failed",
            updatedAt: now,
            error: externalBatchFailureMessage(plan.failures),
          },
        });
      }

      const repeatedOpenings = detectRepeatedBatchOpenings(
        plan.records.map((record) => ({ marketId: record.marketId, text: record.text })),
      );
      const byMarket = new Map(
        plan.records.map((record) => [
          record.marketId,
          repeatedOpenings.has(record.marketId) &&
          !record.qualityFlags.includes("batch_repeated_opening")
            ? {
                ...record,
                qualityFlags: [...record.qualityFlags, "batch_repeated_opening" as const],
              }
            : record,
        ]),
      );
      let next: ReportInstance = {
        ...instance,
        narratives: instance.narratives.map(
          (record) => byMarket.get(record.marketId) ?? record,
        ),
        externalNarrativeJob: {
          ...job,
          status: "complete",
          updatedAt: now,
          importedAt: now,
          importFingerprint,
          error: undefined,
        },
      };
      for (const record of plan.records) next = applyText(next, record);
      this.logger({
        event: "narrative_external_batch_imported",
        reportInstanceId,
        jobId: input.jobId,
        narrativeCount: plan.records.length,
      });
      return withNarrativeReadiness(next);
    });
  }

  private patchExternalJob(
    reportInstanceId: string,
    patch: Partial<ExternalNarrativeJob>,
  ) {
    return this.repository.update(reportInstanceId, (instance) =>
      instance.externalNarrativeJob
        ? {
            ...instance,
            externalNarrativeJob: {
              ...instance.externalNarrativeJob,
              ...patch,
              updatedAt: new Date().toISOString(),
            },
          }
        : instance,
    );
  }

  async startGenerateAll(reportInstanceId: string) {
    const instance = await this.required(reportInstanceId);
    const marketIds = instance.narratives
      .filter(
        (record) =>
          record.status === "not_generated" || record.status === "stale",
      )
      .map((record) => record.marketId);
    const job: NarrativeGenerationJob = {
      id: `narrative-job-${randomUUID()}`,
      reportInstanceId,
      status: marketIds.length ? "queued" : "complete",
      total: marketIds.length,
      completed: 0,
      failed: 0,
      marketIds,
    };
    this.jobs.set(job.id, job);
    if (marketIds.length) void this.runJob(job.id);
    return structuredClone(job);
  }

  job(id: string) {
    const job = this.jobs.get(id);
    if (!job) throw new Error("Narrative generation job not found.");
    return structuredClone(job);
  }

  private async runJob(id: string) {
    const job = this.jobs.get(id)!;
    job.status = "running";
    let cursor = 0;
    const worker = async () => {
      while (cursor < job.marketIds.length) {
        const marketId = job.marketIds[cursor++]!;
        const result = await this.generate(job.reportInstanceId, marketId);
        const record = this.find(result, marketId);
        job.completed += 1;
        if (record.status === "failed") job.failed += 1;
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(this.concurrency, job.total) }, () =>
        worker(),
      ),
    );
    await this.flagRepeatedBatchOpenings(job.reportInstanceId, job.marketIds);
    job.status = "complete";
  }

  /**
   * Cross-market editorial QA (section H.1): flags every market in this
   * batch whose opening words recur across enough markets to read as a
   * template, even when no single narrative matches a banned pattern on its
   * own. Non-blocking — it only ever adds a quality flag.
   */
  private async flagRepeatedBatchOpenings(
    reportInstanceId: string,
    marketIds: string[],
  ) {
    await this.repository.update(reportInstanceId, (instance) => {
      const scoped = instance.narratives.filter(
        (record) => marketIds.includes(record.marketId) && record.text,
      );
      const flagged = detectRepeatedBatchOpenings(
        scoped.map((record) => ({ marketId: record.marketId, text: record.text })),
      );
      if (!flagged.size) return instance;
      return {
        ...instance,
        narratives: instance.narratives.map((record) =>
          flagged.has(record.marketId) &&
          !record.qualityFlags.includes("batch_repeated_opening")
            ? {
                ...record,
                qualityFlags: [...record.qualityFlags, "batch_repeated_opening" as const],
              }
            : record,
        ),
      };
    });
  }

  private async required(id: string) {
    const instance = await this.repository.get(id);
    if (!instance) throw new Error("Report instance not found.");
    return instance;
  }

  private find(instance: ReportInstance, marketId: string) {
    const record = instance.narratives.find(
      (item) => item.marketId === marketId,
    );
    if (!record) throw new Error("Narrative market not found.");
    return record;
  }
}
