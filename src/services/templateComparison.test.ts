import { describe, expect, it } from "vitest";
import { sampleTemplate } from "../data/sampleTemplate";
import { compareTemplates } from "./templateComparison";

describe("template draft review", () => {
  it("compares authored layout independently of library version and loaded asset catalog", () => {
    expect(compareTemplates(sampleTemplate, { ...structuredClone(sampleTemplate), version: "9.0.0", assets: [] })).toEqual([]);
  });
  it("matches by ID across renames and reports position in inches and pixels", () => {
    const draft = structuredClone(sampleTemplate);
    const page = draft.pages[0];
    page.name = "Revised cover";
    const element = page.elements[0];
    element.y = 780;
    const groups = compareTemplates(sampleTemplate, draft);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ name: "Revised cover" });
    expect(groups[0].changes).toContainEqual(expect.objectContaining({ subject: element.name, field: "Y", after: "8.125 in (780 px)" }));
    expect(groups[0].changes).toContainEqual(expect.objectContaining({ field: "Name", before: "Cover", after: page.name }));
  });
  it("distinguishes page and element changes from reordering", () => {
    const draft = structuredClone(sampleTemplate);
    const page = draft.pages[0];
    const removed = page.elements.shift()!;
    page.elements.reverse();
    draft.pages = [page, { ...draft.pages[1], id: "new-page" }];
    const groups = compareTemplates(sampleTemplate, draft);
    expect(groups.find(g => g.id === page.id)?.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ subject: "Layers", field: "Order" }),
      expect.objectContaining({ subject: removed.name, field: "Element", after: "—" }),
    ]));
    expect(groups.find(g => g.id === "new-page")?.changes[0].field).toBe("Added");
    expect(groups.find(g => g.id === sampleTemplate.pages[1].id)?.changes[0].field).toBe("Removed");
  });
});
