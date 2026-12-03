import { useEffect, useMemo, useRef, useState } from "react";
import type {
  NarrativeContextCategory,
  PublicNarrativeContext,
} from "../report-engine/narratives/schema";
import { NARRATIVE_PROMPT_PROFILES } from "../report-engine/narratives/schema";
import { hasNarrativeOverflow, matchesReviewFilter, needsNarrativeReview, nextUnresolved, reviewFilters, type ReviewFilter } from "../report-engine/narratives/reviewQueue";
import { narrativeHasUnresolvedWarnings } from "../report-engine/narratives/workflow";
import { CHICAGO_SUBMARKETS } from "../report-engine/submarkets";
import type {
  ExternalNarrativeJob,
  ReportInstance,
} from "../report-engine/schema/generation";
import { BrokerInterviewPanel } from "./BrokerInterviewPanel";
import {
  reportInstanceStore,
  type NarrativeConfig,
  type NarrativeJob,
} from "../services/reportInstanceStore";

interface Props {
  instance: ReportInstance;
  onChange: (instance: ReportInstance) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const labels: Record<NarrativeContextCategory, string> = {
  metric: "Market Metrics",
  trend: "Market Trends",
  ranking: "Submarket Rankings",
  driver: "Drivers & Contributors",
  lease: "Leases",
  sale: "Sales",
  availability: "Availability",
  construction: "Construction",
  delivery: "Deliveries",
  count: "Record Counts",
  composition: "Construction Composition",
  historical: "Historical Context",
  concentration: "Leasing Concentration",
  market_driver: "Market Drivers",
};

const statusLabel = (status: string) =>
  status.replace(/_/g, " ").replace(/^./, (value) => value.toUpperCase());

/** Resolves a canonical market id to its display name for error banners. */
const marketDisplayName = (marketId: string) =>
  marketId === "overall-market"
    ? "Overall Market"
    : CHICAGO_SUBMARKETS.find((submarket) => submarket.id === marketId)
        ?.displayName ?? marketId;

export function ExternalJobPanel({
  job,
  appUrl,
  copied,
  busy,
  onOpenApp,
  onCopy,
  onRetryImport,
  onRetryCreate,
}: {
  job: ExternalNarrativeJob;
  appUrl?: string;
  copied: boolean;
  busy: boolean;
  onOpenApp: () => void;
  onCopy: () => void;
  onRetryImport: () => void;
  onRetryCreate: () => void;
}) {
  const shortId = job.jobId.slice(0, 8);
  const waiting =
    job.status === "waiting_for_chatgpt" ||
    job.status === "creating" ||
    job.status === "importing";
  // A create failure never reached the remote (no real job exists to
  // re-import), so it always carries a stable errorCode; an import/submit
  // rejection does not. That's the reliable signal for which retry path
  // and banner heading apply.
  const isCreateFailure = job.status === "failed" && Boolean(job.errorCode);
  const heading =
    job.status === "complete"
      ? "ChatGPT narratives imported"
      : isCreateFailure
      ? "Narrative job creation failed"
      : job.status === "failed"
      ? "ChatGPT batch rejected"
      : job.status === "expired"
      ? "Narrative job expired"
      : job.status === "creating"
      ? "Creating narrative job"
      : job.status === "importing"
      ? "Importing ChatGPT narratives"
      : "Waiting for ChatGPT";
  return (
    <div
      className={`narrative-external-job status-${job.status}`}
      role="status"
      data-testid="narrative-external-job"
    >
      <div className="narrative-external-job-header">
        <strong>{heading}</strong>
        <span>
          Narrative job: <code>{shortId}</code>
        </span>
        <span>{job.marketIds.length} narrative contexts prepared</span>
      </div>
      {waiting && (
        <>
          <div className="narrative-external-job-actions">
            {appUrl && (
              <button type="button" onClick={onOpenApp}>
                Open ChatGPT
              </button>
            )}
            <button type="button" onClick={onCopy}>
              {copied ? "Handoff Prompt Copied" : "Copy Handoff Prompt"}
            </button>
          </div>
          {job.handoffPrompt && (
            <p className="narrative-handoff-prompt">{job.handoffPrompt}</p>
          )}
          <p className="narrative-external-job-status">
            Status: Waiting for LEE Intelligence to submit narratives...
          </p>
        </>
      )}
      {job.status === "failed" && (
        <div className="narrative-external-job-actions">
          {isCreateFailure ? (
            <button type="button" disabled={busy} onClick={onRetryCreate}>
              {busy ? "Retrying..." : "Retry Generate All"}
            </button>
          ) : (
            <button type="button" disabled={busy} onClick={onRetryImport}>
              {busy ? "Retrying Import..." : "Retry Import"}
            </button>
          )}
        </div>
      )}
      {job.error && (
        <p className="narrative-error" data-testid="narrative-error">
          {isCreateFailure ? (
            <>
              Narrative job creation failed
              {job.errorCode ? (
                <>
                  {" "}
                  &middot; Code: <code>{job.errorCode}</code>
                </>
              ) : null}
              {job.errorMarketId ? (
                <>
                  {" "}
                  &middot; Market: {marketDisplayName(job.errorMarketId)}
                </>
              ) : null}
              {" "}&middot; {displayErrorDetail(job.error, job.errorCode)}
            </>
          ) : (
            job.error
          )}
        </p>
      )}
    </div>
  );
}

/**
 * The stored error may already start with "CODE: " (the bridge client
 * prefixes the stable code onto the message so it survives as a single
 * string end to end). The code renders on its own above, so strip the
 * duplicate prefix here rather than showing it twice.
 */
const displayErrorDetail = (error: string, errorCode?: string) =>
  errorCode && error.startsWith(`${errorCode}: `)
    ? error.slice(errorCode.length + 2)
    : error;

export function NarrativeWorkspace({ instance, onChange, onDirtyChange }: Props) {
  if (!instance.narratives.length) return <p role="status">This report has no narratives to review.</p>;
  return <NarrativeReview key={instance.id} instance={instance} onChange={onChange} onDirtyChange={onDirtyChange} />;
}

function NarrativeReview({ instance, onChange, onDirtyChange }: Props) {
  const records = instance.narratives;
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const cursorKey = `lee-report-studio.narrative-review.${instance.id}`;
  const [selectedMarketId, setSelectedMarketId] = useState(() => {
    let last: string | null = null;
    try { last = window.sessionStorage.getItem(cursorKey); } catch { /* Storage is optional. */ }
    const resume = records.find(record => record.marketId === last && needsNarrativeReview(record));
    return (resume ?? nextUnresolved(records, last ?? "", "all") ?? records[0]).marketId;
  });
  const listRef = useRef<HTMLDivElement>(null);
  const visibleRecords = records.filter(record => matchesReviewFilter(record, filter));
  const selected = visibleRecords.find(record => record.marketId === selectedMarketId)
    ?? nextUnresolved(records, selectedMarketId, filter) ?? visibleRecords[0]
    ?? records.find(record => record.marketId === selectedMarketId) ?? records[0];
  useEffect(() => {
    if (!visibleRecords.length) return;
    setSelectedMarketId(selected.marketId);
    try { window.sessionStorage.setItem(cursorKey, selected.marketId); } catch { /* Private sessions may disable storage. */ }
    const list = listRef.current;
    const row = list?.querySelector<HTMLElement>('[aria-current="true"]');
    if (list && row) {
      const bounds = list.getBoundingClientRect(), item = row.getBoundingClientRect();
      const top = bounds.top + (list.firstElementChild?.clientHeight ?? 0);
      if (item.top < top) list.scrollTop += item.top - top;
      else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
    }
  }, [cursorKey, selected.marketId, visibleRecords.length]);
  const next = nextUnresolved(records, selected.marketId, filter);
  const [draftText, setDraftText] = useState(selected.text);
  useEffect(() => { onDirtyChange?.(draftText !== selected.text); }, [draftText, selected.text, onDirtyChange]);
  useEffect(() => {
    if(draftText === selected.text) return;
    const warn = (event: BeforeUnloadEvent) => {event.preventDefault();};
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [draftText, selected.text]);
  const [instruction, setInstruction] = useState("");
  const [context, setContext] = useState<PublicNarrativeContext>();
  const [config, setConfig] = useState<NarrativeConfig>();
  const [job, setJob] = useState<NarrativeJob>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const externalJob = instance.externalNarrativeJob;
  const waitingForChatGpt =
    externalJob?.status === "waiting_for_chatgpt" ||
    externalJob?.status === "creating" ||
    externalJob?.status === "importing";
  const chatGptMode = config?.mode === "chatgpt_mcp";

  useEffect(() => setDraftText(selected.text), [selected.marketId, selected.text]);
  useEffect(() => {
    reportInstanceStore.config().then(setConfig).catch(() =>
      setConfig({
        configured: false,
        model: "unavailable",
        concurrency: 3,
        message: "AI narrative generation is not configured.",
      }),
    );
  }, []);
  useEffect(() => {
    setContext(undefined);
    let active = true;
    reportInstanceStore
      .context(instance.id, selected.marketId)
      .then(value => { if (active) setContext(value); })
      .catch(reason => { if (active) setError(reason instanceof Error ? reason.message : String(reason)); });
    return () => { active = false; };
  }, [instance.id, selected.marketId]);
  // Poll only this server. The Report Studio API polls the remote MCP and
  // imports the batch the moment ChatGPT submits it.
  useEffect(() => {
    if (!waitingForChatGpt) return;
    let cancelled = false;
    const interval = config?.pollIntervalMs ?? 1_500;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const state = await reportInstanceStore.externalJob(instance.id);
        if (cancelled) return;
        onChange(state.instance);
        if (state.job?.status !== "waiting_for_chatgpt") setBusy(undefined);
        if (state.job?.status === "failed" || state.job?.status === "expired")
          setError(state.job.error);
      } catch (reason) {
        if (cancelled) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (!cancelled) timer = window.setTimeout(poll, interval);
      }
    };
    timer = window.setTimeout(poll, interval);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [config?.pollIntervalMs, instance.id, onChange, waitingForChatGpt]);

  useEffect(() => {
    if (!job || job.status === "complete") return;
    let cancelled = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const nextJob = await reportInstanceStore.job(instance.id, job.id);
        if (cancelled) return;
        setJob(nextJob);
        onChange(await reportInstanceStore.get(instance.id));
        if (nextJob.status === "complete") setBusy(undefined);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
        setBusy(undefined);
      } finally {
        if (!cancelled) timer = window.setTimeout(poll, 500);
      }
    };
    timer = window.setTimeout(poll, 500);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [instance.id, job, onChange]);

  const factsByCategory = useMemo(() => {
    const groups = new Map<NarrativeContextCategory, PublicNarrativeContext["facts"]>();
    context?.facts.forEach((item) =>
      groups.set(item.category, [...(groups.get(item.category) ?? []), item]),
    );
    return [...groups.entries()];
  }, [context]);
  const profile =
    NARRATIVE_PROMPT_PROFILES[
      selected.marketKind === "overall" ? "overall" : "submarket"
    ];
  const update = async (action: () => Promise<ReportInstance>) => {
    setBusy(selected.marketId);
    setError(undefined);
    try {
      onChange(await action());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(undefined);
    }
  };
  const copyHandoff = async (prompt?: string) => {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 4_000);
    } catch {
      setCopied(false);
    }
  };
  // Opened synchronously from the click so the browser keeps the user gesture.
  const openChatGptApp = () => {
    if (config?.chatGptAppUrl)
      window.open(config.chatGptAppUrl, "_blank", "noopener,noreferrer");
  };
  const startExternal = async (
    scope: "all" | "selected",
    options: { instruction?: string; confirmApproved?: boolean } = {},
  ) => {
    setBusy(scope === "all" ? "all" : selected.marketId);
    setError(undefined);
    openChatGptApp();
    try {
      const next = await reportInstanceStore.startExternalGeneration(instance.id, {
        marketIds: scope === "selected" ? [selected.marketId] : undefined,
        ...options,
      });
      onChange(next);
      await copyHandoff(next.externalNarrativeJob?.handoffPrompt);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(undefined);
    }
  };
  // The batch usually still sits on the MCP after a rejected import, so a
  // grounding fix does not need another ChatGPT round trip.
  const retryImport = async () => {
    setBusy("reimport");
    setError(undefined);
    try {
      onChange(await reportInstanceStore.retryExternalImport(instance.id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(undefined);
    }
  };
  const generate = () =>
    chatGptMode
      ? startExternal("selected", {
          instruction: instruction.trim() || undefined,
          confirmApproved: selected.status === "approved",
        })
      : update(() =>
          reportInstanceStore.generate(instance.id, selected.marketId, {
            instruction: instruction.trim() || undefined,
            confirmApproved: selected.status === "approved",
          }),
        );
  const navigateReview = (marketId: string, nextFilter = filter) => {
    if (draftText !== selected.text) {
      setError("Save your narrative edit before changing the review queue.");
      return;
    }
    setError(undefined);
    setInstruction("");
    setFilter(nextFilter);
    setSelectedMarketId(marketId);
  };
  const generateAll = async () => {
    if (chatGptMode) return startExternal("all");
    setBusy("all");
    setError(undefined);
    try {
      setJob(await reportInstanceStore.startGenerateAll(instance.id));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setBusy(undefined);
    }
  };

  return (
    <div className="narrative-workspace" data-testid="narrative-workspace">
      <div className="narrative-toolbar">
        <div>
          <strong>Narratives</strong>
          <span>Overall Market + 18 canonical submarkets</span>
        </div>
        <button
          className="primary"
          disabled={busy === "all" || !config?.configured}
          onClick={generateAll}
        >
          Generate All Narratives
        </button>
      </div>
      <BrokerInterviewPanel
        instance={instance}
        onChange={onChange}
        disabled={busy === "all"}
      />
      {config && !config.configured && (
        <div className="wizard-note warning" role="status">
          <strong>{config.message}</strong>
          <span>Manual narrative editing and approval remain available.</span>
        </div>
      )}
      {externalJob && <ExternalJobPanel
        job={externalJob}
        appUrl={config?.chatGptAppUrl}
        copied={copied}
        busy={busy === "reimport" || busy === "all"}
        onOpenApp={openChatGptApp}
        onCopy={() => copyHandoff(externalJob.handoffPrompt)}
        onRetryImport={retryImport}
        onRetryCreate={generateAll}
      />}
      {job && (
        <div className="narrative-progress" role="status">
          Generating narratives {job.completed} / {job.total}
          {job.failed ? ` · ${job.failed} failed` : ""}
        </div>
      )}
      {!instance.readiness.canPublish && (
        <div className="narrative-readiness" role="status">
          <strong>{instance.readiness.blockers.length} publication blockers</strong>
          <span>{instance.readiness.blockers[0]?.message}</span>
        </div>
      )}
      {error && <div className="narrative-error">{error}</div>}
      <div className="narrative-queue-controls">
        <label>Review filter <select value={filter} onChange={event => navigateReview(selected.marketId, event.target.value as ReviewFilter)}>
          {(Object.keys(reviewFilters) as ReviewFilter[]).map(key => <option key={key} value={key}>
            {reviewFilters[key]} ({records.filter(record => matchesReviewFilter(record, key)).length})
          </option>)}
        </select></label>
        <span role="status">{records.filter(needsNarrativeReview).length} of {records.length} unresolved</span>
        <button type="button" disabled={!next} onClick={() => next && navigateReview(next.marketId)}>Next unresolved</button>
      </div>
      {!visibleRecords.length ? <p role="status">No narratives match this filter. <button onClick={() => navigateReview(selected.marketId, "all")}>Show all narratives</button></p> :
      <div className="narrative-layout">
        <div className="narrative-list" ref={listRef} role="list" aria-label="Narrative markets">
          <div className="narrative-list-header">
            <span>Market</span><span>Status</span><span>Words</span><span>Warnings</span>
          </div>
          {visibleRecords.map((record) => (
            <button
              key={record.marketId}
              role="listitem"
              className={record.marketId === selected.marketId ? "selected" : ""}
              aria-current={record.marketId === selected.marketId ? "true" : undefined}
              onClick={() => navigateReview(record.marketId)}
            >
              <strong>{record.marketName}{hasNarrativeOverflow(record) && <small className="queue-overflow">Text overflow</small>}</strong>
              <span className={`narrative-status status-${record.status}`}>
                {statusLabel(record.status)}
              </span>
              <span>{record.wordCount}</span>
              <span>
                {(record.validationWarnings?.length ?? record.qualityFlags.length) +
                  (hasNarrativeOverflow(record) ? 1 : 0)}
              </span>
            </button>
          ))}
        </div>
        <div className="narrative-editor">
          <header>
            <div>
              <h3>{selected.marketName}</h3>
              <span className={`narrative-status status-${selected.status}`}>
                {statusLabel(selected.status)}
              </span>
            </div>
            <span>{draftText.trim() ? draftText.trim().split(/\s+/).length : 0} / {profile.hardMaxWords} words</span>
          </header>
          <textarea
            aria-label={`${selected.marketName} narrative`}
            value={draftText}
            onChange={(event) => setDraftText(event.target.value)}
            className={draftText.trim().split(/\s+/).length > profile.hardMaxWords ? "overflow" : ""}
          />
          {(selected.overflow || draftText.trim().split(/\s+/).length > profile.hardMaxWords) && (
            <p className="narrative-overflow">Narrative exceeds its publication-safe text capacity.</p>
          )}
          <label className="narrative-instruction">
            Optional regeneration instruction
            <input
              value={instruction}
              maxLength={300}
              placeholder="Example: Emphasize leasing activity."
              onChange={(event) => setInstruction(event.target.value)}
            />
          </label>
          <div className="narrative-actions">
            <button
              disabled={busy === selected.marketId || draftText === selected.text}
              onClick={() => update(() => reportInstanceStore.edit(instance.id, selected.marketId, draftText))}
            >Save Edit</button>
            {selected.status === "approved" ? (
              <button onClick={() => update(() => reportInstanceStore.unlock(instance.id, selected.marketId))}>
                Unlock / Revise
              </button>
            ) : (
              <button disabled={!config?.configured || busy === selected.marketId} onClick={generate}>
                {selected.status === "not_generated" ? "Generate" : "Regenerate"}
              </button>
            )}
            <button
              className="primary"
              disabled={!selected.text.trim() || selected.status === "approved" || busy === selected.marketId}
              onClick={() => update(() => reportInstanceStore.approve(instance.id, selected.marketId))}
            >Approve</button>
          </div>
          {selected.status !== "approved" && narrativeHasUnresolvedWarnings(selected) && (
            <p className="narrative-approve-warning" role="status">
              This narrative has unresolved review warnings (see below). Approval is still
              allowed — the reviewer is the final authority — but please read them first.
            </p>
          )}
          {selected.error && <p className="narrative-error">{selected.error}</p>}
          {!!selected.qualityFlags.length && (
            <div className="quality-flags">
              {selected.qualityFlags.map((flag) => <span key={flag}>{statusLabel(flag)}</span>)}
            </div>
          )}
          {!!selected.validationWarnings?.length && (
            <div className="narrative-review-warnings" role="status">
              <strong>
                {selected.validationWarnings.length} review{" "}
                {selected.validationWarnings.length === 1 ? "warning" : "warnings"} — imported
                for review, not blocking
              </strong>
              <ul>
                {selected.validationWarnings.map((warning, index) => (
                  <li key={`${warning.flag}-${index}`}>
                    <span className={`warning-kind warning-kind-${warning.flag}`}>
                      {warning.flag === "entity_validation_warning"
                        ? "Entity warning"
                        : warning.flag === "numeric_validation_warning"
                        ? "Numeric warning"
                        : statusLabel(warning.flag)}
                    </span>
                    <span className="warning-phrase">“{warning.phrase}”</span>
                    <span className="warning-message">{warning.message}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <details className="narrative-evidence">
            <summary>Why did AI write this?</summary>
            {factsByCategory.map(([category, facts]) => (
              <section key={category}>
                <h4>{labels[category]}</h4>
                {facts.map((item) => (
                  <div key={item.contextKey}>
                    <strong>{item.label}</strong>
                    <span>{item.displayValue}</span>
                  </div>
                ))}
              </section>
            ))}
            {!!selected.claims.length && (
              <section>
                <h4>Claim Support</h4>
                {selected.claims.map((claim, index) => (
                  <div key={`${claim.claim}-${index}`} className="claim-support">
                    <strong>{claim.claim}</strong>
                    <span>Supported by: {claim.supportKeys.join(", ")}</span>
                  </div>
                ))}
              </section>
            )}
          </details>
          {!!selected.revisions.length && (
            <details className="narrative-revisions">
              <summary>Revision history ({selected.revisions.length})</summary>
              {selected.revisions.map((revision) => (
                <div key={revision.id}>
                  <span>{new Date(revision.timestamp).toLocaleString()} · {statusLabel(revision.status)}</span>
                  <button onClick={() => update(() => reportInstanceStore.restore(instance.id, selected.marketId, revision.id))}>Restore</button>
                </div>
              ))}
            </details>
          )}
        </div>
      </div>}
    </div>
  );
}
