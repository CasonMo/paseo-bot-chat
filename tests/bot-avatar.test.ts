import { describe, expect, it } from "vitest";
import { AVATAR_PATTERNS, BOT_AVATAR_SIZE, botAvatar } from "../shared/bot-avatar";
import { luminance, PALETTES } from "../shared/pixel";

describe("fixed bot avatars", () => {
  it("is deterministic for a seed and palette", () => {
    expect(botAvatar("seed-1", 3)).toEqual(botAvatar("seed-1", 3));
  });

  it("draws a bounded sprite with visible pixels", () => {
    const avatar = botAvatar("bounded", 0);
    expect(avatar.rows).toHaveLength(BOT_AVATAR_SIZE);
    for (const line of avatar.rows) {
      for (const run of line) {
        expect(run.x).toBeGreaterThanOrEqual(0);
        expect(run.x + run.width).toBeLessThanOrEqual(BOT_AVATAR_SIZE);
      }
    }
    expect(avatar.rows.flat().some((run) => run.color)).toBe(true);
  });

  it("uses every pattern across seeds", () => {
    const seen = new Set(Array.from({ length: 300 }, (_, index) => botAvatar(`seed-${index}`, 0).pattern));
    expect(seen.size).toBe(AVATAR_PATTERNS.length);
  });

  it("keeps the pattern when only the palette changes", () => {
    expect(botAvatar("palette-seed", 1).pattern).toBe(botAvatar("palette-seed", 9).pattern);
    expect(botAvatar("palette-seed", 1).background).not.toBe(botAvatar("palette-seed", 9).background);
  });

  it("gives pupils a contrasting socket and sclera", () => {
    for (let index = 0; index < PALETTES.length; index++) {
      const avatar = botAvatar(`eye-${index}`, index);
      expect(Math.abs(luminance(avatar.eye) - luminance(PALETTES[index]!.belly))).toBeGreaterThanOrEqual(0.3);
      expect(avatar.rows.flat().some((run) => run.color === PALETTES[index]!.belly)).toBe(true);
      expect(avatar.rows.flat().some((run) => run.color === PALETTES[index]!.outline)).toBe(true);
    }
  });
});
