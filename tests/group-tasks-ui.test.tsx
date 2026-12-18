import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TasksPanel } from "../client/GroupTasks";
import { GroupTaskSchema } from "../shared/group-tasks";
import { makeBot } from "./helpers";

const state = vi.hoisted(() => ({ calls: [] as { name: string; input: unknown }[], result: null as unknown, error: vi.fn(), fail: false, storage: new Map<string, string>() }));
vi.mock("@getpaseo/plugin/client", () => ({
  useRpc: (contract: { name: string }) => async (input: unknown) => { state.calls.push({ name: contract.name, input }); if (state.fail) throw new Error("offline"); return { task: state.result }; },
  defineTranslations: (definition: object) => ({ ...definition, message: (key: string) => key }),
  useTranslation: () => ({ locale: "en" }),
}));
vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  const Modal = ({ children }: { children: React.ReactNode }) => React.createElement("Modal", null, children);
  return { Icon: "Icon", Modal: Object.assign(Modal, { Content: "ModalContent" }), useToast: () => ({ error: state.error }) };
});
vi.mock("react-native", () => ({ View: "View", Text: "Text", Pressable: "Pressable", Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web ?? options.default } }));
vi.mock("../client/panel/controls", () => ({ Button: "Button", InputField: "InputField", TextAreaField: "TextAreaField" }));
vi.mock("../client/Avatar", () => ({ Avatar: "Avatar" }));
vi.mock("../client/native", () => ({ confirmDialog: async () => true, errorText: (error: unknown) => String(error), nativeTokens: () => ({ statusDotRunning: "blue", statusDotWarning: "orange", statusDotSuccess: "green", statusDotDanger: "red" }) }));
vi.mock("../client/typography", () => ({ ui: (size: number) => size }));
vi.mock("../client/chat/composer/storage", () => ({ useDeviceStorage: () => ({ readItem: async (key: string) => state.storage.get(key) ?? null, readItemSync: (key: string) => state.storage.get(key) ?? null, writeItem: async (key: string, value: string) => { state.storage.set(key, value); }, writeItemSync: (key: string, value: string) => { state.storage.set(key, value); } }) }));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReactTestRenderer | undefined;
let query: QueryClient | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; query?.clear(); state.calls = []; state.result = null; state.fail = false; state.storage.clear(); state.error.mockReset(); });

const worker = makeBot({ id: "bot-worker", name: "Worker" });
const at = "2026-09-27T00:00:00.000Z";
const source = { id: "source-thread", title: "Source", members: [{ botId: worker.id, agentId: "source-agent" }], createdAt: at, updatedAt: at };
const room = { id: "room-1", name: "Room", groupId: null, members: [{ botId: worker.id }], threads: [source], createdAt: at, updatedAt: at };
const colors = { surface0: "#fff", surface1: "#fff", surface2: "#eee", border: "#ccc", foreground: "#111", foregroundMuted: "#777", accent: "#00f", statusDanger: "#f00" } as never;

describe("room task panel", () => {
  it("creates and starts a task with the source topic and opens its result topic", async () => {
    const task = GroupTaskSchema.parse({ id: "task-1", roomId: room.id, title: "Prepare", assigneeBotId: worker.id, createdBy: "user", threadId: "task-thread", status: "doing", runs: [{ id: "run-1", requestKey: "request-1", agentId: "task-agent", threadId: "task-thread", assigneeBotId: worker.id, sourceThreadId: source.id, sourceAgentId: "source-agent", state: "queued", createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at });
    state.result = task;
    const onOpenThread = vi.fn();
    query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root = create(<QueryClientProvider client={query!}><TasksPanel colors={colors} room={room} sourceThread={source} bots={[worker]} tasks={[]} loading={false} onClose={() => {}} onOpenThread={onOpenThread} ensureTaskThread={async () => null} onPreserveTaskThreads={async () => true} onChanged={() => {}} /></QueryClientProvider>); });
    await act(async () => root!.root.findByProps({ label: "New task" }).props.onPress());
    await act(async () => root!.root.findByProps({ label: "Task title" }).props.onChangeText("Prepare"));
    await act(async () => root!.root.findByProps({ label: "Create and start" }).props.onPress());
    expect(state.calls[0]).toEqual({ name: "bots.group-tasks.create", input: expect.objectContaining({ title: "Prepare", start: expect.objectContaining({ sourceThreadId: source.id, sourceAgentId: "source-agent", requestKey: expect.any(String) }) }) });
    expect(onOpenThread).toHaveBeenCalledWith("task-thread");
  });

  it("preserves the task topic before deleting the ledger entry", async () => {
    const task = GroupTaskSchema.parse({ id: "task-1", roomId: room.id, title: "Prepare", assigneeBotId: worker.id, createdBy: "user", threadId: "task-thread", runs: [{ id: "run-1", requestKey: "request-1", agentId: "task-agent", threadId: "task-thread", assigneeBotId: worker.id, sourceThreadId: source.id, sourceAgentId: "source-agent", state: "finished", result: "Done", createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at });
    const preserve = vi.fn(async () => true);
    query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root = create(<QueryClientProvider client={query!}><TasksPanel colors={colors} room={room} sourceThread={source} bots={[worker]} tasks={[task]} loading={false} onClose={() => {}} onOpenThread={() => {}} ensureTaskThread={async () => null} onPreserveTaskThreads={preserve} onChanged={() => {}} /></QueryClientProvider>); });
    await act(async () => root!.root.findByProps({ accessibilityLabel: "Delete task" }).props.onPress());
    expect(preserve).toHaveBeenCalledWith(task);
    expect(state.calls).toContainEqual({ name: "bots.group-tasks.delete", input: { id: task.id } });
  });

  it("opens the source topic of a dispatched task", async () => {
    const task = GroupTaskSchema.parse({ id: "task-1", roomId: room.id, title: "Prepare", assigneeBotId: worker.id, createdBy: "user", threadId: "task-thread", runs: [{ id: "run-1", requestKey: "request-1", agentId: "task-agent", threadId: "task-thread", assigneeBotId: worker.id, sourceThreadId: source.id, sourceAgentId: "source-agent", state: "finished", result: "Done", createdAt: at, updatedAt: at }], createdAt: at, updatedAt: at });
    const onOpenThread = vi.fn();
    query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root = create(<QueryClientProvider client={query!}><TasksPanel colors={colors} room={room} sourceThread={source} bots={[worker]} tasks={[task]} loading={false} onClose={() => {}} onOpenThread={onOpenThread} ensureTaskThread={async () => null} onPreserveTaskThreads={async () => true} onChanged={() => {}} /></QueryClientProvider>); });
    await act(async () => root!.root.findByProps({ accessibilityLabel: "Open source topic" }).props.onPress());
    expect(onOpenThread).toHaveBeenCalledWith(source.id);
  });

  it("opens the ledger's thread id without calling ensure when the room lacks it", async () => {
    const task = GroupTaskSchema.parse({ id: "task-1", roomId: room.id, title: "Prepare", assigneeBotId: worker.id, createdBy: "user", threadId: "missing-thread", createdAt: at, updatedAt: at });
    const ensure = vi.fn(async () => "created-thread");
    const onOpenThread = vi.fn();
    query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => { root = create(<QueryClientProvider client={query!}><TasksPanel colors={colors} room={room} sourceThread={source} bots={[worker]} tasks={[task]} loading={false} onClose={() => {}} onOpenThread={onOpenThread} ensureTaskThread={ensure} onPreserveTaskThreads={async () => true} onChanged={() => {}} /></QueryClientProvider>); });
    await act(async () => root!.root.findAllByProps({ accessibilityLabel: "Prepare" })[0]!.props.onPress());
    expect(ensure).not.toHaveBeenCalled();
    expect(onOpenThread).toHaveBeenCalledWith("missing-thread");
  });

  it("reuses a failed creation request after the task panel is reopened", async () => {
    const task = GroupTaskSchema.parse({ id: "task-1", roomId: room.id, title: "Prepare", assigneeBotId: worker.id, createdBy: "user", threadId: "task-thread", createdAt: at, updatedAt: at });
    state.result = task;
    query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = () => <QueryClientProvider client={query!}><TasksPanel colors={colors} room={room} sourceThread={source} bots={[worker]} tasks={[]} loading={false} onClose={() => {}} onOpenThread={() => {}} ensureTaskThread={async () => null} onPreserveTaskThreads={async () => true} onChanged={() => {}} /></QueryClientProvider>;
    const submit = async () => {
      await act(async () => root!.root.findByProps({ label: "New task" }).props.onPress());
      await act(async () => root!.root.findByProps({ label: "Task title" }).props.onChangeText("Prepare"));
      await act(async () => { root!.root.findByProps({ label: "Create and start" }).props.onPress(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    state.fail = true;
    await act(async () => { root = create(panel()); });
    await submit();
    await act(async () => root!.unmount());
    state.fail = false;
    await act(async () => { root = create(panel()); });
    await submit();
    const [first, second] = state.calls.map((call) => (call.input as { start: { requestKey: string } }).start.requestKey);
    expect(first).toBeTruthy();
    expect(second).toBe(first);
  });
});
