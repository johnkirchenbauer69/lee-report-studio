import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFRef, PDFStream } from "pdf-lib";

const contents = PDFName.of("Contents");
const filter = PDFName.of("Filter");

/** Chromium paints the same street geometry for both road casings and centerlines.
 * A PDF Contents array plays streams in sequence, including repeated references.
 * Split at complete operator lines so the decoded drawing commands stay byte-identical.
 */
export function compressVectorPages(pdf: PDFDocument) {
  const ctx = pdf.context;
  const references = new Map<PDFRef, number>();
  function count(value: unknown) {
    if (value instanceof PDFRef) references.set(value, (references.get(value) ?? 0) + 1);
    else if (value instanceof PDFStream) count(value.dict);
    else if (value instanceof PDFDict) for (const [, entry] of value.entries()) count(entry);
    else if (value instanceof PDFArray) for (const entry of value.asArray()) count(entry);
  }
  for (const [, obj] of ctx.enumerateIndirectObjects()) count(obj);

  for (const page of pdf.getPages()) {
    const ref = page.node.get(contents);
    if (!(ref instanceof PDFRef) || references.get(ref) !== 1) continue;
    const stream = ctx.lookup(ref);
    if (!(stream instanceof PDFRawStream) || stream.contents.length < 256_000 ||
        stream.dict.get(filter) !== PDFName.of("FlateDecode") ||
        stream.dict.keys().some(key => !["/Filter", "/Length"].includes(key.toString()))) continue;
    const raw = inflateSync(stream.contents);
    const commands = raw.toString("latin1");
    // Inline image data and literal strings may contain non-operator newlines.
    if (/(?:^|\s)BI\s|\(/.test(commands)) continue;
    const runs = [];
    const counts = new Map<string, number>();
    for (const match of commands.matchAll(/^(?:[-.\d]+ [-.\d]+ [ml]\n){32,}/gm)) {
      if (match[0].length < 2048) continue;
      const start = match.index, end = start + match[0].length;
      const key = createHash("sha256").update(raw.subarray(start, end)).digest("hex");
      counts.set(key, (counts.get(key) ?? 0) + 1);
      runs.push({ start, end, key });
    }
    if (!runs.some(run => counts.get(run.key)! > 1)) continue;
    const packed: Buffer[] = [];
    const sequence: number[] = [];
    const index = new Map<string, number>();
    function append(start: number, end: number, key?: string) {
      if (start === end) return;
      let slot = key === undefined ? undefined : index.get(key);
      if (slot === undefined) {
        slot = packed.length;
        packed.push(deflateSync(raw.subarray(start, end), { level: 9 }));
        if (key !== undefined) index.set(key, slot);
      }
      sequence.push(slot);
    }
    let cursor = 0;
    for (const run of runs) {
      if (counts.get(run.key)! < 2) continue;
      append(cursor, run.start);
      append(run.start, run.end, run.key);
      cursor = run.end;
    }
    append(cursor, raw.length);
    const estimatedSize = packed.reduce((n, data) => n + data.length + 100, sequence.length * 14);
    if (estimatedSize >= stream.contents.length) continue;
    const refs = packed.map(data => ctx.register(ctx.stream(data, { Filter: "FlateDecode" })));
    page.node.set(contents, ctx.obj(sequence.map(slot => refs[slot]!)));
    ctx.delete(ref);
  }
}
