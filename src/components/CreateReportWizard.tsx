import { useEffect, useMemo, useRef, useState } from "react";
import {
  q2SampleReport,
  q2Submarkets,
} from "../data-providers/sample/q2SampleReport";
import type {
  ReportGenerationRequest,
  ReportInstance,
  ReportProviderId,
} from "../report-engine/schema/generation";
import { chicagoSubmarketId } from "../report-engine/submarkets";
import type { ReportPeriodOption } from "../report-engine/schema/reportPeriods";
import { loadReportPeriods } from "../services/reportPeriodStore";
import type { StoredTemplateVersion } from "../types/templateLibrary";
import { NarrativeWorkspace } from "./NarrativeWorkspace";
import { templateStore } from "../services/templateStore";
import { canonicalTemplate } from "../report-engine/canonicalTemplates";

interface Props {
  onClose: () => void;
  onPrepare: (request: ReportGenerationRequest) => Promise<ReportInstance>;
  onReportChange: (instance: ReportInstance) => void;
  onComplete: () => void;
  generationTemplate: StoredTemplateVersion;
}
const steps = [
  "Template",
  "Period",
  "Source",
  "Geographies",
  "Data Validation",
  "Narratives",
  "Review",
];

export function CreateReportWizard({
  onClose,
  onPrepare,
  onReportChange,
  onComplete,
  generationTemplate: initialTemplate,
}: Props) {
  const [generationTemplate, setGenerationTemplate] = useState(initialTemplate);
  const [templateChoices, setTemplateChoices] = useState([initialTemplate]);
  const [templateChoiceError, setTemplateChoiceError] = useState<string>();
  useEffect(() => {
    let active = true;
    templateStore.list().then(async (summaries) => {
      const canonical = summaries.filter(item => item.status === "published" && canonicalTemplate(item.id))
        .sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true }));
      // Renaming an older version also changes its modification date. Pin the highest publication.
      const current = canonical.filter((item, index) => canonical.findIndex(other => other.id === item.id) === index);
      const choices = await Promise.all(current.map(item => templateStore.get(item.id, item.version)));
      if (active) setTemplateChoices(choices.length ? choices : [initialTemplate]);
      if (active && choices.length && !choices.some(item => item.id === initialTemplate.id && item.version === initialTemplate.version))
        setGenerationTemplate(choices.find(item => item.id === initialTemplate.id) ?? choices[0]!);
    }).catch(() => { if (active) setTemplateChoiceError("Template choices could not be loaded. Close and reopen to retry."); });
    return () => { active = false; };
  }, [initialTemplate]);
  const [step, setStep] = useState(0),
    [period, setPeriod] = useState(""),
    [provider, setProvider] = useState<ReportProviderId>("sample");
  const market = "Chicago";
  const [reportablePeriods, setReportablePeriods] = useState<ReportPeriodOption[]>([]),
    [periodsLoading, setPeriodsLoading] = useState(true),
    [periodsError, setPeriodsError] = useState<string>();
  const [calculationMode, setCalculationMode] = useState<
      "all-submarkets" | "selected-submarkets"
    >("all-submarkets"),
    [calculationSelected, setCalculationSelected] = useState(() =>
      q2Submarkets.map((item) => item.name),
    ),
    [detailedSelected, setDetailedSelected] = useState<string[]>([]),
    [file, setFile] = useState<File>(),
    [narrativeDirty, setNarrativeDirty] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<string>(),
    [prepared, setPrepared] = useState<ReportInstance>();
  useEffect(() => {
    setPrepared(undefined);
    setError(undefined);
  }, [generationTemplate.id, generationTemplate.version, generationTemplate.checksum,
    period, provider, file, calculationMode, calculationSelected, detailedSelected]);
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (canonicalTemplate(generationTemplate.id)) {
      setDetailedSelected(q2Submarkets.map(item => chicagoSubmarketId(item.name)!));
      setProvider("ascendix");
    }
  }, [generationTemplate.id]);
  useEffect(() => {
    let active = true;
    loadReportPeriods()
      .then((result) => {
        if (!active) return;
        const available = result.mode === "mock" ? result.periods : result.periods.filter((item) => item.periodEnd >= "2026-09-30");
        const benchmark = result.mode === "mock"
          ? available.find(item => item.label === q2SampleReport.report.period)
          : undefined;
        setReportablePeriods(available);
        setPeriod((current) =>
          available.some((item) => item.label === current) || current === "2026 Q4"
            ? current
            : benchmark?.label ?? available[0]?.label ?? "2026 Q4",
        );
        setPeriodsError(undefined);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setReportablePeriods([]);
        setPeriod("");
        setPeriodsError(
          reason instanceof Error
            ? reason.message
            : "Available report periods could not be loaded.",
        );
      })
      .finally(() => {
        if (active) setPeriodsLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);
  const hasMarketData = reportablePeriods.some((item) => item.label === period);
  const periods = reportablePeriods.some((item) => item.label === "2026 Q4")
    ? reportablePeriods
    : [{ label: "2026 Q4" }, ...reportablePeriods];
  const canContinue =
    provider === "sample" ? period === q2SampleReport.report.period :
    provider === "ascendix" ? hasMarketData : Boolean(file);
  const selectedLabel = useMemo(
    () =>
      detailedSelected.length === 0
        ? "No detailed pages"
        : `${detailedSelected.length} detailed page${detailedSelected.length === 1 ? "" : "s"}`,
    [detailedSelected],
  );
  const toggleDetailed = (name: string) =>
    setDetailedSelected((items) =>
      items.includes(name)
        ? items.filter((item) => item !== name)
        : [...items, name],
    );
  const toggleCalculation = (name: string) =>
    setCalculationSelected((items) =>
      items.includes(name)
        ? items.filter((item) => item !== name)
        : [...items, name],
    );
  const prepare = async () => {
    setBusy(true);
    setError(undefined);
    try {
      let configuration: unknown;
      if (file) {
        const data = await file.arrayBuffer();
        configuration =
          provider === "json"
            ? { payload: new TextDecoder().decode(data), fileName: file.name }
            : { data, fileName: file.name };
      }
      const instance = await onPrepare({
        templateId: generationTemplate.id,
        templateVersion: generationTemplate.version,
        templateChecksum: generationTemplate.checksum,
        market,
        period,
        calculationScope:
          calculationMode === "all-submarkets"
            ? { type: "all-submarkets" }
            : {
                type: "selected-submarkets",
                submarkets: calculationSelected,
              },
        pageSelection: { submarketIds: detailedSelected },
        source: { provider, configuration },
      });
      setPrepared(instance);
      setStep(5);
    } catch (reason) {
      const issue = reason as { message?: string; issues?: string[] };
      setError(
        [issue.message, ...(issue.issues ?? [])].filter(Boolean).join("\n"),
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="wizard-backdrop" role="presentation">
      <section
        className="report-wizard"
        role="dialog"
        aria-modal="true"
        aria-label="Create report"
      >
        <header>
          <div>
            <span className="eyebrow">REPORT GENERATOR</span>
            <h2>Create Report</h2>
            <p>Generate an editable report from validated market data.</p>
          </div>
          <button disabled={busy || narrativeDirty} aria-label="Close report wizard" onClick={onClose}>
            ×
          </button>
        </header>
        <ol className="wizard-steps">
          {steps.map((label, index) => (
            <li
              key={label}
              aria-current={index === step ? "step" : undefined}
              className={
                index === step ? "active" : index < step ? "complete" : ""
              }
            >
              <span>{index < step ? "✓" : index + 1}</span>
              {label}
            </li>
          ))}
        </ol>
        <div className="wizard-body">
          {step === 0 && (
            <div className="canonical-template-choices" role="radiogroup" aria-label="Report template">
            {templateChoiceError && <p role="alert">{templateChoiceError}</p>}
            {templateChoices.map(choice => <button type="button" role="radio"
              aria-checked={choice.id === generationTemplate.id && choice.version === generationTemplate.version}
              key={`${choice.id}:${choice.version}`}
              className={`wizard-choice ${choice.id === generationTemplate.id && choice.version === generationTemplate.version ? "selected" : ""}`}
              onClick={() => setGenerationTemplate(choice)}>
              <span className="template-preview">{canonicalTemplate(choice.id)
                ? <img src={canonicalTemplate(choice.id)!.preview} alt={`${canonicalTemplate(choice.id)!.shortName} design sample`} />
                : "IM"}</span>
              <div>
                <strong>{canonicalTemplate(choice.id)?.name ?? choice.name}</strong>
                <p>
                  {canonicalTemplate(choice.id)?.description ?? "LEE & Associates quarterly market report."}
                </p>
                <small>
                  {choice.status === "draft"
                    ? "Draft"
                    : "Published"}{" "}
                  version {choice.version} · Letter portrait
                </small>
              </div>
              <span className="choice-check">{choice.id === generationTemplate.id && choice.version === generationTemplate.version ? "✓" : ""}</span>
            </button>)}
            </div>
          )}
          {step === 1 && (
            <div className="wizard-form">
              <label>
                Report period
                <select
                  aria-label="Report period"
                  value={period}
                  disabled={
                    periodsLoading || Boolean(periodsError)
                  }
                  onChange={(event) => setPeriod(event.target.value)}
                >
                  {periodsLoading && <option value="">Loading periods…</option>}
                  {!periodsLoading && periodsError && (
                    <option value="">Periods unavailable</option>
                  )}
                  {!periodsLoading && !periodsError && periods.map((item) => (
                    <option
                      key={item.label}
                      value={item.label}
                    >
                      {item.label}
                    </option>
                  ))}
                </select>
                {periodsLoading && (
                  <small role="status">
                    Loading available Market_Data periods…
                  </small>
                )}
                {!periodsLoading && periodsError && (
                  <small role="alert">{periodsError}</small>
                )}
                {!periodsLoading && !periodsError && period && !hasMarketData && (
                  <small role="status">
                    Salesforce data is unavailable for {period}. You can continue with a data import.
                  </small>
                )}
              </label>
              <label>
                Market
                <input value={market} readOnly aria-readonly="true" />
              </label>
              <div className="wizard-note">
                <strong>Snapshot behavior</strong>
                <span>
                  The generated report preserves the exact normalized data and
                  generation request used at this moment.
                </span>
              </div>
            </div>
          )}
          {step === 2 && (
            <div className="source-options">
              {(
                [
                  [
                    "sample",
                    "Sample data",
                    "Use the approved Q2 benchmark fixture.",
                  ],
                  [
                    "json",
                    "Normalized JSON",
                    "Validate and import the formal report schema.",
                  ],
                  [
                    "excel",
                    "Excel workbook",
                    "Map the Q2 Submarket Stats workbook.",
                  ],
                  [
                    "ascendix",
                    "Ascendix",
                    "Use the secure server-side provider boundary.",
                  ],
                ] as [ReportProviderId, string, string][]
              ).map(([id, title, description]) => (
                <button
                  key={id}
                  className={provider === id ? "selected" : ""}
                  onClick={() => {
                    setProvider(id);
                    setFile(undefined);
                  }}
                >
                  <span className="source-icon">
                    {id === "excel"
                      ? "X"
                      : id === "json"
                        ? "{}"
                        : id === "ascendix"
                          ? "A"
                          : "S"}
                  </span>
                  <div>
                    <strong>{title}</strong>
                    <small>{description}</small>
                  </div>
                  <span>{provider === id ? "●" : "○"}</span>
                </button>
              ))}
              {(provider === "json" || provider === "excel") && (
                <div className="file-picker">
                  <input
                    ref={fileRef}
                    hidden
                    type="file"
                    accept={
                      provider === "json"
                        ? ".json,application/json"
                        : ".xlsx,.xls"
                    }
                    onChange={(event) => setFile(event.target.files?.[0])}
                  />
                  <button onClick={() => fileRef.current?.click()}>
                    {file ? "Replace file" : "Choose file"}
                  </button>
                  <span>
                    {file?.name ??
                      (provider === "json"
                        ? "Select a normalized report JSON file"
                        : "Select Submarket Stats - Data Table.xlsx")}
                  </span>
                </div>
              )}
              {provider === "sample" && period !== q2SampleReport.report.period && (
                <p role="status">Sample data is only available for {q2SampleReport.report.period}. Choose another source.</p>
              )}
              {provider === "ascendix" && !hasMarketData && (
                <p role="status">Salesforce data is unavailable for {period}. Choose a data import.</p>
              )}
            </div>
          )}
          {step === 3 && (
            <div>
              <div className="wizard-scope-section">
                <div className="geography-toolbar">
                  <div>
                    <strong>Overall Market Calculation</strong>
                    <span>
                      Defines the analytical universe for market totals.
                    </span>
                  </div>
                </div>
                <label className="scope-radio">
                  <input
                    type="radio"
                    checked={calculationMode === "all-submarkets"}
                    onChange={() => setCalculationMode("all-submarkets")}
                  />
                  <span>
                    <strong>All Chicago submarkets</strong>
                    <small>Recommended for the Overall Market report.</small>
                  </span>
                </label>
                <label className="scope-radio">
                  <input
                    type="radio"
                    checked={calculationMode === "selected-submarkets"}
                    onChange={() => setCalculationMode("selected-submarkets")}
                  />
                  <span>
                    <strong>Selected submarkets only</strong>
                    <small>Use only for intentionally scoped analysis.</small>
                  </span>
                </label>
                {calculationMode === "selected-submarkets" && (
                  <div className="geography-grid compact">
                    {q2Submarkets.map((item) => (
                      <label key={`calculation-${item.name}`}>
                        <input
                          type="checkbox"
                          checked={calculationSelected.includes(item.name)}
                          onChange={() => toggleCalculation(item.name)}
                        />
                        <span>{item.name}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
              <div className="geography-toolbar">
                <div>
                  <strong>Detailed Submarket Pages</strong>
                  <span>{selectedLabel}</span>
                </div>
                <button
                  onClick={() =>
                    setDetailedSelected(
                      detailedSelected.length === q2Submarkets.length
                        ? []
                        : q2Submarkets.map((item) =>
                            chicagoSubmarketId(item.name)!,
                          ),
                    )
                  }
                >
                  {detailedSelected.length === q2Submarkets.length
                    ? "Clear all"
                    : "Select all"}
                </button>
              </div>
              <div className="geography-grid">
                {q2Submarkets.map((item) => (
                  <label key={item.name}>
                    <input
                      type="checkbox"
                      checked={detailedSelected.includes(
                        chicagoSubmarketId(item.name)!,
                      )}
                      onChange={() =>
                        toggleDetailed(chicagoSubmarketId(item.name)!)
                      }
                    />
                    <span>{item.name}</span>
                  </label>
                ))}
              </div>
            </div>
          )}
          {step === 4 && (
            <div className="review-card">
              <div>
                <span>Template</span>
                <strong>
                  {generationTemplate.name} v{generationTemplate.version}
                </strong>
              </div>
              <div>
                <span>Period</span>
                <strong>{period}</strong>
              </div>
              <div>
                <span>Market</span>
                <strong>{market}</strong>
              </div>
              <div>
                <span>Source</span>
                <strong>
                  {provider === "sample"
                    ? "Approved sample"
                    : provider === "json"
                      ? "Normalized JSON"
                      : provider === "excel"
                        ? "Excel workbook"
                        : "Ascendix server"}
                </strong>
              </div>
              <div>
                <span>Calculation scope</span>
                <strong>
                  {calculationMode === "all-submarkets"
                    ? "All Chicago submarkets"
                    : `${calculationSelected.length} selected submarkets`}
                </strong>
              </div>
              <div>
                <span>Detailed pages</span>
                <strong>{selectedLabel}</strong>
              </div>
              <div className="pipeline-preview">
                <span>Load</span>
                <i>→</i>
                <span>Normalize</span>
                <i>→</i>
                <span>Calculate</span>
                <i>→</i>
                <span>Reconcile</span>
                <i>→</i>
                <span>Validate</span>
                <i>→</i>
                <span>Validate</span>
              </div>
              {prepared && (
                <div className="wizard-note">
                  <strong>Data snapshot ready</strong>
                  <span>
                    {prepared.dataSnapshot.submarkets.length} canonical
                    submarkets validated · {prepared.narratives.length}{" "}
                    narrative records initialized.
                  </span>
                </div>
              )}
            </div>
          )}
          {step === 5 && prepared && (
            <NarrativeWorkspace
              onDirtyChange={setNarrativeDirty}
              instance={prepared}
              onChange={(instance) => {
                setPrepared(instance);
                onReportChange(instance);
              }}
            />
          )}
          {step === 6 && prepared && (
            <div className="review-card narrative-review-summary">
              <div>
                <span>Report</span>
                <strong>
                  {prepared.generationRequest.period} {prepared.generationRequest.market} Industrial Market Report
                </strong>
              </div>
              <div>
                <span>Narratives</span>
                <strong>
                  {
                    prepared.narratives.filter(
                      (item) => item.status === "approved",
                    ).length
                  }{" "}
                  approved / {prepared.narratives.length} required
                </strong>
              </div>
              <div>
                <span>Publication readiness</span>
                <strong>
                  {prepared.readiness.canPublish
                    ? "Ready"
                    : `${prepared.readiness.blockers.length} blockers`}
                </strong>
              </div>
              <div className="wizard-note">
                <strong>Draft editing remains available</strong>
                <span>
                  Published PDF export remains blocked until all narratives are
                  approved, current, and fit their text boxes.
                </span>
              </div>
            </div>
          )}
          {error && <pre className="wizard-error">{error}</pre>}
        </div>
        <footer>
          <button
            disabled={busy || narrativeDirty}
            onClick={step === 0 ? onClose : () => setStep((value) => value - 1)}
          >
            {step === 0 ? "Cancel" : "Back"}
          </button>
          <div>
            <span>
              {step + 1} of {steps.length}
            </span>
            {step < 4 ? (
              <button
                className="primary"
                disabled={
                  (step === 0 && Boolean(templateChoiceError)) ||
                  (step === 1 &&
                    (periodsLoading || Boolean(periodsError) || !period)) ||
                  (step === 2 && !canContinue) ||
                  (step === 3 &&
                    calculationMode === "selected-submarkets" &&
                    !calculationSelected.length)
                }
                onClick={() => setStep((value) => value + 1)}
              >
                Continue
              </button>
            ) : step === 4 ? (
              <button
                className="primary"
                disabled={busy}
                onClick={prepared ? () => setStep(5) : prepare}
              >
                {busy
                  ? "Loading & validating…"
                  : prepared
                    ? "Continue"
                    : "Load & Validate Data"}
              </button>
            ) : step === 5 ? (
              <button className="primary" disabled={narrativeDirty} onClick={() => setStep(6)}>
                Review Report
              </button>
            ) : (
              <button className="primary" onClick={onComplete}>
                Open Report Editor
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}
