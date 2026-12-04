import { describe, expect, it, vi } from "vitest";
import { listAllBotAgents, listBotChats, listRoomAgents, listThreadAgents } from "../client/chat-directory";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, LEGACY_BOT_LABEL, LEGACY_GROUP_LABEL } from "../shared/bot";
import { ASKED_BY_LABEL } from "../shared/handoff";
vi.mock("react-native", () => ({ Platform: { OS: "web" } }));

const agent = (id: string, updatedAt: string, archivedAt: string | null = null, labels: Record<string, string> = {}) => ({ agent: { id, updatedAt, archivedAt, labels } });
const labelOf = (options: { filter: { labels: Record<string, string> } }) => Object.keys(options.filter.labels)[0];
const empty = { entries: [], pageInfo: { hasMore: false } };

describe("bot chat directory", () => {
  it("loads all pages from the new and legacy labels, deduplicates and excludes archived chats", async () => {
    let page = 0;
    const list = vi.fn(async (options) => {
      if (labelOf(options) === LEGACY_BOT_LABEL) return { entries: [agent("legacy", "2026-11-18")], pageInfo: { hasMore: false } };
      page += 1;
      return page === 1
        ? { entries: [agent("first", "2026-11-16"), agent("archived", "2026-11-15", "2026-11-16")], pageInfo: { hasMore: true, nextCursor: "next" } }
        : { entries: [agent("first", "2026-11-17"), agent("old", "2026-01-01")], pageInfo: { hasMore: false, nextCursor: null } };
    });
    const abort = new AbortController();
    const result = await listBotChats({ agents: { list } } as never, "bot-x", abort.signal);
    expect(result.map((item) => item.id)).toEqual(expect.arrayContaining(["legacy", "first", "old"]));
    expect(result).toHaveLength(3);
    expect(result.find((item) => item.id === "first")?.updatedAt).toBe("2026-11-17");
    expect(list.mock.calls[1]?.[0]).toMatchObject({ page: { cursor: "next" }, filter: { labels: { [BOT_LABEL]: "bot-x" }, includeBackground: true }, signal: abort.signal });
    expect(list.mock.calls.some(([options]) => labelOf(options) === LEGACY_BOT_LABEL)).toBe(true);
  });

  it("does not silently truncate on a broken pagination response", async () => {
    const list = vi.fn().mockResolvedValue({ entries: [], pageInfo: { hasMore: true, nextCursor: "same" } });
    await expect(listBotChats({ agents: { list } } as never, "bot-x")).rejects.toThrow("next page");
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("keeps the newest duplicate and honors an archive observed on a later page", async () => {
    let page = 0;
    const list = vi.fn(async (options) => {
      if (labelOf(options) === LEGACY_BOT_LABEL) return empty;
      page += 1;
      return page === 1
        ? { entries: [agent("live", "2026-11-16"), agent("removed", "2026-11-15")], pageInfo: { hasMore: true, nextCursor: "next" } }
        : { entries: [agent("live", "2026-11-01"), agent("removed", "2026-11-17", "2026-11-17")], pageInfo: { hasMore: false } };
    });
    const result = await listBotChats({ agents: { list } } as never, "bot-x");
    expect(result.map((item) => item.id)).toEqual(["live"]);
    expect(result[0]?.updatedAt).toBe("2026-11-16");
  });

  it("stops before requesting more pages after cancellation", async () => {
    const abort = new AbortController();
    const list = vi.fn().mockImplementation(async () => {
      abort.abort();
      return { entries: [], pageInfo: { hasMore: true, nextCursor: "next" } };
    });
    await expect(listBotChats({ agents: { list } } as never, "bot-x", abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("keeps new and legacy group threads out of the bot's own chat list", async () => {
    const list = vi.fn(async (options) => {
      if (labelOf(options) === LEGACY_BOT_LABEL) return empty;
      return {
        entries: [
          agent("private", "2026-11-16"),
          agent("group", "2026-11-17", null, { [GROUP_CHAT_LABEL]: "room-1" }),
          agent("legacy-group", "2026-11-18", null, { [LEGACY_GROUP_LABEL]: "room-2" }),
          agent("delegated", "2026-11-19", null, { [ASKED_BY_LABEL]: "bot-y" }),
        ],
        pageInfo: { hasMore: false },
      };
    });
    const result = await listBotChats({ agents: { list } } as never, "bot-x");
    expect(result.map((item) => item.id)).toEqual(["private"]);
  });

  it("lists every live chat of a bot for deletion, including rooms and delegations", async () => {
    const list = vi.fn(async (options) => {
      if (labelOf(options) === LEGACY_BOT_LABEL) return empty;
      return {
        entries: [
          agent("private", "2026-11-16"),
          agent("group", "2026-11-17", null, { [GROUP_CHAT_LABEL]: "room-1" }),
          agent("delegated", "2026-11-18", null, { [ASKED_BY_LABEL]: "bot-y" }),
          agent("archived", "2026-11-19", "2026-11-20"),
        ],
        pageInfo: { hasMore: false },
      };
    });
    const result = await listAllBotAgents({ agents: { list } } as never, "bot-x");
    expect(result.map((item) => item.id)).toEqual(["private", "group", "delegated"]);
  });

  it("finds every group-topic agent in a room", async () => {
    const list = vi.fn(async (_options: { filter: { labels: Record<string, string> } }) => ({ entries: [agent("group", "2026-11-18")], pageInfo: { hasMore: false } }));
    const result = await listRoomAgents({ agents: { list } } as never, ["room-1"]);
    expect(result["group"]?.activityAt).toBeTruthy();
    expect(list.mock.calls.some(([options]) => labelOf(options) === GROUP_CHAT_LABEL)).toBe(true);
    expect(list.mock.calls.every(([options]) => Object.values(options.filter.labels)[0] === "room-1")).toBe(true);
  });

  it("finds the agents a topic started for adoption", async () => {
    const list = vi.fn(async (_options: { filter: { labels: Record<string, string> } }) => ({
      entries: [agent("group", "2026-11-18", null, { [BOT_LABEL]: "bot-x" }), agent("archived", "2026-11-17", "2026-11-18", { [BOT_LABEL]: "bot-y" })],
      pageInfo: { hasMore: false },
    }));
    const result = await listThreadAgents({ agents: { list } } as never, "thread-1");
    expect(result.map((entry) => entry.id)).toEqual(["group"]);
    expect(list.mock.calls[0]?.[0].filter.labels).toEqual({ [GROUP_THREAD_LABEL]: "thread-1" });
  });
});
