import { mkdtemp, readFile, readdir, rm, writeFile, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeAssetJson } from "./writeAssetJson";

vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, rename: vi.fn(fs.rename) };
});

let root: string;
let manifest: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "studio-manifest-"));
  manifest = path.join(root, "assets.json");
  await writeFile(manifest, "[]");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it.skipIf(process.platform !== "win32")("commits the same staged manifest after a transient Windows sharing error", async () => {
  vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("locked"), { code: "EPERM" }));
  await writeAssetJson(manifest, ["asset"]);
  expect(JSON.parse(await readFile(manifest, "utf8"))).toEqual(["asset"]);
  expect(await readdir(root)).toEqual(["assets.json"]);
});

it("preserves the committed manifest and removes the temporary file on a permanent error", async () => {
  const failure = Object.assign(new Error("I/O error"), { code: "EIO" });
  vi.mocked(rename).mockRejectedValueOnce(failure);
  await expect(writeAssetJson(manifest, ["asset"])).rejects.toBe(failure);
  expect(await readFile(manifest, "utf8")).toBe("[]");
  expect(await readdir(root)).toEqual(["assets.json"]);
});
