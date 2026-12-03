import { randomUUID } from "node:crypto";
import { rename, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

/** Replace a complete JSON file even when a Windows reader briefly denies delete sharing. */
export async function writeAssetJson(destination: string, data: unknown) {
  const temporary = destination + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2), "utf8");
    const deadline = Date.now() + 5000;
    for (let wait = 25; ; wait = Math.min(wait * 2, 250)) {
      try {
        await rename(temporary, destination);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(code ?? ""))
          throw error;
        if (Date.now() >= deadline)
          throw new Error("The local asset index is still locked. Close any program holding the file and retry loading the report.", { cause: error });
        await delay(wait);
      }
    }
  } finally {
    await rm(temporary, { force: true, maxRetries: 3 });
  }
}
