import { describe, expect, it } from "vitest";
import { ANIMAL_SPRITE_SIZE, ANIMAL_SPECIES, animalAvatar } from "../shared/animal-avatar";

describe("animal avatars", () => {
  it("is deterministic for a seed and palette", () => {
    expect(animalAvatar("seed-1", 3)).toEqual(animalAvatar("seed-1", 3));
  });

  it("draws a bounded 24-row sprite with visible pixels", () => {
    const avatar = animalAvatar("bounded", 0);
    expect(avatar.rows).toHaveLength(ANIMAL_SPRITE_SIZE);
    expect(avatar.rows.some((row) => row.some((run) => run.color))).toBe(true);
    for (const row of avatar.rows) {
      for (const run of row) {
        expect(run.x).toBeGreaterThanOrEqual(0);
        expect(run.x + run.width).toBeLessThanOrEqual(ANIMAL_SPRITE_SIZE);
        expect(run.width).toBeGreaterThan(0);
      }
    }
  });

  it("covers every species across seeds", () => {
    const seen = new Set(Array.from({ length: 300 }, (_, index) => animalAvatar(`seed-${index}`, 0).species));
    expect(seen.size).toBe(ANIMAL_SPECIES.length);
  });

  it("keeps the species when only the palette changes", () => {
    expect(animalAvatar("palette-seed", 1).species).toBe(animalAvatar("palette-seed", 9).species);
    expect(animalAvatar("palette-seed", 1).background).not.toBe(animalAvatar("palette-seed", 9).background);
  });
});
