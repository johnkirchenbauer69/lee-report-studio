import type { ReportTemplate } from "../../types/report";
import type { ReportRenderer } from "../ReportRenderer";

export class PdfPublicationError extends Error {}

export class ChromiumPdfClient implements ReportRenderer<
  { template: ReportTemplate; data: unknown; title: string },
  Blob
> {
  async render(
    input: { template: ReportTemplate; data: unknown; title: string },
    options?: { signal?: AbortSignal },
  ) {
    const response = await fetch("/api/render/pdf", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
      signal: options?.signal,
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => ({}));
      if (![502, 503, 504].includes(response.status)) {
        const details = (Array.isArray(failure.issues) ? failure.issues : [])
          .map((issue: { pageId: string; elementId: string; message: string }) =>
            [issue.pageId, issue.elementId, issue.message].filter(Boolean).join(" · "));
        throw new PdfPublicationError([failure.error || "PDF rendering failed.", ...details].join("\n"));
      }
      throw new Error(failure.error ?? "PDF renderer unavailable");
    }
    const blob = await response.blob();
    if (!blob.type.startsWith("application/pdf") || await blob.slice(0, 5).text() !== "%PDF-")
      throw new PdfPublicationError("The renderer did not return a valid PDF. Please retry.");
    if (input.template.id === "industrial-market-geographic" && blob.size >= 20_000_000)
      throw new PdfPublicationError("The Geographic PDF exceeds the 20 MB email limit.");
    return blob;
  }
}

export async function exportChromiumPdf(
  template: ReportTemplate,
  data: unknown,
  fileName: string,
) {
  const blob = await new ChromiumPdfClient().render({
    template,
    data,
    title: template.name,
  });
  const url = URL.createObjectURL(blob),
    anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.click();
  URL.revokeObjectURL(url);
}
