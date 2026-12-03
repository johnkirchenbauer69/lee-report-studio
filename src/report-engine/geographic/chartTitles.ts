import type { ReportElement } from "../../types/report";

const matchingTitle: Record<string, string> = {
  "geo-availability-chart-title": "detail-chart-1-title",
  "geo-construction-chart-title": "detail-chart-2-title",
};

export const geographicChartRow = { titleY: 7.927 * 96, chartY: 8.125 * 96 };

/** Update legacy Geographic defaults while preserving custom title formatting. */
export function normalizeGeographicChartRow(
  element: ReportElement,
  siblings: readonly ReportElement[],
): ReportElement {
  const prefix = element.id.startsWith("overall-") ? "overall-" : "";
  const id = element.id.slice(prefix.length);
  if (element.type === "chart" && (id === "detail-availability-chart" || id === "detail-construction-chart")) {
    const geographic = siblings.some(item => item.id === prefix + "geo-availability-chart-title");
    return geographic && Math.abs(element.y - 578 * 4 / 3) < 0.01
      ? { ...element, y: geographicChartRow.chartY } : element;
  }
  if (element.type !== "text") return element;
  const match = matchingTitle[id];
  if (!match) return element;
  if (Math.abs(element.y - 752) < 0.01) element = { ...element, y: geographicChartRow.titleY };
  const { typography } = element.style;
  if ((typography?.color ?? element.style.color) !== "#762c40" ||
      (typography?.textAlign ?? element.style.textAlign) !== "left" ||
      (typography?.fontSize ?? element.style.fontSize) !== 12) return element;
  const reference = siblings.find(item => item.id === prefix + match);
  if (reference?.type !== "text") return element;
  return { ...element, style: structuredClone(reference.style) };
}
