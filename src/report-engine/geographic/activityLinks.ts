import { ACTIVITY_SECTIONS } from "./activity";

type Location = { latitude: number | null; longitude: number | null };

export function activityMapUrl(location?: Location | null) {
  const lat = location?.latitude, lon = location?.longitude;
  if (typeof lat !== "number" || typeof lon !== "number" ||
      !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 ||
      Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return undefined;
  return `https://www.google.com/maps/search/?api=1&query=${lat}%2C${lon}`;
}

export function activityTargets(scope: unknown) {
  const records = scope as Record<string, { address: string; location?: Location }[]> | undefined;
  return ACTIVITY_SECTIONS.flatMap(({ key, code }) =>
    (records?.[key] ?? []).slice(0, 3).flatMap((record, index) => {
      const href = activityMapUrl(record.location);
      return href ? [{ code: code + (index + 1), href, address: record.address }] : [];
    }));
}

// The SVG generator draws the anchor and badge immediately before its code.
// Saved editions use outlined glyphs with a title, earlier maps use live text.
// Read geometry only. Never insert map markup into the document.
export function activityPins(svg: string) {
  const pattern = /<circle cx="([\d.]+)" cy="([\d.]+)" r="1\.8"[^>]*\/>\s*<circle cx="([\d.]+)" cy="([\d.]+)" r="8"[^>]*\/>\s*(?:<g><title>|<text [^>]*>)([LSAUD][123])<\//g;
  return Array.from(svg.matchAll(pattern), ([, ax, ay, x, y, code]) => ({
    code, x: Number(x), y: Number(y), ax: Number(ax), ay: Number(ay),
  })).filter(p => [p.x, p.ax].every(v => v >= 0 && v <= 380) &&
    [p.y, p.ay].every(v => v >= 0 && v <= 582));
}
