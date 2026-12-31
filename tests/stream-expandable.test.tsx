import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => {
  const make = (name: string) => (props: { children?: React.ReactNode }) => React.createElement(name, props, props?.children);
  return { Pressable: make("Pressable"), Text: make("Text"), View: make("View"), Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default } };
});
vi.mock("@getpaseo/plugin/client/ui", () => ({ copyText: async () => {}, Icon: "Icon" }));
vi.mock("../client/i18n", () => ({ t: (value: string) => value }));
vi.mock("../client/native", () => ({ nativeTokens: () => ({}), useHover: () => ({ hovered: false, hoverProps: {} }) }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));
vi.mock("../client/speech", () => ({ speak: () => {}, stopSpeaking: () => {}, useSpeaking: () => false }));
vi.mock("../client/web", () => ({ ensureStyle: () => {} }));
vi.mock("../client/reduced-motion", () => ({ useReducedMotion: () => false }));
vi.mock("../client/ui/Tooltip", () => ({ tooltip: () => ({}) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; });

const { ExpandableText } = await import("../client/chat/stream/ui");
const colors = { surface0: "#fff", surface1: "#fff", surface2: "#eee", border: "#ccc", foreground: "#111", foregroundMuted: "#666", accent: "#060", accentForeground: "#fff", statusSuccess: "#080", statusWarning: "#a60", statusDanger: "#c00" };

describe("ExpandableText", () => {
  it("shows short text without a toggle", async () => {
    await act(async () => { root = create(<ExpandableText colors={colors} text="Short result" />); });
    expect(root!.root.findAll((node) => node.props.accessibilityRole === "button")).toHaveLength(0);
    expect(root!.root.findByType("Text" as never).props.numberOfLines).toBe(6);
  });

  it("folds long text behind Show more and expands it", async () => {
    const text = "x".repeat(241);
    await act(async () => { root = create(<ExpandableText colors={colors} text={text} />); });
    const toggle = () => root!.root.find((node) => node.props.accessibilityRole === "button");
    expect(toggle().props.accessibilityState).toEqual({ expanded: false });
    expect(root!.root.findAllByType("Text" as never).at(-1)!.props.children).toBe("Show more");
    await act(async () => { toggle().props.onPress(); });
    expect(toggle().props.accessibilityState).toEqual({ expanded: true });
    expect(root!.root.findAllByType("Text" as never).at(-1)!.props.children).toBe("Show less");
    expect(root!.root.findAllByType("Text" as never)[0]!.props.numberOfLines).toBeUndefined();
  });
});
