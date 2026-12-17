import { describe, expect, it } from "vitest";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { teamEmblem } from "../shared/team-emblem";

describe("geometric team marks", () => {
  it("uses five distinct self-contained symbols with a circle background", () => {
    const marks = Array.from({ length: 300 }, (_, index) => teamEmblem("team-" + index, 3));
    expect(new Set(marks.map(mark => mark.symbol)).size).toBe(5);
    for (const mark of marks) {
      expect(findSvgIconProblem(mark.svg)).toBeNull();
      expect(mark.svg).toContain('<circle cx="32" cy="32" r="32"');
    }
  });

  it("keeps the symbol when changing colours and supports legacy indices", () => {
    const first = teamEmblem("same", 0);
    for (let index = 0; index < 12; index++) {
      const changed = teamEmblem("same", index);
      expect(changed.symbol).toBe(first.symbol);
      expect(changed).toEqual(teamEmblem("same", index));
    }
    expect(teamEmblem("same", 0).svg).not.toBe(teamEmblem("same", 9).svg);
    expect(teamEmblem("same", -1)).toEqual(teamEmblem("same", 11));
    expect(teamEmblem("same", 12)).toEqual(teamEmblem("same", 0));
  });
});
