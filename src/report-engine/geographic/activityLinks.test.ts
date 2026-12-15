import { expect, it } from "vitest";
import { activityMapUrl, activityPins, activityTargets } from "./activityLinks";
import { ACTIVITY_SECTIONS } from "./activity";

it("keeps the frozen rank and full coordinate precision for all five activity categories", () => {
  const records = Object.fromEntries(ACTIVITY_SECTIONS.map(({ key }, index) => [key, [
    { address: "Missing" },
    { address: "Same street", location: { latitude: 41.3432961, longitude: -88.2083955 + index } },
    { address: "Same street", location: { latitude: 42, longitude: -87 } },
    { address: "Fourth", location: { latitude: 40, longitude: -86 } },
  ]]));
  const targets = activityTargets(records);
  expect(targets.map(t => t.code)).toEqual(["L2","L3","S2","S3","A2","A3","U2","U3","D2","D3"]);
  expect(targets[0]?.href).toBe("https://www.google.com/maps/search/?api=1&query=41.3432961%2C-88.2083955");
  expect(targets[2]?.href).toContain("-87.2083955");
});

it("omits absent, sentinel and out-of-range coordinates", () => {
  for (const [latitude, longitude] of [[null, -88], [41, null], [NaN, 1], [91, 1], [1, -181], [0, 0]] as const)
    expect(activityMapUrl({ latitude, longitude })).toBeUndefined();
});

it("matches the fixed dot and offset badge by code on outlined and live-text maps", () => {
  const circles = '<circle cx="34.1" cy="31" r="1.8" fill="#fff"/><circle cx="51.1" cy="31" r="8" fill="#fff"/>';
  const pins = activityPins(circles + '<g><title>D3</title></g>' + circles + '<text x="51.1">S2</text>');
  expect(pins).toEqual(["D3","S2"].map(code => ({ code, ax: 34.1, ay: 31, x: 51.1, y: 31 })));
});
