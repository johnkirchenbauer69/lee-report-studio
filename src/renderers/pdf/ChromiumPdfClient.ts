import type { ReportTemplate } from "../../types/report";
import type { ReportRenderer } from "../ReportRenderer";

export class PdfPublicationError extends Error {}

export class ChromiumPdfClient implements ReportRenderer<
  { template: ReportTemplate; data: unknown; title: string },
  Blob
> {
  async render(
    input: { template: ReportTemplate; data: unknown; title: string },
    options?: { signal?: AbortSignal; progressId?: string; onReceive?: () => void },
  ) {
    const response = await fetch("/api/render/pdf", {
      method: "POST",
      headers: { "content-type": "application/json", ...(options?.progressId && { "x-lee-export-id": options.progressId }) },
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
    options?.onReceive?.();
    const blob = await response.blob();
    if (!blob.type.startsWith("application/pdf") || await blob.slice(0, 5).text() !== "%PDF-")
      throw new PdfPublicationError("The renderer did not return a valid PDF. Please retry.");
    if (input.template.id === "industrial-market-geographic" && blob.size >= 20_000_000)
      throw new PdfPublicationError("The Geographic PDF exceeds the 20 MB email limit.");
    return blob;
  }
}

export async function renderPdfWithProgress(
  template: ReportTemplate,
  data: unknown,
  onStage: (stage: string) => void,
) {
  const id = crypto.randomUUID();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const poll = async () => {
    try {
      const response = await fetch(`/api/render/pdf/progress/${id}`, { signal: controller.signal, cache: "no-store" });
      if (response.ok) {
        const { stage } = await response.json();
        if (!controller.signal.aborted && typeof stage === "string") onStage(stage);
      }
    } catch { /* The PDF request remains authoritative if a status update is unavailable. */ }
    if (!controller.signal.aborted) timer = setTimeout(poll, 650);
  };
  const stop = () => { controller.abort(); clearTimeout(timer); };
  timer = setTimeout(poll, 350);
  try {
    return await new ChromiumPdfClient().render({ template, data, title: template.name }, {
      progressId: id, onReceive: () => { stop(); onStage("Receiving finished PDF"); },
    });
  } finally { stop(); }
}
