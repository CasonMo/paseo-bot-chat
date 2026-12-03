import { describe, expect, it } from "vitest";
import { groupAvatarColumns } from "../shared/group-avatar";

describe("group avatar grid", () => {
  it("fills columns left-to-right before wrapping down", () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(groupAvatarColumns)).toEqual([1, 2, 2, 2, 3, 3, 3]);
  });
});
