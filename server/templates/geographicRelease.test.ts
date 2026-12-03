import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import type { ReportTemplate } from "../../src/types/report";
import { normalizeGeographicChartRow } from "../../src/report-engine/geographic/chartTitles";

it("ships both overview rows and upgrades a saved report with the previous defaults", async () => {
  const template: ReportTemplate = JSON.parse(await readFile(
    new URL("./releases/geographic-1.3.0.json", import.meta.url), "utf8",
  ));
  for (const [pageId, prefix] of [["market-overview", "overall-"], ["submarket-overview", ""]]) {
    const { elements } = template.pages.find(page => page.id === pageId)!;
    for (const [i, name] of ["availability", "construction"].entries()) {
      const upper = elements.find(e => e.id === prefix + "detail-chart-" + (i + 1) + "-title")!;
      const lower = elements.find(e => e.id === prefix + "geo-" + name + "-chart-title")!;
      const chart = elements.find(e => e.id === prefix + "detail-" + name + "-chart")!;
      expect(lower.y).toBe(7.927 * 96);
      expect(chart.y).toBe(8.125 * 96);
      expect(lower.style).toEqual(upper.style);
      expect(lower.style.typography?.textAlign).toBe("center");
      const legacy = { ...lower, y: 752, style: { color: "#762c40", fontSize: 12, textAlign: "left" as const } };
      expect(normalizeGeographicChartRow(legacy, elements)).toEqual(lower);
      expect(normalizeGeographicChartRow({ ...chart, y: 578 * 4 / 3 }, elements)).toEqual(chart);
      const edited = { ...lower, y: 770, style: { color: "#123456" } };
      expect(normalizeGeographicChartRow(edited, elements)).toEqual(edited);
    }
  }
});
