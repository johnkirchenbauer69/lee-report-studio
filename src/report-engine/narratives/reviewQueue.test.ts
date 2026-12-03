import { expect, it } from "vitest";
import { initializeNarratives, narrativeReadinessIssues } from "./workflow";
import { matchesReviewFilter, needsNarrativeReview, nextUnresolved } from "./reviewQueue";
import { assessExportQa } from "../validation/exportQa";

const records = initializeNarratives("2026 Q4", "test").slice(0, 4);
records[0].status = "approved";
records[1].status = "stale";
records[1].overflow = true;
records[2].status = "approved";
records[2].text = "word ".repeat(500);

it("counts overlapping filters and includes approved narratives with overflowing text", () => {
  expect(records.filter(r => matchesReviewFilter(r, "approval"))).toEqual([records[1], records[3]]);
  expect(records.filter(r => matchesReviewFilter(r, "stale"))).toEqual([records[1]]);
  expect(records.filter(r => matchesReviewFilter(r, "overflow"))).toEqual(records.slice(1, 3));
  expect(records.filter(needsNarrativeReview)).toEqual(records.slice(1));
});

it("wraps through unresolved markets within the active filter and stops at the last remaining item", () => {
  expect(nextUnresolved(records, records[3].marketId, "all")).toBe(records[1]);
  expect(nextUnresolved(records, records[1].marketId, "overflow")).toBe(records[2]);
  expect(nextUnresolved(records, records[1].marketId, "stale")).toBeUndefined();
  expect(nextUnresolved([], "", "all")).toBeUndefined();
});

it("keeps narrative flags eligible for the PDF export override", () => {
  const issues = records.flatMap(record => narrativeReadinessIssues([record]))
    .map(issue => ({ ...issue, category: "data" as const }));
  const { blockers, warnings } = assessExportQa([], issues);
  expect(blockers).toEqual([]);
  expect(warnings.length).toEqual(issues.length);
});
