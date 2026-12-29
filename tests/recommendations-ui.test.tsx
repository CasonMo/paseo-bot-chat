import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SuggestedReplies } from "../client/chat/SuggestedReplies";
import { createRecommendationSlotStore, latestAssistantReplyTurn } from "../client/chat/recommendations";
import type { RecommendationWatchEvent, RecommendationWatchScope } from "../shared/recommendations";

const watch = vi.hoisted(() => ({
  callback: null as ((event: RecommendationWatchEvent) => void) | null,
}));

vi.mock("@getpaseo/plugin/client", () => ({
  useSubscription: (contract: { name?: string }, _input: unknown, onEvent: (event: RecommendationWatchEvent) => void) => {
    if (contract?.name === "bots.recommendations.watch") watch.callback = onEvent;
    return { status: "live" };
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("react-native", () => ({
  View: "View",
  Text: "Text",
  Pressable: "Pressable",
}));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const colors = {
  surface0: "#fff", surface1: "#eee", surface2: "#ddd", border: "#ccc", foreground: "#111", foregroundMuted: "#555", accent: "#00f",
} as never;
const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  watch.callback = null;
  vi.restoreAllMocks();
});

const suggestionEvent = (id: string, turnId = "turn-1", expiresAt = Date.now() + 60_000): RecommendationWatchEvent => ({
  enabled: true,
  suggestion: {
    id,
    agentId: "agent-1",
    turnId,
    replies: ["Sounds good", "Please continue", "Show me the details"],
    expiresAt,
  },
});

async function mount(onSelect: (text: string) => boolean | Promise<boolean>, options: {
  compact?: boolean;
  visible?: boolean;
  turnId?: string;
  disabled?: boolean;
} = {}) {
  await act(async () => {
    root = create(
      <SuggestedReplies
        colors={colors}
        compact={options.compact ?? false}
        hostKey="local"
        scope={scope}
        currentTurn={{ agentId: "agent-1", turnId: options.turnId ?? "turn-1" }}
        visible={options.visible ?? true}
        disabled={options.disabled ?? false}
        onSelect={onSelect}
      />,
    );
  });
}

async function emit(event: RecommendationWatchEvent) {
  await act(async () => { watch.callback?.(event); });
}

const buttons = () => root!.root.findAll((node) => typeof node.props?.testID === "string" && node.props.testID.startsWith("recommended-reply:"));

describe("SuggestedReplies", () => {
  it("renders three full replies and ignores double clicks, old suggestions, stale turns, hidden drafts and unmounted callbacks", async () => {
    const onSelect = vi.fn(() => true);
    await mount(onSelect);
    await emit(suggestionEvent("suggestion-1"));
    expect(buttons()).toHaveLength(3);
    expect(buttons().map((node) => node.props.accessibilityLabel)).toEqual(["Sounds good", "Please continue", "Show me the details"]);
    expect(root!.root.findAllByType("Text" as never).every((node) => node.props.numberOfLines === undefined)).toBe(true);

    const oldPress = buttons()[0]!.props.onPress as () => void;
    await act(async () => { oldPress(); oldPress(); });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("Sounds good");

    await emit(suggestionEvent("suggestion-2"));
    await act(async () => { oldPress(); });
    expect(onSelect).toHaveBeenCalledTimes(1);
    const currentPress = buttons()[0]!.props.onPress as () => void;
    await act(async () => { currentPress(); });
    expect(onSelect).toHaveBeenCalledTimes(2);

    await emit(suggestionEvent("suggestion-3"));
    const turnOnePress = buttons()[0]!.props.onPress as () => void;
    await act(async () => {
      root!.update(
        <SuggestedReplies
          colors={colors}
          compact={false}
          hostKey="local"
          scope={scope}
          currentTurn={{ agentId: "agent-1", turnId: "turn-2" }}
          visible
          onSelect={onSelect}
        />,
      );
    });
    expect(buttons()).toHaveLength(0);
    await act(async () => { turnOnePress(); });
    expect(onSelect).toHaveBeenCalledTimes(2);

    await emit(suggestionEvent("suggestion-4", "turn-2"));
    expect(buttons()).toHaveLength(3);
    const visiblePress = buttons()[1]!.props.onPress as () => void;
    await act(async () => {
      root!.update(
        <SuggestedReplies
          colors={colors}
          compact={false}
          hostKey="local"
          scope={scope}
          currentTurn={{ agentId: "agent-1", turnId: "turn-2" }}
          visible={false}
          onSelect={onSelect}
        />,
      );
    });
    expect(buttons()).toHaveLength(0);
    await act(async () => { visiblePress(); });
    expect(onSelect).toHaveBeenCalledTimes(2);

    await act(async () => {
      root!.update(
        <SuggestedReplies
          colors={colors}
          compact={false}
          hostKey="local"
          scope={scope}
          currentTurn={{ agentId: "agent-1", turnId: "turn-2" }}
          visible
          onSelect={onSelect}
        />,
      );
    });
    await emit(suggestionEvent("suggestion-5", "turn-2"));
    expect(buttons()).toHaveLength(3);
    const unmountPress = buttons()[0]!.props.onPress as () => void;
    await act(async () => { root!.unmount(); });
    root = undefined;
    await act(async () => { unmountPress(); });
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("renders compact full-width buttons, rejects expired clicks, and hides disabled/expired suggestions", async () => {
    const onSelect = vi.fn(() => true);
    await mount(onSelect, { compact: true });
    const expiresAt = Date.now() + 1000;
    await emit(suggestionEvent("suggestion-6", "turn-1", expiresAt));
    const button = buttons()[0]!;
    const style = (button.props.style as (state: { pressed: boolean }) => Record<string, unknown>)({ pressed: false });
    expect(style.minHeight).toBe(36);
    expect(style.maxWidth).toBe("100%");
    expect(style.flexShrink).toBe(1);
    const text = button.findAllByType("Text" as never)[0]!;
    expect(text.props.style.fontSize).toBe(12.5);
    const wrappingRow = root!.root.findAll((node) => node.props?.style?.flexWrap === "wrap");
    expect(wrappingRow).toHaveLength(1);
    expect(wrappingRow[0]!.props.style.flexDirection).toBe("row");
    const press = button.props.onPress as () => void;
    vi.spyOn(Date, "now").mockReturnValue(expiresAt + 1);
    await act(async () => { press(); });
    expect(onSelect).not.toHaveBeenCalled();

    await emit({ enabled: false, suggestion: null });
    expect(buttons()).toHaveLength(0);
  });

  it("keeps suggestions visible while a send is pending, hides only on success and releases failures", async () => {
    let settle: ((ok: boolean) => void) | null = null;
    const onSelect = vi.fn((text: string) => {
      if (text === "Sounds good" && !settle) {
        return new Promise<boolean>((resolve) => { settle = resolve; });
      }
      return Promise.resolve(true);
    });
    await mount(onSelect);
    await emit(suggestionEvent("suggestion-pending-1"));
    expect(buttons()).toHaveLength(3);
    const firstPress = buttons()[0]!.props.onPress as () => void;
    const secondPress = buttons()[1]!.props.onPress as () => void;
    await act(async () => { firstPress(); secondPress(); });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("Sounds good");
    expect(buttons()).toHaveLength(3);
    expect(buttons().every((node) => node.props.disabled === true && node.props.accessibilityState?.disabled === true)).toBe(true);
    await act(async () => {
      settle?.(false);
      await Promise.resolve();
    });
    expect(buttons()).toHaveLength(3);
    expect(buttons().every((node) => node.props.disabled === false && node.props.accessibilityState?.disabled === false)).toBe(true);

    const retryPress = buttons()[2]!.props.onPress as () => void;
    await act(async () => { retryPress(); await Promise.resolve(); });
    expect(onSelect).toHaveBeenLastCalledWith("Show me the details");
    expect(buttons()).toHaveLength(0);
  });

  it("ignores stale async results and external disabled presses for the current suggestion", async () => {
    let firstSettle: ((ok: boolean) => void) | null = null;
    let secondSettle: ((ok: boolean) => void) | null = null;
    const onSelect = vi.fn((text: string) => {
      if (text === "Sounds good" && !firstSettle) {
        return new Promise<boolean>((resolve) => { firstSettle = resolve; });
      }
      return new Promise<boolean>((resolve) => { secondSettle = resolve; });
    });
    await mount(onSelect);
    await emit(suggestionEvent("suggestion-stale-1"));
    const oldPress = buttons()[0]!.props.onPress as () => void;
    await act(async () => { oldPress(); });
    expect(buttons()).toHaveLength(3);
    await emit(suggestionEvent("suggestion-stale-2"));
    expect(buttons()).toHaveLength(3);
    expect(buttons().every((node) => node.props.disabled === false)).toBe(true);
    const newPress = buttons()[0]!.props.onPress as () => void;
    await act(async () => { oldPress(); });
    expect(onSelect).toHaveBeenCalledTimes(1);
    await act(async () => {
      firstSettle?.(true);
      await Promise.resolve();
    });
    expect(buttons()).toHaveLength(3);
    await act(async () => { newPress(); });
    expect(onSelect).toHaveBeenCalledTimes(2);
    await act(async () => {
      secondSettle?.(false);
      await Promise.resolve();
    });
    expect(buttons()).toHaveLength(3);
    expect(buttons().every((node) => node.props.disabled === false)).toBe(true);

    await act(async () => {
      root!.update(
        <SuggestedReplies
          colors={colors}
          compact={false}
          hostKey="local"
          scope={scope}
          currentTurn={{ agentId: "agent-1", turnId: "turn-1" }}
          visible
          disabled
          onSelect={onSelect}
        />,
      );
    });
    expect(buttons().every((node) => node.props.disabled === true)).toBe(true);
    const disabledPress = buttons()[1]!.props.onPress as () => void;
    await act(async () => { disabledPress(); });
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("reads private turns only from newest user/assistant entries without parsing timestamps", () => {
    const entries = [
      { item: { type: "assistant_message", text: "old" }, turnId: "turn-1" },
      { item: { type: "user_message", text: "new question" }, turnId: "turn-2" },
    ] as never;
    const parse = vi.spyOn(Date, "parse");
    expect(latestAssistantReplyTurn(entries, "agent-1")).toBeNull();
    expect(parse).not.toHaveBeenCalled();
    expect(latestAssistantReplyTurn([
      { item: { type: "assistant_message", text: "reply" }, turnId: "turn-1" },
      { item: { type: "tool_call", text: "tool" } },
    ] as never, "agent-1")).toEqual({ agentId: "agent-1", turnId: "turn-1" });
    expect(latestAssistantReplyTurn([{ item: { type: "assistant_message", text: "reply" } }] as never, "agent-1")).toBeNull();
  });

  it("clears only the current selection registration and notifies visibility changes once", () => {
    const store = createRecommendationSlotStore();
    const changes: boolean[] = [];
    const unsubscribe = store.subscribe(() => changes.push(store.getVisible()));
    const first = vi.fn(() => true);
    const second = vi.fn(() => true);
    const disposeFirst = store.registerSelect(first);
    store.setVisible(true);
    store.setVisible(true);
    expect(changes).toEqual([true]);
    expect(store.select("One")).toBe(true);
    const disposeSecond = store.registerSelect(second);
    disposeFirst();
    expect(store.select("One")).toBe(true);
    disposeSecond();
    expect(store.select("One")).toBe(false);
    unsubscribe();
    store.setVisible(false);
    expect(changes).toEqual([true]);
  });
});
