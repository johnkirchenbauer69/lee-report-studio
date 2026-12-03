import { createHash } from "node:crypto";
import type { Locator } from "@playwright/test";
import { q2SampleReport } from "../../src/data-providers/sample/q2SampleReport";

/** Synthetic import for offline wizard tests. Exercise normal Geographic snapshot validation. */
export async function selectGeographicFixture(wizard: Locator) {
  const report = structuredClone(q2SampleReport);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M10 10h80v80H10z" fill="#d9e4ed"/></svg>';
  const url = "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64");
  const checksum = createHash("sha256").update(svg).digest("hex");
  report.report.templateId = "industrial-market-geographic";
  report.overallActivityMapAssetUrl = url;
  report.overallActivityMapChecksum = checksum;
  for (const detail of report.submarketDetails) {
    detail.activityMapAssetUrl = url;
    detail.activityMapChecksum = checksum;
    detail.featuredAvailability = { status: "empty", reason: "No qualifying listing in the test fixture." };
  }
  await wizard.getByRole("button", { name: "Normalized JSON" }).click();
  await wizard.locator('input[type="file"]').setInputFiles({
    name: "geographic-q2.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(report)),
  });
}
