import type { ReportPage, ReportTemplate } from "../types/report";

export interface TemplateChange {
  subject: string;
  field: string;
  before: string;
  after: string;
}

function describe(value: unknown, path: string) {
  if (value === undefined) return "—";
  if (typeof value === "number" && ["x", "y", "width", "height"].includes(path))
    return `${Number((value / 96).toFixed(3))} in (${Number(value.toFixed(3))} px)`;
  if (typeof value === "string" && value.startsWith("data:")) return "Embedded " + value.slice(5).split(/[;,]/)[0];
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function fields(changes: TemplateChange[], subject: string, before: unknown, after: unknown, path = "") {
  if (before === after) return;
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object";
  if ((record(before) || before === undefined) && (record(after) || after === undefined)) {
    const left = before ?? {}, right = after ?? {};
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)]))
      fields(changes, subject, left[key], right[key], path ? path + "." + key : key);
    return;
  }
  const label = path.replace(/^style\.(typography\.)?/, "").replace(/\./g, " › ")
    .replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^./, c => c.toUpperCase());
  changes.push({ subject, field: label, before: describe(before, path), after: describe(after, path) });
}

function order<T extends { id: string; name: string }>(changes: TemplateChange[], label: string, left: T[], right: T[]) {
  const common = left.filter(item => right.some(other => other.id === item.id));
  const next = right.filter(item => common.some(other => other.id === item.id));
  if (common.some((item, i) => item.id !== next[i].id))
    changes.push({ subject: label, field: "Order", before: common.map(i => i.name).join(" → "), after: next.map(i => i.name).join(" → ") });
}

function pageChanges(before: ReportPage, after: ReportPage) {
  const changes: TemplateChange[] = [];
  const { elements: left, ...oldPage } = before;
  const { elements: right, ...newPage } = after;
  fields(changes, "Page", oldPage, newPage);
  order(changes, "Layers", left, right);
  for (const id of new Set([...left, ...right].map(item => item.id))) {
    const a = left.find(item => item.id === id), b = right.find(item => item.id === id);
    if (a && b) fields(changes, b.name, a, b);
    else changes.push({ subject: (a ?? b)!.name, field: "Element", before: a?.type ?? "—", after: b?.type ?? "—" });
  }
  return changes;
}

export function compareTemplates(published: ReportTemplate, draft: ReportTemplate) {
  const general: TemplateChange[] = [];
  for (const field of ["name", "settings", "requiredSections", "optionalSections"] as const)
    fields(general, "Template", published[field], draft[field], field);
  order(general, "Pages", published.pages, draft.pages);
  const groups = [{ id: "template", name: "Template", changes: general }];
  for (const id of new Set([...draft.pages, ...published.pages].map(page => page.id))) {
    const a = published.pages.find(page => page.id === id), b = draft.pages.find(page => page.id === id);
    const changes = a && b ? pageChanges(a, b) : [{ subject: "Page", field: a ? "Removed" : "Added", before: a?.name ?? "—", after: b?.name ?? "—" }];
    groups.push({ id, name: (b ?? a)!.name, changes });
  }
  return groups.filter(group => group.changes.length);
}
