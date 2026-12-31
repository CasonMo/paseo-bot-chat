import { describe, expect, it } from "vitest";
import { nativeTokens, placeholderColor } from "../client/paseo-colors";

const dark = { surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A", foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#20744A", accentForeground: "#ffffff", statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b" };
const light = { surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b" };

describe("native tokens", () => {
  it("derives Paseo's dark sidebar, surface, text and status states", () => {
    expect(nativeTokens(dark)).toMatchObject({
      dark: true,
      surfaceSidebarHover: "#1f2020",
      surfaceSidebarSelected: "#282929",
      surface3: "#444545",
      surface4: "#595a5a",
      foregroundExtraMuted: "#717574",
      statusTextRunning: "#5caaf6",
      statusTextSuccess: "#6cb17b",
      statusTextWarning: "#c09664",
      statusTextDanger: "#d8847b",
    });
    expect(nativeTokens(dark)).toBe(nativeTokens(dark));
  });

  it("derives Paseo's light states and keeps host status colours", () => {
    expect(nativeTokens(light)).toMatchObject({
      dark: false,
      surfaceSidebar: "#f4f4f5",
      surfaceSidebarHover: "#e5e5e6",
      surfaceSidebarSelected: "#d4d4d5",
      foregroundExtraMuted: "#a2a2a6",
      statusTextRunning: "#268ae0",
      statusTextSuccess: "#3e704a",
      statusTextWarning: "#7b5d39",
      statusTextDanger: "#9d433b",
    });
    expect(placeholderColor(light)).toBe("#a2a2a6");
  });

  it("follows a custom Paseo theme's accent for accent, not for sidebar states", () => {
    const custom = { ...dark, surface0: "#161820", accent: "#3b6fcf" };
    expect(nativeTokens(custom).surfaceSidebarSelected).not.toBe(nativeTokens(dark).surfaceSidebarSelected);
    expect(nativeTokens({ ...dark, accent: "#3b6fcf" }).surfaceSidebarSelected).toBe(nativeTokens(dark).surfaceSidebarSelected);
  });

  it("keeps a translucent Paseo border translucent instead of flattening it to opaque white", () => {
    const ghostty = { ...dark, surface0: "#282c34", surface1: "#2f333d", surface2: "#383c48", border: "rgba(250, 250, 250, 0.07)", foregroundMuted: "#c8ccd8", accent: "#3570e0" };
    expect(nativeTokens(ghostty).borderAccent).toBe("rgba(250, 250, 250, 0.055)");
  });
});
