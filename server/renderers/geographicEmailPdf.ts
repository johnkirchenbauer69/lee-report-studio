import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const emailLimit = 20_000_000;

/** Small reports already meet the target and retain their original vector artwork. */
export async function geographicEmailPdf(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.byteLength < emailLimit) return bytes;
  const directory = await mkdtemp(path.join(tmpdir(), "lee-geographic-email-"));
  try {
    const source = path.join(directory, "print.pdf");
    const target = path.join(directory, "email.pdf");
    await writeFile(source, bytes);
    await run(process.env.LEE_PDF_PYTHON || (process.platform === "win32" ? "python" : "python3"), [
      path.resolve("server/renderers/geographic_email_pdf.py"), source, target,
    ], { windowsHide: true, timeout: 480_000 });
    const output = await readFile(target);
    if (output.byteLength >= emailLimit)
      throw new Error("This Geographic report exceeds the 20 MB email limit after compression.");
    return output;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
