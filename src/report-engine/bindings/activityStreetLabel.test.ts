import { expect, it } from "vitest";
import { activityStreetLabel } from "./presentationModel";

it("shortens long intersection labels without dropping streets or altering normal addresses", () => {
  expect(activityStreetLabel("SW CORNER OF ROUTE 137 & BUCKLE AND BUTTERFIELD Rd, IL"))
    .toBe("SW Rt 137 & Buckle & Butterfield Rd");
  expect(activityStreetLabel("1250 N Main St, Chicago, IL")).toBe("1250 N Main St");
});
