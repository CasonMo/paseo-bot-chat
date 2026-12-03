import { describe, expect, it } from "vitest";
import { capMessageForRender, stripMarkdownRules, utf8ByteLength } from "../shared/text";
import { formatDuration } from "../shared/time";

describe("chat text", () => {
  it("caps long messages", () => {
    const long = "a".repeat(40_000);
    expect(capMessageForRender(long)).toEqual({ text: "a".repeat(32_000), capped: true });
    expect(capMessageForRender("short")).toEqual({ text: "short", capped: false });
    expect(utf8ByteLength("aé€😀")).toBe(1 + 2 + 3 + 4);
  });

  it("removes standalone horizontal rules but keeps them in code fences", () => {
    expect(stripMarkdownRules("a\n\n---\n\nb")).toBe("a\n\n\n\nb");
    expect(stripMarkdownRules("```\n---\n```")).toBe("```\n---\n```");
    expect(stripMarkdownRules("a\n***\nb")).toBe("a\n\nb");
    expect(stripMarkdownRules("a\n___\nb")).toBe("a\n\nb");
    expect(stripMarkdownRules("- ```yaml\n  ---\n  ```")).toBe("- ```yaml\n  ---\n  ```");
    expect(stripMarkdownRules("Title\n---\nbody")).toBe("Title\n---\nbody");
    expect(stripMarkdownRules("```\n```lang\n---\n```")).toBe("```\n```lang\n---\n```");
  });
});

describe("formatDuration", () => {
  it("floors like Paseo", () => {
    expect(formatDuration(400)).toBe("0s");
    expect(formatDuration(24_900)).toBe("24s");
    expect(formatDuration(95_000)).toBe("1m 35s");
    expect(formatDuration(120_000)).toBe("2m");
    expect(formatDuration(3_900_000)).toBe("1h 5m");
    expect(formatDuration(7_200_000)).toBe("2h");
    expect(formatDuration(-1)).toBe("0s");
  });
});
