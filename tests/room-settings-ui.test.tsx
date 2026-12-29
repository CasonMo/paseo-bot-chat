import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupChatsDialog, type GroupChatDraft } from "../client/GroupChatsDialog";
import type { GroupChat } from "../shared/bot";
import { makeBot, NOW } from "./helpers";

const state = vi.hoisted(() => ({ rpcCalls: 0 }));

vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: () => async () => {
    state.rpcCalls += 1;
    return {};
  },
  defineTranslations: ({ resources }: { resources: unknown }) => ({ resources, message: () => "" }),
  useTranslation: () => ({ locale: "en-US", t: () => "" }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  const Box = ({ children }: { children?: React.ReactNode }) => React.createElement("Box", null, children);
  return {
    Modal: Object.assign(({ children, open }: { children?: React.ReactNode; open?: boolean }) => (open ? React.createElement(React.Fragment, null, children) : null), { Content: Box }),
    SettingsCard: Box,
    SettingsSwitch: (props: Record<string, unknown>) => React.createElement("SettingsSwitch", props),
  };
});
vi.mock("react-native", () => ({ Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default }, Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("../client/panel/controls", () => ({
  Button: (props: Record<string, unknown>) => React.createElement("Button", props),
  InputField: (props: Record<string, unknown>) => React.createElement("InputField", props),
  SheetActions: ({ children }: { children?: React.ReactNode }) => React.createElement("SheetActions", null, children),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bots = [
  makeBot({ id: "bot-1", name: "Alice", isAdmin: true }),
  makeBot({ id: "bot-2", name: "Bob", title: "Tester" }),
];

const room: GroupChat = {
  id: "room-1",
  name: "Ops",
  groupId: null,
  members: [{ botId: "bot-1" }, { botId: "bot-2" }],
  threads: [],
  createdAt: NOW,
  updatedAt: NOW,
};

let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  state.rpcCalls = 0;
});

async function mount(onCreate: (draft: GroupChatDraft) => Promise<void>, editing: GroupChat | null = room) {
  await act(async () => {
    root = create(<GroupChatsDialog colors={{} as never} bots={bots} defaultGroup={null} room={editing} onClose={() => {}} onCreate={onCreate} />);
  });
}

const toggle = (name: string) => root!.root.findAllByType("SettingsSwitch" as never).find((node) => node.props.label === name)!;
const saveButton = () => root!.root.findAllByType("Button" as never).at(-1)!;

describe("room settings dialog", () => {
  it("edits only name and members and drops legacy per-room routing fields", async () => {
    const onCreate = vi.fn(async (_draft: GroupChatDraft) => {});
    const legacy = { ...room, routing: { mode: "bot", botId: "bot-2" } } as unknown as GroupChat;
    await mount(onCreate, legacy);

    expect(state.rpcCalls).toBe(0);
    const text = root!.root.findAllByType("Text" as never).map((node) => node.props.children).flat().join(" ");
    expect(text).not.toContain("Message routing");
    expect(text).not.toContain("Specific bot");
    expect(text).not.toContain("Jev");
    expect(root!.root.findAll((node) => node.props.accessibilityRole === "radio")).toEqual([]);

    await act(async () => { toggle("Bob").props.onValueChange(false); });
    await act(async () => { await saveButton().props.onPress(); });
    expect(onCreate).toHaveBeenCalledTimes(1);
    const draft = onCreate.mock.calls[0]![0];
    expect(draft).toEqual({ name: "Ops", groupId: null, memberIds: ["bot-1"] });
    expect(Object.keys(draft).sort()).toEqual(["groupId", "memberIds", "name"]);
    expect(draft).not.toHaveProperty("routing");
  });

  it("saves name and member edits without silently restoring a removed member", async () => {
    const onCreate = vi.fn(async () => {});
    await mount(onCreate);
    const name = root!.root.findByType("InputField" as never);
    await act(async () => { name.props.onChangeText("Renamed"); });
    await act(async () => { toggle("Bob").props.onValueChange(false); });
    await act(async () => { await saveButton().props.onPress(); });
    expect(onCreate).toHaveBeenCalledWith({ name: "Renamed", groupId: null, memberIds: ["bot-1"] });
  });

  it("creates a new room with the chosen active members and always includes the admin", async () => {
    const onCreate = vi.fn(async () => {});
    await mount(onCreate, null);
    await act(async () => { root!.root.findByType("InputField" as never).props.onChangeText("New room"); });
    await act(async () => { toggle("Bob").props.onValueChange(false); });
    await act(async () => { await saveButton().props.onPress(); });
    expect(onCreate).toHaveBeenCalledWith({ name: "New room", groupId: null, memberIds: ["bot-1"] });
  });
});
