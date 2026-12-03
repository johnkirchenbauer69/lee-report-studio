import { getReportDataProvider } from "../../data-providers/providerRegistry";
import type { ReportDataProviderResult } from "../../data-providers/ReportDataProvider";
import type { ReportTemplate } from "../../types/report";
import { buildPresentationModel, freezePresentationStatistics } from "../bindings/presentationModel";
import { calculateOverallMarket } from "../calculations/marketCalculations";
import { industrialMarketReportSchema } from "../schema/industrialMarketReport";
import type {
  ReportGenerationRequest,
  ReportInstance,
} from "../schema/generation";
import { REPORT_INSTANCE_SCHEMA_VERSION } from "../schema/generation";
import {
  evaluateReportReadiness,
  validateRequestConsistency,
} from "../validation/reportValidation";
import { expandTemplatePages } from "./repeaters";
import { prepareTemplateForReport } from "./prepareTemplate";
import { applyMarketHighlightLayout } from "../layout/marketHighlightLayout";
import { normalizeReportTemplateFonts } from "../../services/templateNormalization";
import {
  collectManagedFontReferences,
  findNonApprovedFontUsages,
} from "../../services/fontGovernance";
import {
  initializeNarratives,
  narrativeReadinessIssues,
} from "../narratives/workflow";

export interface GenerationProgress {
  stage:
    | "loading"
    | "normalizing"
    | "calculating"
    | "reconciling"
    | "validating"
    | "building-presentation"
    | "expanding"
    | "creating"
    | "complete";
  message: string;
}

const progress = (
  callback: ((progress: GenerationProgress) => void) | undefined,
  stage: GenerationProgress["stage"],
  message: string,
) => callback?.({ stage, message });

const templateChecksum = async (template: ReportTemplate) => {
  const bytes = new TextEncoder().encode(JSON.stringify(template));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

const reportDataChecksum = async (report: unknown) => {
  const bytes = new TextEncoder().encode(JSON.stringify(report));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

export async function loadSourceData(request: ReportGenerationRequest) {
  return getReportDataProvider(request.source.provider).loadReportData(request);
}

export function normalizeReportData(result: ReportDataProviderResult) {
  return industrialMarketReportSchema.parse(result.report);
}

export function calculateDerivedMetrics(
  report: ReturnType<typeof normalizeReportData>,
  request: ReportGenerationRequest,
  provider?: ReportDataProviderResult["provider"],
) {
  if (provider === "ascendix") return report;
  return calculateOverallMarket(report, request);
}

export function reconcileSources(
  report: ReturnType<typeof normalizeReportData>,
) {
  const overrides = new Map(
    report.presentationOverrides.map((override) => [
      override.fieldPath,
      override,
    ]),
  );
  return {
    ...report,
    provenance: report.provenance.map((record) => {
      const override = overrides.get(record.fieldPath);
      if (record.status !== "conflict" || !override) return record;
      return {
        ...record,
        status: "override" as const,
        authority: override.authority,
        note: override.reason,
      };
    }),
  };
}

export function buildDraftReportLayout(
  template: ReportTemplate,
  report: Parameters<typeof prepareTemplateForReport>[1],
  presentationData: unknown,
  provider: ReportGenerationRequest["source"]["provider"],
  pageSelection?: ReportGenerationRequest["pageSelection"],
) {
  const preparedTemplate = prepareTemplateForReport(
    template,
    report,
    presentationData,
    provider,
  );

  const expandedPages = expandTemplatePages(
    preparedTemplate,
    presentationData,
    pageSelection,
  );
  // Content-aware Market Highlights layout: collapses empty property-card
  // sections to a compact strip and reallocates the reclaimed height to
  // populated sections, instead of padding to a fixed 3x3 placeholder grid.
  const highlightLayoutPages = applyMarketHighlightLayout(
    expandedPages,
    presentationData,
  );
  // The layout pass above can introduce new text elements (empty-state
  // labels) after font governance already ran in prepareTemplateForReport.
  // Re-pin managed fonts so every text element -- original or newly added --
  // carries the same governed fontAssetId/fontChecksum before publication.
  return normalizeReportTemplateFonts(
    { ...preparedTemplate, pages: highlightLayoutPages },
    preparedTemplate.assets ?? [],
  );

}

export async function generateReportInstance(
  template: ReportTemplate,
  request: ReportGenerationRequest,
  onProgress?: (progress: GenerationProgress) => void,
): Promise<ReportInstance> {
  if (
    request.templateId !== template.id ||
    request.templateVersion !== template.version
  )
    throw new Error(
      `Requested template ${request.templateId} v${request.templateVersion} does not match loaded template ${template.id} v${template.version}.`,
    );
  const loadedTemplateChecksum = await templateChecksum(template);
  if (
    request.templateChecksum &&
    request.templateChecksum !== loadedTemplateChecksum
  )
    throw new Error(
      `Requested template checksum ${request.templateChecksum} does not match loaded template checksum ${loadedTemplateChecksum}.`,
    );
  progress(
    onProgress,
    "loading",
    request.source.provider === "ascendix"
      ? "Connecting to Salesforce, loading market data, and creating a source snapshot"
      : `Loading ${request.source.provider} source data`,
  );
  const providerResult = await loadSourceData(request);

  progress(
    onProgress,
    "normalizing",
    request.source.provider === "ascendix"
      ? "Validating the shared Report Data Service snapshot"
      : "Validating normalized source records",
  );
  const normalized = normalizeReportData(providerResult);
  if (template.id === "industrial-market-geographic") {
    const missing = normalized.submarketDetails.filter(detail => !detail.activityMapAssetUrl || !detail.activityMapChecksum || !detail.featuredAvailability);
    if (missing.length) throw new Error(`Geographic requires a saved source snapshot with activity maps and featured-listing decisions for every submarket. Select Salesforce with the Geographic basemap library configured. Missing: ${missing.map(detail => detail.name).join(", ")}.`);
    if (template.version === "1.2.0" && (!normalized.overallActivityMapAssetUrl || !normalized.overallActivityMapChecksum))
      throw new Error("Geographic v1.2 requires a frozen, integrity-checked Overall Market activity map.");
  }
  const consistencyIssues = validateRequestConsistency(normalized, request);
  if (consistencyIssues.length) {
    throw new Error(
      `Source consistency validation failed:\n${consistencyIssues.map((issue) => `- ${issue.message}`).join("\n")}`,
    );
  }

  progress(
    onProgress,
    "calculating",
    "Calculating metrics from the declared analytical universe",
  );
  const calculated = calculateDerivedMetrics(
    normalized,
    request,
    providerResult.provider,
  );

  progress(
    onProgress,
    "reconciling",
    "Applying explicit, auditable source reconciliations",
  );
  const reconciled = ["industrial-market-classic", "industrial-market-geographic"].includes(template.id)
    ? freezePresentationStatistics(reconcileSources(calculated)) : reconcileSources(calculated);

  progress(onProgress, "validating", "Evaluating report readiness");
  const dataReadiness = evaluateReportReadiness(
    reconciled,
    template,
    providerResult.provider,
  );
  const fontIssues = findNonApprovedFontUsages(template).map((usage) => ({
    path: `pages.${usage.pageId}.elements.${usage.elementId}.font`,
    message: `${usage.elementName} uses non-approved managed font ${usage.family} (${usage.status}); publication is blocked.`,
    level: "blocking" as const,
    category: "readiness" as const,
  }));
  const reportDataHash =
    providerResult.snapshot?.hash ?? (await reportDataChecksum(reconciled));
  const narratives = initializeNarratives(request.period, reportDataHash);
  const narrativeIssues = narrativeReadinessIssues(narratives);
  const readiness = {
    ...dataReadiness,
    canApprove: false,
    canPublish: false,
    blockers: [...dataReadiness.blockers, ...fontIssues, ...narrativeIssues],
    issues: [...dataReadiness.issues, ...fontIssues, ...narrativeIssues],
  };
  const structuralErrors = readiness.issues.filter(
    (issue) => issue.level === "error",
  );
  if (structuralErrors.length) {
    throw new Error(
      `Report validation failed:\n${structuralErrors.map((issue) => `${issue.path}: ${issue.message}`).join("\n")}`,
    );
  }

  progress(
    onProgress,
    "building-presentation",
    "Building formatted presentation values",
  );
  const narrativeReadyReport = {
    ...reconciled,
    overallMarket: { ...reconciled.overallMarket, narrative: "" },
    submarketDetails: reconciled.submarketDetails.map((detail) => ({
      ...detail,
      narrative: "",
    })),
  };
  const presentationData = buildPresentationModel(narrativeReadyReport);
  progress(onProgress, "expanding", "Expanding selected detail pages and repeating components");
  const { pages } = buildDraftReportLayout(template, narrativeReadyReport, presentationData, providerResult.provider, request.pageSelection);

  progress(onProgress, "creating", "Creating versioned report instance");
  const instance: ReportInstance = {
    schemaVersion: REPORT_INSTANCE_SCHEMA_VERSION,
    revision: 0,
    id: `report-${crypto.randomUUID()}`,
    templateId: template.id,
    templateVersion: template.version,
    templateChecksum: loadedTemplateChecksum,
    sourceTemplateSnapshot: {
      name: template.name,
      settings: template.settings
        ? structuredClone(template.settings)
        : undefined,
    },
    generationRequest: structuredClone(request),
    provider: providerResult.provider,
    sourceMetadata: structuredClone(providerResult.sourceMetadata),
    sourceSnapshotId: providerResult.snapshot?.id,
    sourceSnapshotHash: providerResult.snapshot?.hash,
    reportDefinitionVersion: providerResult.snapshot?.reportDefinitionVersion,
    generatedAt: new Date().toISOString(),
    dataSnapshot: structuredClone(narrativeReadyReport),
    pages,
    fontReferences: collectManagedFontReferences({ ...template, pages }),
    manualOverrides: [],
    narratives,
    readiness,
    status: "draft",
  };
  progress(
    onProgress,
    "complete",
    readiness.canPublish
      ? "Report ready to edit and publish"
      : `Draft ready with ${readiness.blockers.length} publication blocker${readiness.blockers.length === 1 ? "" : "s"}`,
  );
  return instance;
}
