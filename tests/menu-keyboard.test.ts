import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", Platform: { OS: "web" } }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ Icon: "Icon", Modal: "Modal" }));
vi.mock("../client/i18n", () => ({ t: (value: string) => value }));
vi.mock("../client/native", () => ({ nativeTokens: () => ({}), useHover: () => ({ hovered: false, hoverProps: {} }) }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));

const { firstMenuEntry, runMenuEntry, stepMenuEntry } = await import("../client/ui/Menu");

const entries = [
  { kind: "separator" as const },
  { label: "One", onSelect: () => {} },
  { label: "Off", disabled: true, onSelect: () => {} },
  { label: "Two", onSelect: () => {} },
  { label: "Three", onSelect: () => {} },
];

describe("menu keyboard stepping", () => {
  it("starts on the first selectable row", () => {
    expect(firstMenuEntry(entries)).toBe(1);
    expect(firstMenuEntry([{ kind: "separator" }])).toBe(0);
  });

  it("skips separators and disabled rows and wraps around", () => {
    expect(stepMenuEntry(entries, 1, 1)).toBe(3);
    expect(stepMenuEntry(entries, 3, 1)).toBe(4);
    expect(stepMenuEntry(entries, 4, 1)).toBe(1);
    expect(stepMenuEntry(entries, 1, -1)).toBe(4);
    expect(stepMenuEntry(entries, 3, -1)).toBe(1);
  });

  it("stays put when nothing is selectable", () => {
    const disabled = [{ kind: "separator" as const }, { label: "Off", disabled: true, onSelect: () => {} }];
    expect(stepMenuEntry(disabled, 0, 1)).toBe(0);
  });
});

describe("menu selection", () => {
  it("runs the entry and closes immediately when it has no pendingLabel", () => {
    const onSelect = vi.fn();
    const onPending = vi.fn();
    const onClose = vi.fn();
    runMenuEntry({ label: "One", onSelect }, onPending, onClose);
    expect(onSelect).toHaveBeenCalledOnce();
    expect(onPending).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("keeps the menu open until a pendingLabel action settles", async () => {
    let settle!: () => void;
    const pending = new Promise<void>((resolve) => { settle = resolve; });
    const onPending = vi.fn();
    const onClose = vi.fn();
    runMenuEntry({ label: "Archive", pendingLabel: "Archiving…", onSelect: () => pending }, onPending, onClose);
    expect(onPending).toHaveBeenCalledWith(true);
    expect(onClose).not.toHaveBeenCalled();
    settle();
    await pending;
    await Promise.resolve();
    expect(onPending).toHaveBeenLastCalledWith(false);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
