import { afterEach, expect, it, vi } from "vitest";
import { ChromiumPdfClient, PdfPublicationError } from "./ChromiumPdfClient";
import { sampleTemplate } from "../../data/sampleTemplate";

const render = () => new ChromiumPdfClient().render({
  template: { ...sampleTemplate, id: "industrial-market-geographic" }, data: {}, title: "Geographic",
});
afterEach(() => vi.unstubAllGlobals());

it("keeps the page and asset details of a publication blocker", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "Missing image", issues: [
    { pageId: "cover", elementId: "photo", message: "Unavailable" },
  ] }, { status: 422 }));
  await expect(render()).rejects.toThrow("cover · photo · Unavailable");
});

it("rejects HTML returned as a successful PDF response", async () => {
  vi.stubGlobal("fetch", async () => new Response("<html>", { headers: { "content-type": "application/pdf" } }));
  await expect(render()).rejects.toBeInstanceOf(PdfPublicationError);
});

it.each([19_999_999, 20_000_000])("checks the delivered Geographic file at %i bytes", async size => {
  vi.stubGlobal("fetch", async () => new Response(new Blob(["%PDF-", new Uint8Array(size - 5)], { type: "application/pdf" })));
  if (size < 20_000_000) expect((await render()).size).toBe(size);
  else await expect(render()).rejects.toBeInstanceOf(PdfPublicationError);
});
