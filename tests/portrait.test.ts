import { describe, expect, it } from "vitest";
import { PALETTE_COUNT } from "../shared/pixel";
import { ROBOT_FACES, robotPortrait } from "../shared/robot-portrait";

describe("robot portraits", () => {
  it("keeps the face while changing or wrapping existing palette values", () => {
    const face = robotPortrait("portrait-seed", 0).face;
    for (let palette = 0; palette < PALETTE_COUNT; palette++) {
      expect(robotPortrait("portrait-seed", palette)).toEqual({ face, palette });
    }
    expect(robotPortrait("portrait-seed", -1)).toEqual({ face, palette: 11 });
    expect(robotPortrait("portrait-seed", 12)).toEqual({ face, palette: 0 });
  });

  it("rerolls the face and automatic colour deterministically", () => {
    const portraits = Array.from({ length: 300 }, (_, index) => robotPortrait("portrait-" + index));
    expect(new Set(portraits.map(portrait => portrait.face)).size).toBe(ROBOT_FACES.length);
    expect(new Set(portraits.map(portrait => portrait.palette)).size).toBe(12);
    expect(robotPortrait("same")).toEqual(robotPortrait("same"));
  });
});
