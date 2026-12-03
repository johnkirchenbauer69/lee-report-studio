import { countNarrativeWords, NARRATIVE_PROMPT_PROFILES, type NarrativeRecord } from "./schema";

export const reviewFilters = {
  all: "All narratives", approval: "Needs approval", stale: "Stale", overflow: "Text overflow",
} as const;
export type ReviewFilter = keyof typeof reviewFilters;

export function hasNarrativeOverflow(record: NarrativeRecord) {
  return record.overflow || countNarrativeWords(record.text) > NARRATIVE_PROMPT_PROFILES[record.marketKind === "overall" ? "overall" : "submarket"].hardMaxWords;
}

export function matchesReviewFilter(record: NarrativeRecord, filter: ReviewFilter) {
  switch (filter) {
    case "all": return true;
    case "approval": return record.status !== "approved";
    case "stale": return record.status === "stale";
    case "overflow": return hasNarrativeOverflow(record);
  }
}

export function needsNarrativeReview(record: NarrativeRecord) {
  return record.status !== "approved" || hasNarrativeOverflow(record);
}

/** Start after the current market, wrap once, and never suggest the current item. */
export function nextUnresolved(records: NarrativeRecord[], currentId: string, filter: ReviewFilter) {
  const start = records.findIndex(record => record.marketId === currentId);
  for (let offset = 1; offset <= records.length; offset++) {
    const record = records[(start + offset) % records.length];
    if (record.marketId !== currentId && matchesReviewFilter(record, filter) && needsNarrativeReview(record)) return record;
  }
}
