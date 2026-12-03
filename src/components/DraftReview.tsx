import { useEffect, useMemo, useRef, useState } from "react";
import { q2SampleReport } from "../data-providers/sample/q2SampleReport";
import { buildPresentationModel } from "../report-engine/bindings/presentationModel";
import { buildDraftReportLayout } from "../report-engine/generation/generateReport";
import { prepareTemplateForPublication } from "../report-engine/generation/prepareTemplate";
import type { ReportInstance } from "../report-engine/schema/generation";
import { PrintPages } from "../renderers/browser/PrintReport";
import { reportInstanceStore } from "../services/reportInstanceStore";
import { compareTemplates } from "../services/templateComparison";
import { templateStore } from "../services/templateStore";
import type { ReportTemplate } from "../types/report";
import type { StoredTemplateVersion } from "../types/templateLibrary";
import type { SavedReportSummary } from "./ApplicationHub";
import { ReviewDialog } from "./ReviewDialog";
import "./draftReview.css";

type View = "compare" | "preview";
interface Props {
  draft: ReportTemplate;
  initialView: View;
  normalizePublished: (record: ReportTemplate, draft: ReportTemplate) => ReportTemplate;
  onClose: () => void;
}

export function DraftReview({ draft, initialView, normalizePublished, onClose }: Props) {
  const [view, setView] = useState(initialView);
  const [published, setPublished] = useState<StoredTemplateVersion | null>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    templateStore.getPublished(draft.id)
      .then(record => { if (active) setPublished(record ?? null); })
      .catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [draft.id, attempt]);
  const groups = useMemo(() => published ? compareTemplates(normalizePublished(published.template, draft), draft) : [],
    [published, draft, normalizePublished]);
  return <ReviewDialog wide title="Review template draft" onClose={onClose}>
    <p>{draft.name} · Draft v{draft.version} · Includes current editor changes</p>
    <div className="draft-review-tabs">
      <button aria-pressed={view === "compare"} onClick={() => setView("compare")}>Compare to published</button>
      <button aria-pressed={view === "preview"} onClick={() => setView("preview")}>Preview report</button>
    </div>
    {view === "preview" ? <DraftReportPreview draft={draft} /> : error ? <p role="alert">{error} <button onClick={() => retry(n => n + 1)}>Retry comparison</button></p>
      : published === undefined ? <p role="status">Loading published template…</p>
      : published === null ? <p>This family has no published template yet.</p>
      : <><p><strong>Published v{published.version} → Draft v{draft.version}</strong> · {groups.length
        ? `${groups.reduce((count, group) => count + group.changes.length, 0)} changes` : "No layout or settings changes"}</p>
        {groups.map(group => <details key={group.id} className="draft-change-group" open={groups.length === 1 || undefined}>
          <summary>{group.name} ({group.changes.length})</summary>
          <table><thead><tr><th>Element or setting</th><th>Published</th><th>Draft</th></tr></thead>
            <tbody>{group.changes.map((change, index) => <tr key={index}>
              <th scope="row">{change.subject}<small>{change.field}</small></th><td>{change.before}</td><td>{change.after}</td>
            </tr>)}</tbody></table>
        </details>)}</>}
  </ReviewDialog>;
}

function DraftReportPreview({ draft }: { draft: ReportTemplate }) {
  const [actualSize, setActualSize] = useState(false);
  const paper = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState(1);
  const [reports, setReports] = useState<SavedReportSummary[]>([]);
  const [source, setSource] = useState("");
  const [snapshot, setSnapshot] = useState<ReportInstance>();
  const [error, setError] = useState("");
  const [listError, setListError] = useState("");
  const [attempt, retry] = useState(0);
  const [index, setIndex] = useState(0);
  useEffect(() => {
    let active = true;
    setListError("");
    fetch("/api/market-assets/reports").then(async r => {
      if (!r.ok) throw new Error("Saved reports could not be loaded.");
      const all: SavedReportSummary[] = await r.json();
      const matching = all.filter(item => item.templateId === draft.id)
        .sort((a,b) => (b.modifiedAt ?? b.generatedAt).localeCompare(a.modifiedAt ?? a.generatedAt));
      if (active) { setReports(matching); setSource(current => current || matching[0]?.id || "sample"); }
    }).catch(e => { if (active) { setListError(e.message); setSource(current => current || "sample"); } });
    return () => { active = false; };
  }, [draft.id, attempt]);
  useEffect(() => {
    let active = true;
    setError(""); setSnapshot(undefined); setIndex(0);
    if (source && source !== "sample") reportInstanceStore.get(source)
      .then(record => { if (active) setSnapshot(record); }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [source, attempt]);
  const result = useMemo(() => {
    if (source !== "sample" && (!snapshot || snapshot.id !== source)) return;
    try {
      const instance = source === "sample" ? undefined : snapshot;
      const report = instance?.dataSnapshot ?? q2SampleReport;
      const data = buildPresentationModel(report);
      const layout = buildDraftReportLayout(draft, report, data, instance?.provider ?? "sample", instance?.generationRequest.pageSelection);
      return { template: prepareTemplateForPublication(layout), data };
    } catch (reason) { return { error: reason instanceof Error ? reason.message : String(reason) }; }
  }, [draft, source, snapshot]);
  const pages = result?.template?.pages.filter(page => !page.hidden) ?? [];
  const pageIndex = Math.min(index, Math.max(0, pages.length - 1));
  const page = pages[pageIndex];
  useEffect(() => {
    const frame = paper.current;
    if (!frame || !page) return;
    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      setFit(Math.min(1, width / page.width, height / page.height));
    });
    resize.observe(frame);
    return () => resize.disconnect();
  }, [page]);
  return <div className="draft-report-preview">
    <label>Preview data <select value={source} onChange={e => { setIndex(0); setSource(e.target.value); }}>
      {!source && <option value="">Loading saved reports…</option>}
      {reports.map(r => <option key={r.id} value={r.id}>{r.period} · {r.name} · {r.status} · {new Date(r.modifiedAt ?? r.generatedAt).toLocaleString()}</option>)}
      <option value="sample">Sample · Chicago · 2026 Q2</option>
    </select></label>
    <p>{source === "sample" ? "Sample data may leave Geographic maps and listings empty." : "Uses the selected report’s saved data with your current draft layout."} Previewing does not save or publish changes.</p>
    {(listError || error) && <p role="alert">{listError || error} <button onClick={() => retry(n => n+1)}>Retry</button></p>}
    {result?.error ? <p role="alert">{result.error}</p> : !result ? !error && <p role="status">Preparing preview…</p>
      : !page ? <p>This draft has no visible pages.</p> : result.template && <>
        <div className="draft-preview-nav">
          <button disabled={!pageIndex} onClick={() => setIndex(pageIndex-1)}>Previous</button>
          <label>Page <select value={pageIndex} onChange={e => setIndex(Number(e.target.value))}>
            {pages.map((item,i) => <option key={item.id} value={i}>{i+1} · {item.name}</option>)}</select> of {pages.length}</label>
          <button disabled={pageIndex+1 >= pages.length} onClick={() => setIndex(pageIndex+1)}>Next</button>
          <button aria-pressed={actualSize} onClick={() => setActualSize(value => !value)}>{actualSize ? "Fit page" : "Actual size"}</button>
        </div>
        <div ref={paper} className="draft-preview-paper"><div style={{ zoom: actualSize ? 1 : fit }}>
          <PrintPages template={result.template} data={result.data} pageIndex={pageIndex} />
        </div></div>
      </>}
  </div>;
}
