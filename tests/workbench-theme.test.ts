import { describe, expect, it, vi } from "vitest";
import { workbenchColors } from "../client/workbench-theme";

vi.mock("../client/native", () => ({ nativeTokens: (colors: { surface0: string }) => ({ dark: colors.surface0 === "#111111" }) }));
const base = { surface0: "#ffffff", surface1: "#eeeeee", surface2: "#dddddd", foreground: "#222222", foregroundMuted: "#666666", border: "#cccccc", accent: "#0000ff", accentForeground: "#ffffff", statusSuccess: "#00aa00", statusWarning: "#aa7700", statusDanger: "#cc0000" };

describe("workbench theme", () => {
  it("uses the approved light palette and preserves status colors", () => {
    const result = workbenchColors(base);
    expect(result).toMatchObject({ surface0: "#fbfcfc", surface1: "#ffffff", surface2: "#f2f6f6", accent: "#087e78", accentForeground: "#ffffff", statusDanger: "#cc0000" });
    expect(workbenchColors(base)).toBe(result);
  });

  it("follows the host's light or dark appearance", () => {
    expect(workbenchColors({ ...base, surface0: "#111111" })).toMatchObject({ surface0: "#151f22", surface1: "#1c292d", surface2: "#253438", accent: "#6fd4bf", accentForeground: "#10241f" });
  });
});
