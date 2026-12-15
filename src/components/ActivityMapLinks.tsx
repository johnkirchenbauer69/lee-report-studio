import { useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { activityPins, activityTargets } from "../report-engine/geographic/activityLinks";
import type { ImageCrop } from "../types/report";

type Target = ReturnType<typeof activityTargets>[number];
export function ActivityLink({ target, style, children }: {
  target: Target; style: CSSProperties; children?: ReactNode;
}) {
  const title = `Open ${target.code} · ${target.address} in Google Maps`;
  return <a href={target.href} target="_blank" rel="noopener noreferrer" title={title}
    aria-label={title} draggable={false} style={{ ...style, cursor: "pointer" }}
    onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}>
    {children}
  </a>;
}

async function loadPins(src: string, signal: AbortSignal) {
  // Roads can occupy tens of megabytes. All 15 markers are at the end.
  const response = await fetch(src, { signal, headers: { Range: "bytes=-262144" } });
  if (!response.ok) throw new Error("Activity map unavailable");
  return activityPins(await (await response.blob()).slice(-262144).text());
}

export function ActivityMapLinks({ src, scope, width, height, crop, fit }: {
  src: string; scope: unknown; width: number; height: number; crop: ImageCrop; fit: string;
}) {
  const [result, setResult] = useState<{ src: string; pins: ReturnType<typeof activityPins> }>();
  useEffect(() => {
    const controller = new AbortController();
    loadPins(src, controller.signal).then(pins => {
      if (!controller.signal.aborted) setResult({ src, pins });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ src, pins: [] });
    });
    return () => controller.abort();
  }, [src]);
  const targets = activityTargets(scope);
  if (!targets.length) return null;
  if (result?.src !== src) return <span data-map-links="pending" />;
  const sx = width * crop.zoom / 380, sy = height * crop.zoom / 582;
  const scale = fit === "contain" ? Math.min(sx, sy) : fit === "none" ? 1 : Math.max(sx, sy);
  const dx = fit === "fill" ? sx : scale, dy = fit === "fill" ? sy : scale;
  const left = (width - 380 * dx) * crop.x / 100, top = (height - 582 * dy) * crop.y / 100;
  const links = targets.map(target => ({ target, pin: result.pins.find(p => p.code === target.code) }));
  return <span data-map-links={links.some(link => !link.pin) ? "incomplete" : "ready"}>
    {links.flatMap(({ target, pin }) => pin ? [
      [pin.ax, pin.ay, 3], [pin.x, pin.y, 8.5],
    ].map(([x, y, r], i) => <ActivityLink key={target.code + i} target={target}
      style={{ position: "absolute", left: left + (x! - r!) * dx, top: top + (y! - r!) * dy,
        width: 2 * r! * dx, height: 2 * r! * dy, zIndex: i + 1, borderRadius: "50%" }} />) : [])}
  </span>;
}
