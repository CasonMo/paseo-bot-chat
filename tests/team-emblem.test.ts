import { describe, expect, it } from "vitest";
import { EMBLEM_SHAPES, EMBLEM_SIZE, EMBLEM_SYMBOLS, teamEmblem } from "../shared/team-emblem";

describe("team emblems", () => {
  it("is deterministic and fills a bounded grid", () => {
    expect(teamEmblem("team-seed", 4)).toEqual(teamEmblem("team-seed", 4));
    const emblem = teamEmblem("team-seed", 4);
    expect(emblem.rows).toHaveLength(EMBLEM_SIZE);
    expect(emblem.rows.some((row) => row.some((run) => run.color))).toBe(true);
    for (const run of emblem.rows.flat()) {
      expect(run.x).toBeGreaterThanOrEqual(0);
      expect(run.x + run.width).toBeLessThanOrEqual(EMBLEM_SIZE);
    }
  });

  it("covers every shape and symbol", () => {
    const emblems = Array.from({ length: 300 }, (_, index) => teamEmblem(`emblem-${index}`, 1));
    expect(new Set(emblems.map((emblem) => emblem.shape)).size).toBe(EMBLEM_SHAPES.length);
    expect(new Set(emblems.map((emblem) => emblem.symbol)).size).toBe(EMBLEM_SYMBOLS.length);
  });

  it("keeps the crest when only the palette changes", () => {
    expect(teamEmblem("same", 2).shape).toBe(teamEmblem("same", 8).shape);
    expect(teamEmblem("same", 2).symbol).toBe(teamEmblem("same", 8).symbol);
    expect(teamEmblem("same", 2).background).not.toBe(teamEmblem("same", 8).background);
  });
});
