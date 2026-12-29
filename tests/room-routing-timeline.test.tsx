import React from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contextSeedText } from "../shared/agent-context";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { groupPrompt } from "../shared/group-chat";
import { selectJevRouteHistory } from "../shared/route-history";
import { useGroupTimeline, type MemberEntry } from "../client/chat/group-timeline";
import { buildRows } from "../client/chat/stream/model";

vi.mock("../client/chat/stream/model", () => ({
  buildRows: vi.fn((entries: { rows?: unknown[] }) => entries.rows ?? []),
}));

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.mocked(buildRows).mockClear();
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
});

function member(botId: string, agentId: string): MemberEntry {
  return { member: { botId, agentId }, bot: { id: botId, name: botId } as never };
}

interface TestChat {
  entries: { rows: Array<Record<string, unknown>> };
  agent: { status: string; archivedAt?: string; labels?: Record<string, string>; cwd?: string; id?: string };
}

const legacyLabels = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" });

function chat(timestamp: number, text: string, clientMessageId: string, botId = "bot-b"): TestChat {
  return {
    entries: { rows: [{ key: `user:${clientMessageId}`, kind: "user", text, timestamp, clientMessageId }] },
    agent: { status: "idle", labels: legacyLabels(botId) },
  };
}

async function lastDelivery(entries: MemberEntry[], chats: TestChat[]): Promise<string | null> {
  return (await timeline(entries, chats)).lastDeliveryBotId;
}

async function timeline(entries: MemberEntry[], chats: TestChat[], scope?: { roomId: string; threadId: string }) {
  let result: ReturnType<typeof useGroupTimeline> | null = null;
  function Harness() {
    result = useGroupTimeline(entries, chats as never, new Set(), scope ?? { roomId: "room-1", threadId: "thread-1" });
    return null;
  }
  const element = <Harness />;
  if (root) await act(async () => { root!.update(element); });
  else await act(async () => { root = create(element); });
  return result!;
}

describe("room routing last delivery target", () => {
  it("uses the last user delivery target, not the last reply, and falls back to none for broadcasts", async () => {
    const entries = [member("bot-b", "agent-b"), member("bot-c", "agent-c")];
    const aliceChat = {
      entries: {
        rows: [
          { key: "b:user", kind: "user", text: "first", timestamp: 10, clientMessageId: "m1" },
          { key: "b:reply", kind: "assistant", text: "B replied", timestamp: 20 },
          { key: "b:later", kind: "assistant", text: "B replied again", timestamp: 40 },
        ],
      },
      agent: { status: "idle", labels: legacyLabels("bot-b") },
    };
    const carolChat = chat(30, "second", "m2", "bot-c");
    expect(await lastDelivery(entries, [aliceChat, carolChat])).toBe("bot-c");

    const broadcast = { ...carolChat, entries: { rows: [...carolChat.entries.rows, { key: "c:user", kind: "user", text: "third", timestamp: 50, clientMessageId: "m3" }] } };
    const broadcastAlice = { ...aliceChat, entries: { rows: [...aliceChat.entries.rows, { key: "b:user", kind: "user", text: "third", timestamp: 50, clientMessageId: "m3" }] } };
    expect(await lastDelivery(entries, [broadcastAlice, broadcast])).toBeNull();

    const repliesOnly = { entries: { rows: [{ key: "reply", kind: "assistant", text: "only a reply", timestamp: 60 }] }, agent: { status: "idle", labels: legacyLabels("bot-b") } };
    expect(await lastDelivery(entries, [repliesOnly, repliesOnly])).toBeNull();
  });
});

describe("room routing pending delivery attribution", () => {
  const scope = { roomId: "room-1", threadId: "thread-1" };
  const labelsFor = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: scope.roomId, [GROUP_THREAD_LABEL]: scope.threadId });

  async function mountTimeline(entries: MemberEntry[], initialChats: TestChat[]) {
    let result!: ReturnType<typeof useGroupTimeline>;
    function Harness({ chats }: { chats: TestChat[] }) {
      result = useGroupTimeline(entries, chats as never, new Set(), scope);
      return null;
    }
    await act(async () => { root = create(<Harness chats={initialChats} />); });
    return { get result() { return result; } };
  }

  it("keeps the pending recipient unanswered by an older turn's late reply and ignores internal rows", async () => {
    const entries = [member("bot-a", "agent-a"), member("bot-b", "agent-b")];
    const chats: TestChat[] = [
      {
        entries: { rows: [{ key: "a-reply", kind: "assistant", timestamp: 40, turnId: "turn-new", text: "A-LATEST", phase: "complete" }] },
        agent: { status: "idle", labels: labelsFor("bot-a") },
      },
      {
        entries: { rows: [
          { key: "b-new", kind: "user", timestamp: 20, turnId: "turn-new", clientMessageId: "new-q", text: "new question" },
          { key: "b-card", kind: "user", timestamp: 25, turnId: "turn-card", clientMessageId: "bots-card-i-0123456789abcdef01234567", cardReply: "CARD", text: "I answered your interactive card." },
          { key: "b-internal", kind: "user", timestamp: 26, turnId: "turn-internal", clientMessageId: "internal-1", internal: true, text: "INTERNAL" },
          { key: "b-late", kind: "assistant", timestamp: 30, turnId: "turn-old", text: "OLD-LATE", phase: "complete" },
          { key: "b-proposal", kind: "user", timestamp: 50, turnId: "turn-proposal", clientMessageId: "bots-proposal-p-0123456789", text: "Proposal p-0123456789 dismissed by the user." },
          { key: "b-proposal-reply", kind: "assistant", timestamp: 60, turnId: "turn-proposal", text: "INTERMEDIATE-ASSISTANT", phase: "complete" },
        ] },
        agent: { status: "idle", labels: labelsFor("bot-b") },
      },
    ];
    const mounted = await mountTimeline(entries, chats);
    expect(mounted.result.lastDeliveryBotId).toBe("bot-b");
    expect(mounted.result.unansweredDeliveryBotId).toBe("bot-b");
    expect(mounted.result.lastReplyBotId).toBe("bot-a");
    const history = selectJevRouteHistory(mounted.result.routeCandidates);
    expect(history.map((entry) => entry.text)).toEqual(["new question", "OLD-LATE", "A-LATEST"]);
    expect(JSON.stringify(history)).not.toContain("Proposal");
    expect(JSON.stringify(history)).not.toContain("INTERMEDIATE");
    expect(JSON.stringify(history)).not.toContain("CARD");
    await act(async () => { root!.unmount(); });
    root = undefined;

    const fallbackChats: TestChat[] = [
      {
        entries: { rows: [{ key: "a-reply", kind: "assistant", timestamp: 40, text: "A-LATEST", phase: "complete" }] },
        agent: { status: "idle", labels: labelsFor("bot-a") },
      },
      {
        entries: { rows: [
          { key: "b-new", kind: "user", timestamp: 20, clientMessageId: "new-q", text: "new question" },
          { key: "b-late", kind: "assistant", timestamp: 30, text: "OLD-LATE", phase: "complete" },
        ] },
        agent: { status: "idle", labels: labelsFor("bot-b") },
      },
    ];
    const fallback = await mountTimeline(entries, fallbackChats);
    expect(fallback.result.unansweredDeliveryBotId).toBeNull();
    expect(fallback.result.lastReplyBotId).toBe("bot-a");
  });

  it("treats the delivery turn as answered even when a later old-turn reply from the same member is latest for that member", async () => {
    const entries = [member("bot-a", "agent-a"), member("bot-b", "agent-b")];
    const chats: TestChat[] = [
      {
        entries: { rows: [{ key: "a-reply", kind: "assistant", timestamp: 40, turnId: "turn-a", text: "A-LATEST", phase: "complete" }] },
        agent: { status: "idle", labels: labelsFor("bot-a") },
      },
      {
        entries: { rows: [
          { key: "b-new", kind: "user", timestamp: 20, turnId: "turn-new", clientMessageId: "new-q", text: "new question" },
          { key: "b-answer", kind: "assistant", timestamp: 25, turnId: "turn-new", text: "ANSWER-NEW", phase: "complete" },
          { key: "b-late", kind: "assistant", timestamp: 30, turnId: "turn-old", text: "OLD-LATE", phase: "complete" },
        ] },
        agent: { status: "idle", labels: labelsFor("bot-b") },
      },
    ];
    const mounted = await mountTimeline(entries, chats);
    expect(mounted.result.unansweredDeliveryBotId).toBeNull();
    expect(mounted.result.lastReplyBotId).toBe("bot-a");
  });

  it("keeps a peer-turn final reply despite its bots-relay message id", async () => {
    const entries = [member("bot-a", "agent-a")];
    const chats: TestChat[] = [{
      entries: { rows: [
        { key: "peer-prompt", kind: "user", timestamp: 10, turnId: "turn-peer", clientMessageId: "bots-relay:v1:abc", text: "PEER-PROMPT" },
        { key: "peer-reply", kind: "assistant", timestamp: 11, turnId: "turn-peer", text: "REAL-PEER-REPLY", phase: "complete" },
      ] },
      agent: { status: "idle", labels: labelsFor("bot-a") },
    }];
    const mounted = await mountTimeline(entries, chats);
    expect(selectJevRouteHistory(mounted.result.routeCandidates)).toEqual([{ role: "assistant", text: "REAL-PEER-REPLY" }]);
    expect(mounted.result.lastReplyBotId).toBe("bot-a");
  });

  it("keeps only the last valid assistant row per member per turn in Jev history without changing display history", async () => {
    const entries = [member("bot-a", "agent-a")];
    const chats: TestChat[] = [{
      entries: { rows: [
        { key: "u-question", kind: "user", timestamp: 10, turnId: "same-turn", clientMessageId: "q-1", text: "question" },
        { key: "a-intermediate", kind: "assistant", timestamp: 11, turnId: "same-turn", text: "SYNTHETIC-INTERMEDIATE", phase: "complete" },
        { key: "a-final", kind: "assistant", timestamp: 12, turnId: "same-turn", text: "SYNTHETIC-FINAL", phase: "complete" },
      ] },
      agent: { status: "idle", labels: labelsFor("bot-a") },
    }];
    const mounted = await mountTimeline(entries, chats);
    const history = selectJevRouteHistory(mounted.result.routeCandidates);
    expect(history.map((entry) => entry.text)).toEqual(["question", "SYNTHETIC-FINAL"]);
    expect(JSON.stringify(history)).not.toContain("SYNTHETIC-INTERMEDIATE");
    expect(mounted.result.history.map((entry) => entry.text)).toEqual(["question", "SYNTHETIC-INTERMEDIATE", "SYNTHETIC-FINAL"]);

    await act(async () => { root!.unmount(); });
    root = undefined;
    const untagged: TestChat[] = [{
      entries: { rows: [
        { key: "a-1", kind: "assistant", timestamp: 20, text: "NO-TURN-1", phase: "complete" },
        { key: "a-2", kind: "assistant", timestamp: 21, text: "NO-TURN-2", phase: "complete" },
      ] },
      agent: { status: "idle", labels: labelsFor("bot-a") },
    }];
    const noTurn = await mountTimeline(entries, untagged);
    expect(selectJevRouteHistory(noTurn.result.routeCandidates).map((entry) => entry.text))
      .toEqual(["NO-TURN-1", "NO-TURN-2"]);
  });
});

describe("room routing topic history", () => {
  const scope = { roomId: "room-1", threadId: "thread-1" };
  const labelsFor = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: scope.roomId, [GROUP_THREAD_LABEL]: scope.threadId });

  async function mountTimeline(entries: MemberEntry[], initialChats: TestChat[], timelineScope: { roomId: string; threadId: string; threadCount?: number } = scope) {
    let result!: ReturnType<typeof useGroupTimeline>;
    function Harness({ chats }: { chats: TestChat[] }) {
      result = useGroupTimeline(entries, chats as never, new Set(), timelineScope);
      return null;
    }
    await act(async () => { root = create(<Harness chats={initialChats} />); });
    return {
      get result() { return result; },
      async update(chats: TestChat[]) {
        await act(async () => { root!.update(<Harness chats={chats} />); });
      },
    };
  }

  it("strips quotes and wrappers and drops seeds, cards, internal rows and generated placeholders", async () => {
    const entries = [member("bot-b", "agent-b")];
    const rows = [
      {
        key: "u-quote", kind: "user", timestamp: 10, clientMessageId: "m-quote",
        text: "【群聊「Room」】\n\n【用户消息】\n\n> 引用消息：\n> BLOCK-QUOTE\n\nFOUR-7",
      },
      { key: "u-card-id", kind: "user", timestamp: 20, clientMessageId: "bots-card-test", text: "BLOCK-CARD-ID" },
      { key: "u-card-reply", kind: "user", timestamp: 21, clientMessageId: "m-card", text: "BLOCK-CARD", cardReply: "BLOCK-CARD-REPLY" },
      { key: "u-image", kind: "user", timestamp: 22, clientMessageId: "m-image", text: "BLOCK-IMAGE", hasImages: true },
      { key: "u-empty", kind: "user", timestamp: 23, clientMessageId: "m-empty", text: "（无文字内容）" },
      { key: "u-attach", kind: "user", timestamp: 24, clientMessageId: "m-attach", text: "See the attached files." },
      { key: "u-internal", kind: "user", timestamp: 25, clientMessageId: "m-internal", text: "BLOCK-INTERNAL", internal: true },
      {
        key: "u-seed", kind: "user", timestamp: 26, clientMessageId: "m-seed",
        text: "[Source: Paseo agent dummy]\nFull timeline:\nBLOCK-SEED\n\nRecent timeline:\nBLOCK-SEED-RECENT",
      },
      { key: "u-ordinary", kind: "user", timestamp: 27, clientMessageId: "m-ordinary", text: "【用户消息】\n\nFOUR-7-BODY" },
      { key: "a-1", kind: "assistant", timestamp: 30, text: "reply", phase: "complete" },
      { key: "tool-1", kind: "thought", timestamp: 31, text: "BLOCK-TOOL" },
    ];
    const mounted = await mountTimeline(entries, [{ entries: { rows }, agent: { status: "idle", labels: labelsFor("bot-b") } }]);
    const history = selectJevRouteHistory(mounted.result.routeCandidates);
    expect(history).toEqual([
      { role: "user", text: "FOUR-7" },
      { role: "user", text: "FOUR-7-BODY" },
      { role: "assistant", text: "reply" },
    ]);
    const joined = JSON.stringify(history);
    expect(joined).not.toContain("BLOCK-");
    expect(joined).not.toContain("无文字内容");
    expect(joined).not.toContain("attached files");
    // The model-visible group prompt history is unchanged.
    expect(mounted.result.history.some((entry) => entry.text === "BLOCK-CARD")).toBe(true);
    expect(mounted.result.history.some((entry) => entry.text.includes("FOUR-7"))).toBe(true);
  });

  it("drops nested context seeds before stripping wrappers while keeping the later message", async () => {
    const bot = { id: "bot-b", name: "Bob" } as never;
    const room = { id: "room-1", name: "Room", groupId: null, members: [{ botId: "bot-b" }], threads: [], createdAt: "", updatedAt: "" } as never;
    const inner = groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: "BLOCK-OTHER" });
    const seed = contextSeedText([{
      agentId: "fake", title: "Importer", provider: "claude", cwd: "/tmp", projectName: "Demo", workspaceName: "Main",
      updatedAt: "", summary: inner, recentSummary: "BLOCK-RECENT", summarySource: "local", importedAt: "",
    }]);
    const wrapped = groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: seed });
    const rows = [
      { key: "seed", kind: "user", timestamp: 10, clientMessageId: "m-seed", text: wrapped },
      { key: "next", kind: "user", timestamp: 20, clientMessageId: "m-next", text: "KEEP-MY-MESSAGE" },
    ];
    const mounted = await mountTimeline([member("bot-b", "agent-b")], [{
      entries: { rows }, agent: { status: "idle", labels: labelsFor("bot-b") },
    }]);
    const history = selectJevRouteHistory(mounted.result.routeCandidates);
    expect(history).toEqual([{ role: "user", text: "KEEP-MY-MESSAGE" }]);
    expect(JSON.stringify(history)).not.toContain("BLOCK-");
  });

  it("dedupes broadcasts by clientMessageId while keeping identical text with different ids", async () => {
    const entries = [member("bot-a", "agent-a"), member("bot-b", "agent-b")];
    const first = {
      entries: { rows: [
        { key: "a1", kind: "user", timestamp: 10, clientMessageId: "broadcast-1", text: "same" },
        { key: "a2", kind: "user", timestamp: 20, clientMessageId: "m-a", text: "same" },
        { key: "a3", kind: "user", timestamp: 30, clientMessageId: "m-b", text: "same" },
      ] },
      agent: { status: "idle", labels: labelsFor("bot-a") },
    };
    const second = {
      entries: { rows: [{ key: "b1", kind: "user", timestamp: 11, clientMessageId: "broadcast-1", text: "same" }] },
      agent: { status: "idle", labels: labelsFor("bot-b") },
    };
    const mounted = await mountTimeline(entries, [first, second]);
    const history = selectJevRouteHistory(mounted.result.routeCandidates);
    expect(history.filter((entry) => entry.text === "same")).toHaveLength(3);
  });

  it("keeps only the 6 most recent messages and redacts secrets", async () => {
    const entries = [member("bot-a", "agent-a")];
    const secret = "sk-" + "z".repeat(30);
    const rows = Array.from({ length: 7 }, (_, index) => ({
      key: `u-${index + 1}`, kind: "user", timestamp: index + 1, clientMessageId: `m-${index + 1}`,
      text: index === 6 ? `当前 ${secret}` : `old-${index + 1}`,
    }));
    const mounted = await mountTimeline(entries, [{ entries: { rows }, agent: { status: "idle", labels: labelsFor("bot-a") } }]);
    const history = selectJevRouteHistory(mounted.result.routeCandidates);
    expect(history).toHaveLength(6);
    expect(history[0]!.text).toBe("old-2");
    expect(history.at(-1)!.text).toContain("[redacted]");
    expect(JSON.stringify(history)).not.toContain(secret);
  });

  it("rechecks labels and archive state on rerender without changing entries or status", async () => {
    const entries = [member("bot-a", "agent-a"), member("bot-b", "agent-b")];
    const aliceRows = [{ key: "a1", kind: "user", timestamp: 10, clientMessageId: "m-a", text: "VALID" }];
    const bobRows = [{ key: "b1", kind: "user", timestamp: 20, clientMessageId: "m-b", text: "BLOCK-BOB" }];
    const valid = {
      entries: { rows: aliceRows },
      agent: { status: "idle", labels: labelsFor("bot-a") },
    };
    const validBob = {
      entries: { rows: bobRows },
      agent: { status: "idle", labels: labelsFor("bot-b") },
    };
    const mounted = await mountTimeline(entries, [valid, validBob]);
    expect(selectJevRouteHistory(mounted.result.routeCandidates).map((entry) => entry.text)).toEqual(["VALID", "BLOCK-BOB"]);

    const wrongLabel = {
      entries: { rows: bobRows },
      agent: { status: "idle", labels: { ...labelsFor("bot-b"), [GROUP_THREAD_LABEL]: "thread-other" } },
    };
    await mounted.update([valid, wrongLabel]);
    expect(selectJevRouteHistory(mounted.result.routeCandidates).map((entry) => entry.text)).toEqual(["VALID"]);
    expect(mounted.result.history.some((entry) => entry.text === "BLOCK-BOB")).toBe(true);

    const archived = {
      entries: { rows: bobRows },
      agent: { status: "idle", archivedAt: "2026-01-01T00:00:00.000Z", labels: labelsFor("bot-b") },
    };
    await mounted.update([valid, archived]);
    expect(selectJevRouteHistory(mounted.result.routeCandidates).map((entry) => entry.text)).toEqual(["VALID"]);
  });

  it("accepts legacy room agents without a thread label under the loose rightThread rule", async () => {
    const entries = [member("bot-a", "agent-a"), member("bot-b", "agent-b")];
    const legacyLabels = (botId: string) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: scope.roomId });
    const legacyRows = [{ key: "a1", kind: "user", timestamp: 10, clientMessageId: "m-a", text: "LEGACY-VALID" }];
    const wrongIdRows = [{ key: "b1", kind: "user", timestamp: 20, clientMessageId: "m-b", text: "WRONG-AGENT-ID" }];
    const mounted = await mountTimeline(entries, [
      { entries: { rows: legacyRows }, agent: { status: "idle", id: "agent-a", labels: legacyLabels("bot-a") } },
      { entries: { rows: wrongIdRows }, agent: { status: "idle", id: "agent-other", labels: legacyLabels("bot-b") } },
    ], { ...scope, threadCount: 2 });
    expect(selectJevRouteHistory(mounted.result.routeCandidates).map((entry) => entry.text)).toEqual(["LEGACY-VALID"]);

    await act(async () => { root!.unmount(); });
    root = undefined;
    const single = await mountTimeline([member("bot-a", "agent-a")], [{
      entries: { rows: legacyRows }, agent: { status: "idle", labels: legacyLabels("bot-a") },
    }], { ...scope, threadCount: 1 });
    expect(selectJevRouteHistory(single.result.routeCandidates).map((entry) => entry.text)).toEqual(["LEGACY-VALID"]);
  });

  it("requires complete labels for route history", async () => {
    const entries = [member("bot-a", "agent-a")];
    const rows = [{ key: "a1", kind: "user", timestamp: 10, clientMessageId: "m-a", text: "MISSING-LABELS" }];
    const missing = await mountTimeline(entries, [{ entries: { rows }, agent: { status: "idle" } }]);
    expect(selectJevRouteHistory(missing.result.routeCandidates)).toEqual([]);
    await act(async () => { root!.unmount(); });
    root = undefined;
    const onlyBot = await mountTimeline(entries, [{
      entries: { rows }, agent: { status: "idle", labels: { [BOT_LABEL]: "bot-a" } },
    }]);
    expect(selectJevRouteHistory(onlyBot.result.routeCandidates)).toEqual([]);
  });

  it("ignores deliveries from invalid members instead of treating them as unanswered", async () => {
    const scope = { roomId: "room-1", threadId: "thread-1" };
    const entries = [member("bot-a", "agent-a"), member("bot-b", "agent-b")];
    const labelsFor = (botId: string, roomId = scope.roomId) => ({ [BOT_LABEL]: botId, [GROUP_CHAT_LABEL]: roomId, [GROUP_THREAD_LABEL]: scope.threadId });
    const mounted = await mountTimeline(entries, [
      {
        entries: { rows: [
          { key: "a1", kind: "user", timestamp: 10, clientMessageId: "m-a", text: "VALID" },
          { key: "a2", kind: "user", timestamp: 22, clientMessageId: "broadcast", text: "VALID" },
        ] },
        agent: { status: "idle", labels: labelsFor("bot-a") },
      },
      {
        entries: { rows: [
          { key: "b1", kind: "user", timestamp: 20, clientMessageId: "m-b", text: "INVALID" },
          { key: "b2", kind: "user", timestamp: 21, clientMessageId: "broadcast", text: "VALID" },
        ] },
        agent: { status: "idle", labels: labelsFor("bot-b", "room-other") },
      },
    ], scope);
    expect(mounted.result.lastDeliveryBotId).toBe("bot-a");
    expect(mounted.result.unansweredDeliveryBotId).toBe("bot-a");
  });

  it("compares delivery and reply order at the same timestamp like the server", async () => {
    const scope = { roomId: "room-1", threadId: "thread-1" };
    const entries = [member("bot-a", "agent-a")];
    const labels = { [BOT_LABEL]: "bot-a", [GROUP_CHAT_LABEL]: scope.roomId, [GROUP_THREAD_LABEL]: scope.threadId };
    const mounted = await mountTimeline(entries, [{
      entries: { rows: [
        { key: "reply", kind: "assistant", timestamp: 10, text: "EARLY-REPLY" },
        { key: "delivery", kind: "user", timestamp: 10, clientMessageId: "m-tie", text: "delivery" },
      ] },
      agent: { status: "idle", labels },
    }], scope);
    expect(mounted.result.unansweredDeliveryBotId).toBe("bot-a");

    await mounted.update([{
      entries: { rows: [
        { key: "delivery", kind: "user", timestamp: 10, clientMessageId: "m-tie", text: "delivery" },
        { key: "reply", kind: "assistant", timestamp: 10, text: "LATE-REPLY" },
      ] },
      agent: { status: "idle", labels },
    }]);
    expect(mounted.result.unansweredDeliveryBotId).toBeNull();
  });
});

describe("member projection cache", () => {
  const scope = { roomId: "room-1", threadId: "thread-1" };
  const labelsFor = (botId: string, roomId = scope.roomId, threadId = scope.threadId) => ({
    [BOT_LABEL]: botId,
    [GROUP_CHAT_LABEL]: roomId,
    [GROUP_THREAD_LABEL]: threadId,
  });

  async function mountTimeline(initial: { entries: MemberEntry[]; chats: TestChat[]; scope?: typeof scope }) {
    let result!: ReturnType<typeof useGroupTimeline>;
    function Harness(props: { entries: MemberEntry[]; chats: TestChat[]; scope?: typeof scope }) {
      result = useGroupTimeline(props.entries, props.chats as never, new Set(), props.scope);
      return null;
    }
    await act(async () => { root = create(<Harness {...initial} />); });
    return {
      get result() { return result; },
      async update(next: { entries: MemberEntry[]; chats: TestChat[]; scope?: typeof scope }) {
        await act(async () => { root!.update(<Harness {...next} />); });
      },
    };
  }

  const rowSummary = (rows: ReturnType<typeof useGroupTimeline>["rows"]) =>
    rows.map((row) => `${row.member?.bot.id}:${"text" in row.row ? row.row.text : ""}`);

  it("reuses unchanged member projections and rebuilds on entries, running, removal, rebinding and scope changes", async () => {
    const entries = [member("bot-a", "agent-a"), member("bot-b", "agent-b")];
    const rowsA = [{ key: "a1", kind: "assistant", text: "A1", timestamp: 10, phase: "complete" }];
    const rowsB = [{ key: "b1", kind: "assistant", text: "B1", timestamp: 20, phase: "complete" }];
    const chatA: TestChat = { entries: { rows: rowsA }, agent: { status: "idle", cwd: "/a", labels: labelsFor("bot-a") } };
    const chatB: TestChat = { entries: { rows: rowsB }, agent: { status: "idle", cwd: "/b", labels: labelsFor("bot-b") } };
    const mounted = await mountTimeline({ entries, chats: [chatA, chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(2);
    expect(rowSummary(mounted.result.rows)).toEqual(["bot-a:A1", "bot-b:B1"]);

    const stableRows = mounted.result.rows;
    await mounted.update({ entries, chats: [{ ...chatA, agent: { ...chatA.agent } }, { ...chatB, agent: { ...chatB.agent } }], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(2);
    expect(mounted.result.rows).toBe(stableRows);

    const rowsA2 = [{ key: "a1", kind: "assistant", text: "A1 corrected", timestamp: 10, phase: "complete" }];
    const chatA2: TestChat = { entries: { rows: rowsA2 }, agent: chatA.agent };
    await mounted.update({ entries, chats: [chatA2, chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(3);
    expect(rowSummary(mounted.result.rows)).toEqual(["bot-a:A1 corrected", "bot-b:B1"]);

    await mounted.update({ entries, chats: [{ ...chatA2, agent: { ...chatA2.agent, status: "running" } }, chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(4);
    expect(vi.mocked(buildRows).mock.calls[3]![1]).toBe(true);
    await mounted.update({ entries, chats: [{ ...chatA2, agent: { ...chatA2.agent, status: "initializing" } }, chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(4);
    await mounted.update({ entries, chats: [chatA2, chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(5);
    expect(vi.mocked(buildRows).mock.calls[4]![1]).toBe(false);

    await mounted.update({ entries: [entries[1]!, entries[0]!], chats: [chatB, chatA2], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(5);
    expect(rowSummary(mounted.result.rows)).toEqual(["bot-a:A1 corrected", "bot-b:B1"]);

    await mounted.update({ entries: [entries[1]!], chats: [chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(5);
    expect(mounted.result.rows.map((row) => row.member?.bot.id)).toEqual(["bot-b"]);
    await mounted.update({ entries, chats: [chatA2, chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(6);

    const reboundEntries = [member("bot-a", "agent-a2"), entries[1]!];
    const reboundChat: TestChat = { entries: { rows: [{ key: "a2", kind: "assistant", text: "A2", timestamp: 15, phase: "complete" }] }, agent: { status: "idle", cwd: "/a", labels: labelsFor("bot-a") } };
    await mounted.update({ entries: reboundEntries, chats: [reboundChat, chatB], scope });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(7);
    expect(vi.mocked(buildRows).mock.calls[6]![0]).toBe(reboundChat.entries);
    expect(rowSummary(mounted.result.rows)).toEqual(["bot-a:A2", "bot-b:B1"]);

    await mounted.update({ entries: reboundEntries, chats: [reboundChat, chatB], scope: { roomId: "room-2", threadId: scope.threadId } });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(9);
    expect(selectJevRouteHistory(mounted.result.routeCandidates)).toEqual([]);
  });

  it("keeps wrapped user display rows reused while route history retains the raw prompt text", async () => {
    const entries = [member("bot-a", "agent-a")];
    const wrapped = {
      key: "u1", kind: "user", timestamp: 10, clientMessageId: "m-wrapped",
      text: "【群聊「Room」】\n\n【用户消息】\n\nWRAPPED-BODY",
    };
    const chatA: TestChat = {
      entries: { rows: [wrapped, { key: "a1", kind: "assistant", text: "old", timestamp: 20, phase: "complete" }] },
      agent: { status: "idle", labels: labelsFor("bot-a") },
    };
    const mounted = await mountTimeline({ entries, chats: [chatA], scope });
    const before = mounted.result.rows.find((row) => row.row.kind === "user")!;
    expect("text" in before.row ? before.row.text : "").toBe("WRAPPED-BODY");
    expect(mounted.result.routeCandidates[0]!.text).toBe(wrapped.text);

    await mounted.update({
      entries,
      chats: [{ entries: { rows: [wrapped, { key: "a1", kind: "assistant", text: "new", timestamp: 20, phase: "streaming" }] }, agent: chatA.agent }],
      scope,
    });
    expect(vi.mocked(buildRows).mock.calls).toHaveLength(2);
    const after = mounted.result.rows.find((row) => row.row.kind === "user")!;
    expect(after.row).toBe(before.row);
    expect("text" in after.row ? after.row.text : "").toBe("WRAPPED-BODY");
    expect(mounted.result.routeCandidates[0]!.text).toBe(wrapped.text);
  });
});
