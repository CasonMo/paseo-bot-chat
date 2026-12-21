import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { useRoomActions } from "../client/bots/useRoomActions";
import type { BotSettingsValues } from "../shared/bot";

const state = vi.hoisted(() => ({ fail: true, failMessage: "offline", archive: vi.fn(), error: vi.fn(), calls: [] as string[] }));
vi.mock("@getpaseo/plugin/client", () => ({
  usePaseo: () => ({ agents: { ref: () => ({ archive: state.archive }) } }),
  useRpc: (contract: { name: string }) => async () => {
    state.calls.push(contract.name);
    if (contract.name === "bots.group-tasks.update" && state.fail) throw new Error(state.failMessage);
    return {};
  },
  defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("../client/native", () => ({ confirmDialog: async () => true, errorText: (error: Error) => error.message }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  state.fail = true;
  state.failMessage = "offline";
  state.calls = [];
  state.archive.mockReset();
  state.error.mockReset();
});

it("keeps a task topic available for retry when hiding it fails", async () => {
  const at = "2026-01-01T00:00:00.000Z";
  const source = { id: "source", title: "Source", members: [], createdAt: at, updatedAt: at };
  const topic = { id: "task-topic", title: "Task", taskId: "task-1", members: [{ botId: "bot-1", agentId: "agent-1" }], createdAt: at, updatedAt: at };
  const room = { id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-1" }], threads: [source, topic], createdAt: at, updatedAt: at };
  let actions: ReturnType<typeof useRoomActions> | undefined;
  const setOpenThreadId = vi.fn();
  function Harness() {
    actions = useRoomActions({
      cleanup: vi.fn(),
      groupChats: [room], commit: async () => true, toast: { error: state.error } as never, menu: {} as never,
      openGroupChatId: room.id, openThreadId: topic.id, setSelection: vi.fn(), setTeamMap: vi.fn(),
      setOpenGroupChatId: vi.fn(), setOpenThreadId, openRoom: vi.fn(), setRenamingRoom: vi.fn(), setEditingRoom: vi.fn(), setRenamingTopic: vi.fn(),
    });
    return null;
  }
  await act(async () => { root = create(<Harness />); });
  await act(async () => { await actions!.deleteTopic(room, topic); });
  expect(state.error).toHaveBeenCalled();
  expect(state.archive).not.toHaveBeenCalled();
  expect(setOpenThreadId).not.toHaveBeenCalled();
  state.fail = false;
  await act(async () => { await actions!.deleteTopic(room, topic); });
  expect(state.archive).toHaveBeenCalledTimes(1);
  expect(setOpenThreadId).toHaveBeenCalledWith(source.id);
});

it("archives and switches away when the preserved topic's task was already deleted", async () => {
  const at = "2026-01-01T00:00:00.000Z";
  const source = { id: "source", title: "Source", members: [], createdAt: at, updatedAt: at };
  const topic = { id: "task-topic", title: "Task", taskId: "task-deleted", members: [{ botId: "bot-1", agentId: "agent-1" }], createdAt: at, updatedAt: at };
  const room = { id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-1" }], threads: [source, topic], createdAt: at, updatedAt: at };
  let actions: ReturnType<typeof useRoomActions> | undefined;
  const setOpenThreadId = vi.fn();
  function Harness() {
    actions = useRoomActions({
      cleanup: vi.fn(),
      groupChats: [room], commit: async () => true, toast: { error: state.error } as never, menu: {} as never,
      openGroupChatId: room.id, openThreadId: topic.id, setSelection: vi.fn(), setTeamMap: vi.fn(),
      setOpenGroupChatId: vi.fn(), setOpenThreadId, openRoom: vi.fn(), setRenamingRoom: vi.fn(), setEditingRoom: vi.fn(), setRenamingTopic: vi.fn(),
    });
    return null;
  }
  state.failMessage = "That task no longer exists.";
  await act(async () => { root = create(<Harness />); });
  await act(async () => { await actions!.deleteTopic(room, topic); });
  expect(state.error).not.toHaveBeenCalled();
  expect(state.archive).toHaveBeenCalledTimes(1);
  expect(setOpenThreadId).toHaveBeenCalledWith(source.id);
});

it("restores the original topic attributes when hiding the task fails mid-delete", async () => {
  const at = "2026-01-01T00:00:00.000Z";
  const source = { id: "source", title: "Source", members: [], createdAt: at, updatedAt: at };
  const topic = { id: "task-topic", title: "Custom task title", taskId: "task-1", members: [{ botId: "bot-1", agentId: "agent-1" }], createdAt: at, updatedAt: at };
  const initial = { id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-1" }], threads: [source, topic], createdAt: at, updatedAt: at };
  let settings = { groupChats: [initial] } as unknown as BotSettingsValues;
  let actions: ReturnType<typeof useRoomActions> | undefined;
  const setOpenThreadId = vi.fn();
  const commit = vi.fn(async (mutate: (values: BotSettingsValues) => BotSettingsValues) => {
    settings = mutate(settings);
    return true;
  });
  function Harness() {
    actions = useRoomActions({
      cleanup: vi.fn(),
      groupChats: settings.groupChats ?? [], commit, toast: { error: state.error } as never, menu: {} as never,
      openGroupChatId: initial.id, openThreadId: topic.id, setSelection: vi.fn(), setTeamMap: vi.fn(),
      setOpenGroupChatId: vi.fn(), setOpenThreadId, openRoom: vi.fn(), setRenamingRoom: vi.fn(), setEditingRoom: vi.fn(), setRenamingTopic: vi.fn(),
    });
    return null;
  }
  state.failMessage = "offline";
  await act(async () => { root = create(<Harness />); });
  await act(async () => { await actions!.deleteTopic(initial, topic); });
  expect(state.error).toHaveBeenCalled();
  expect(state.archive).not.toHaveBeenCalled();
  expect(setOpenThreadId).not.toHaveBeenCalled();
  const restored = settings.groupChats![0]!.threads.find((thread) => thread.id === topic.id);
  expect(restored).toEqual(topic);
  expect(settings.groupChats![0]!.threads.map((thread) => thread.id)).toEqual([source.id, topic.id]);
  state.error.mockReset();
  state.fail = false;
  await act(async () => { await actions!.deleteTopic(initial, topic); });
  expect(settings.groupChats![0]!.threads.map((thread) => thread.id)).toEqual([source.id]);
  expect(state.archive).toHaveBeenCalledTimes(1);
  expect(setOpenThreadId).toHaveBeenCalledWith(source.id);
});

it("hands off task cleanup and deduplicated agent IDs only after room deletion commits", async () => {
  const at = "2026-01-01T00:00:00.000Z";
  const members = [{ botId: "planner", agentId: "agent-1" }];
  const threads = ["one", "two"].map((id) => ({ id, title: id, members, createdAt: at, updatedAt: at }));
  const room = { id: "room-1", name: "Example", groupId: null, members, threads, createdAt: at, updatedAt: at };
  const cleanup = vi.fn(async () => {});
  let saved = false;
  let actions!: ReturnType<typeof useRoomActions>;
  function Harness() {
    actions = useRoomActions({
      cleanup, groupChats: [room], commit: async () => saved, toast: { error: state.error } as never, menu: {} as never,
      openGroupChatId: room.id, openThreadId: "one", setSelection: vi.fn(), setTeamMap: vi.fn(),
      setOpenGroupChatId: vi.fn(), setOpenThreadId: vi.fn(), openRoom: vi.fn(),
      setRenamingRoom: vi.fn(), setEditingRoom: vi.fn(), setRenamingTopic: vi.fn(),
    });
    return null;
  }
  await act(async () => { root = create(<Harness />); });
  await act(async () => actions.deleteRoom(room));
  expect(cleanup).not.toHaveBeenCalled();
  saved = true;
  await act(async () => actions.deleteRoom(room));
  expect(cleanup).toHaveBeenCalledWith([expect.objectContaining({
    roomId: room.id, kind: "delete_room", agentIds: ["agent-1"], tasks: true,
  })]);
});
