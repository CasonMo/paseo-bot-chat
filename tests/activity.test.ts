import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { journalSummary, lastExchange, lastTurn, logLine, matchesAll, parseLog, parseSince, recentWork, redactSecrets, searchWords, snippet } from "../shared/activity";
import { lineDiff } from "../shared/diff";
import { newUuid } from "../shared/uuid";
import { fakeHost, makeBot } from "./helpers";

vi.mock("../server/chats", () => ({
  startChat: vi.fn(async (_host: unknown, _relay: unknown, bot: { id: string }) => `agent-${bot.id}`),
  findRoomThreadAgents: vi.fn(async () => new Map<string, string>()),
}));

const at = (day: number, hour: number, minute = 0) => new Date(2026, 8, day, hour, minute);

describe("daily log lines", () => {
  it("takes the last reply and the tools of the latest turn", () => {
    const turn = lastTurn([
      { type: "user_message", text: "old" },
      { type: "assistant_message", text: "old answer" },
      { type: "user_message", text: "Check my inbox" },
      { type: "tool_call", name: "mcp__apps__COMPOSIO_SEARCH_TOOLS" },
      { type: "assistant_message", text: "Looking." },
      { type: "tool_call", name: "Read" },
      { type: "tool_call", name: "Read" },
      { type: "assistant_message", text: "Three new mails." },
    ]);
    expect(turn).toEqual({ reply: "Three new mails.", tools: ["apps/COMPOSIO_SEARCH_TOOLS", "Read"] });
  });

  it("keeps only the latest user message and final reply for topic context", () => {
    expect(lastExchange([
      { type: "user_message", text: "old" },
      { type: "assistant_message", text: "old answer" },
      { type: "user_message", text: "请继续处理审批" },
      { type: "thinking", text: "internal reasoning" },
      { type: "tool_call", name: "Read" },
      { type: "assistant_message", text: "正在处理。" },
      { type: "assistant_message", text: "审批已通过。" },
    ])).toEqual({ user: "请继续处理审批", reply: "审批已通过。" });
  });

  it("writes one folded, redacted line per turn", () => {
    expect(logLine({ at: at(27, 9, 5), chat: 'Inbox "daily"', reply: "Sent it.\nKey sk-test-0000000000000000 is set.", tools: ["Read"] })).toBe(
      '- 09:05 · from chat "Inbox \'daily\'" · Sent it. Key [redacted] is set. [tools: Read]',
    );
    expect(logLine({ at: at(27, 9, 5), chat: "x", reply: "  ", tools: [] })).toBeNull();
    expect(logLine({ at: at(27, 9, 5), chat: "x", reply: "", tools: [], failure: "rate limited" })).toBe('- 09:05 · from chat "x" · (turn failed: rate limited)');
    expect(logLine({ at: at(27, 9, 5), chat: "x", reply: "a".repeat(400), tools: [] })!.length).toBeLessThan(300);
    expect(redactSecrets("Bearer test-token-000000000000 and ghp_abcdefghijklmnopqrstuvwxyz")).toBe("Bearer [redacted] and [redacted]");
  });

  it("redactSecrets masks Telegram bot tokens", () => {
    expect(
      redactSecrets("Telegram error 123456789:ABCdef_GHI-jklMNOpqrsTUVwxyz at https://api.telegram.org/bot123456789:ABCdef_GHI-jklMNOpqrsTUVwxyz/getUpdates"),
    ).toBe("Telegram error [redacted] at https://api.telegram.org/bot[redacted]/getUpdates");
  });

  it("briefs the newest line from each chat of the last two days", () => {
    const today = parseLog(
      "2026-09-27",
      ['- 08:00 · from chat "Inbox" · First. [tools: Read]', '- 09:30 · from chat "Inbox" · Sent the three invoices.', '- 10:00 · from chat "Report" · (turn failed: boom)', "a note the bot wrote"].join("\n"),
    );
    const earlier = parseLog("2026-09-26", '- 17:40 · from chat "Report" · Drafted the report.\n');
    const old = parseLog("2026-09-24", '- 12:00 · from chat "Old" · Too old.\n');
    expect(today).toHaveLength(3);
    expect(recentWork([...old, ...earlier, ...today], at(27, 12))).toEqual(['- today 09:30 · "Inbox" · you said: "Sent the three invoices."', '- yesterday 17:40 · "Report" · you said: "Drafted the report."']);
  });
});

describe("the journal's diff", () => {
  it("shows changed lines with two lines of context", () => {
    const before = ["# Memory", "a", "b", "c", "d", "e", "f"].join("\n") + "\n";
    const after = ["# Memory", "a", "b", "C", "d", "e", "f", "g"].join("\n") + "\n";
    const { diff, added, removed } = lineDiff(before, after);
    expect({ added, removed }).toEqual({ added: 2, removed: 1 });
    expect(diff).toBe(["@@ -2,6 +2,7 @@", " a", " b", "-c", "+C", " d", " e", " f", "+g"].join("\n"));
    expect(lineDiff("", "one\ntwo\n")).toMatchObject({ diff: "@@ -0,0 +1,2 @@\n+one\n+two", added: 2, removed: 0 });
    expect(lineDiff("same\n", "same\n")).toEqual({ diff: "", added: 0, removed: 0 });
  });
});

describe("search helpers", () => {
  it("matches every content word and marks them", () => {
    expect(searchWords("What did we decide about the Q3 invoices?")).toEqual(["decide", "q3", "invoices"]);
    expect(matchesAll("Invoices for Q3 are late", ["q3", "invoices"])).toBe(true);
    expect(matchesAll("Invoices are late", ["q3", "invoices"])).toBe(false);
    expect(snippet("The Q3 invoices went out.", ["q3", "invoices"])).toBe("The [Q3] [invoices] went out.");
  });

  it("reads time ranges", () => {
    const now = at(27, 12);
    expect(parseSince("24h", now)).toEqual(at(26, 12));
    expect(parseSince("today", now)).toEqual(at(27, 0));
    expect(parseSince("yesterday", now)).toEqual(at(26, 0));
    expect(parseSince("2w", now)).toEqual(at(13, 12));
    expect(parseSince("2026-09-01", now)).toEqual(at(1, 0));
    expect(() => parseSince("last tuesday", now)).toThrow("Couldn't read");
  });

  it("words journal rows the way the person reads them", () => {
    const row = { file: "MEMORY.md", actor: "bot" as const, via: "chat" as const, chat: { title: "x" }, kind: "edited" as const, added: 2, removed: 0 };
    expect(journalSummary(row, "Scout")).toBe("Scout added 2 lines to MEMORY.md");
    expect(journalSummary({ ...row, actor: "you", file: "clients.md", kind: "deleted" }, "Scout")).toBe("You deleted the clients topic");
    expect(journalSummary({ ...row, added: 3, removed: 1 }, "Scout")).toBe("Scout rewrote 3 lines in MEMORY.md");
  });
});

describe("memory journal, daily log and search_chats", () => {
  let home: string;
  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-activity-"));
  });
  beforeEach(async () => {
    process.env.PASEO_HOME = await mkdtemp(join(home, "case-"));
  });
  afterAll(async () => {
    delete process.env.PASEO_HOME;
    await rm(home, { recursive: true, force: true });
  });

  it("refuses duplicate topic creation and stale saves or deletes inside the write queue", async () => {
    const { MemoryJournal } = await import("../server/journal");
    const { readMemory } = await import("../server/memory");
    const journal = new MemoryJournal();
    await journal.write("bot-cas", "topic.md", "original", "app", null);
    await expect(journal.write("bot-cas", "topic.md", "replacement", "app", null)).rejects.toThrow("already exists");
    const first = await readMemory("bot-cas", "topic.md");
    const [saved, stale] = await Promise.allSettled([
      journal.write("bot-cas", "topic.md", "newer", "app", first.revision),
      journal.write("bot-cas", "topic.md", "older", "app", first.revision),
    ]);
    expect(saved.status).toBe("fulfilled");
    expect(stale.status).toBe("rejected");
    await expect(journal.write("bot-cas", "topic.md", null, "app", first.revision)).rejects.toThrow("changed since");
    expect((await readMemory("bot-cas", "topic.md")).text).toBe("newer");
    expect(await readMemory("bot-cas", "missing.md")).toEqual({ text: "", revision: null });
  });

  it("journals the bot's edits during a turn, the person's edits, and undoes them", async () => {
    const { MemoryJournal } = await import("../server/journal");
    const { memoryFilePath } = await import("../server/memory");
    const journal = new MemoryJournal();
    const main = memoryFilePath("bot-j", "MEMORY.md");
    await mkdir(join(main, ".."), { recursive: true });
    await writeFile(main, "# Memory\n- likes tea\n");

    await journal.begin("bot-j");
    await writeFile(main, "# Memory\n- likes tea\n- works Mon-Fri\n");
    await mkdir(join(main, "..", "memory"), { recursive: true });
    await writeFile(memoryFilePath("bot-j", "clients.md"), "# Clients\n");
    await journal.end("bot-j", { id: "chat-1", title: "Setup" });

    let entries = await journal.list("bot-j");
    expect(entries.map((entry) => [entry.file, entry.actor, entry.kind, entry.added, entry.removed])).toEqual([
      ["clients.md", "bot", "created", 1, 0],
      ["MEMORY.md", "bot", "edited", 1, 0],
    ]);
    expect(entries[1]!.chat).toEqual({ id: "chat-1", title: "Setup" });

    // Changed outside the app between turns.
    await writeFile(main, "# Memory\n");
    await journal.begin("bot-j");
    entries = await journal.list("bot-j");
    expect(entries[0]).toMatchObject({ file: "MEMORY.md", actor: "you", via: "disk", removed: 2 });

    await journal.undo("bot-j", entries[0]!.id);
    expect(await readFile(main, "utf8")).toBe("# Memory\n- likes tea\n- works Mon-Fri\n");
    const created = (await journal.list("bot-j")).find((entry) => entry.kind === "created")!;
    await journal.undo("bot-j", created.id);
    await expect(readFile(memoryFilePath("bot-j", "clients.md"), "utf8")).rejects.toThrow();

    await journal.write("bot-j", "MEMORY.md", "# Memory\n- edited in the app\n");
    const latest = (await journal.list("bot-j"))[0]!;
    expect(latest).toMatchObject({ actor: "you", via: "app", kind: "edited" });
    expect((await journal.list("bot-j")).filter((entry) => entry.via === "undo")).toHaveLength(2);
  });

  it("logs finished turns of bot chats and searches chats and memory", async () => {
    const { turnEnded } = await import("../server/activity");
    const { MemoryJournal } = await import("../server/journal");
    const { listLogDays, recentLogEntries } = await import("../server/memory");
    const { searchChats } = await import("../server/tools/chats");
    const host = fakeHost([makeBot({ id: "bot-s", name: "Scout" })]);
    host.chatOf = async (agentId: string) => (agentId === "other-agent" ? null : { botId: "bot-s", title: "Invoices", routineId: null, labels: {} });
    const scheduler = { finished: async () => {} };
    const journal = new MemoryJournal();
    const agent = { id: newUuid(), workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/", title: null };

    // Since Paseo 0.13 the hook's own `timeline` is always empty; the turn is read back from the chat.
    const items = [
      { type: "user_message", text: "Send the Q3 invoices" },
      { type: "tool_call", name: "mcp__apps__GMAIL_SEND", callId: "1", status: "completed", detail: { type: "unknown", input: null, output: null }, error: null },
      { type: "assistant_message", text: "Sent the three Q3 invoices to Acme." },
    ];
    const refetched: unknown[] = [];
    let activeTurn = "t1";
    host.attach({
      agents: {
        ref: (id: string) => ({
          timeline: {
            refetch: async (options: unknown) => {
              refetched.push({ id, options });
              return { entries: items.map((item) => ({ turnId: activeTurn, item, timestamp: new Date().toISOString() })) };
            },
          },
        }),
      },
    } as never);
    const timeline = [] as never;
    activeTurn = "t1";
    await turnEnded(host, journal, scheduler, { agent, turnId: "t1", outcome: { kind: "completed" }, timeline });
    activeTurn = "t2";
    await turnEnded(host, journal, scheduler, { agent: { ...agent, id: "other-agent" }, turnId: "t2", outcome: { kind: "completed" }, timeline });
    activeTurn = "t3";
    await turnEnded(host, journal, scheduler, { agent, turnId: "t3", outcome: { kind: "canceled", reason: "stopped" }, timeline });
    expect(refetched).toEqual([
      { id: agent.id, options: { direction: "tail", projection: "projected", limit: 1, wholeTurns: true } },
      { id: agent.id, options: { direction: "tail", projection: "projected", limit: 1, wholeTurns: true } },
    ]);
    expect((await listLogDays("bot-s")).days).toEqual([{ day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), lines: 1 }]);
    const [entry] = await recentLogEntries("bot-s", 1);
    expect(entry).toMatchObject({ chat: "Invoices", text: "Sent the three Q3 invoices to Acme. [tools: apps/GMAIL_SEND]" });

    const current = newUuid();
    const past = { id: newUuid(), title: "Invoices", updatedAt: new Date().toISOString() };
    const entries = [
      { item: { type: "user_message", text: "Send the Q3 invoices" }, timestamp: new Date(Date.now() - 60_000).toISOString() },
      { item: { type: "assistant_message", text: "Sent the three Q3 invoices to Acme." }, timestamp: new Date().toISOString() },
    ];
    const listed: unknown[] = [];
    host.attach({
      agents: {
        list: async (options: unknown) => {
          listed.push(options);
          return { entries: [{ agent: { id: current, title: "Now", updatedAt: new Date().toISOString() } }, { agent: past }] };
        },
        ref: (id: string) => ({ timeline: { refetch: async () => ({ entries: id === past.id ? entries : [{ item: { type: "user_message", text: "q3 invoices again" }, timestamp: new Date().toISOString() }] }) } }),
      },
    } as never);
    const caller = { bot: makeBot({ id: "bot-s" }), agentId: current, host, relay: null as never };
    const found = await searchChats.run({ query: "q3 invoices" }, caller);
    expect(listed[0]).toMatchObject({ filter: { labels: { "paseo-bot-team.bot": "bot-s" }, includeArchived: true } });
    expect(found).toContain("Memory:\n- [memory/log/");
    expect(found).toContain(`chat "Invoices" (id: ${past.id}) · you] Sent the three [Q3] [invoices] to Acme.`);
    expect(found).toContain("· the user] Send the [Q3] [invoices]");
    expect(found).not.toContain("again");
    expect(await searchChats.run({ query: "unicorns" }, caller)).toBe("Nothing matched.");
    await expect(searchChats.run({}, caller)).rejects.toThrow("Give a few words");
  });

  it("relays a reply that @mentions another member along the chain and stops within its bound", async () => {
    const { turnEnded } = await import("../server/activity");
    const { MemoryJournal } = await import("../server/journal");
    const me = makeBot({ id: "bot-me", name: "Alice" });
    const tester = makeBot({ id: "bot-tester", name: "Tester" });
    const reviewer = makeBot({ id: "bot-review", name: "Reviewer" });
    const broadcaster = makeBot({ id: "bot-broadcast", name: "广播员" });
    const host = fakeHost([me, tester, reviewer, broadcaster]);
    const values = (await host.values())!;
    const threadMembers = [
      { botId: me.id, agentId: "agent-me" },
      { botId: tester.id, agentId: "agent-tester" },
      { botId: reviewer.id, agentId: "agent-review" },
      { botId: broadcaster.id, agentId: "agent-broadcast" },
    ];
    values.groupChats = [
      {
        id: "room-1",
        name: "Example Team",
        groupId: null,
        members: [me, tester, reviewer, broadcaster].map((bot) => ({ botId: bot.id })),
        threads: [{ id: "thread-1", title: "主话题", members: threadMembers, createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z" }],
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    ];
    host.chatOf = async (agentId: string) => {
      const member = threadMembers.find((entry) => entry.agentId === agentId);
      return member ? { botId: member.botId, title: "Example Team", routineId: null, labels: {} } : null;
    };
    const sent: { agentId: string; text: string; options: { messageId: string; activeTurnBehavior?: string } }[] = [];
    const notices: unknown[] = [];
    const deliveredPrompts = new Map<string, { text: string; messageId: string }>();
    const replies: Record<string, string> = { "agent-me": "@Tester 帮忙看下", "agent-tester": "@Reviewer 你来", "agent-review": "@Tester 再来一次", "agent-broadcast": "@everyone 集合" };
    let activeTurn = "turn-me";
    host.attach({
      agents: {
        ref: (id: string) => ({
          send: async (text: string, options: { messageId: string; activeTurnBehavior?: string }) => {
            sent.push({ agentId: id, text, options });
            deliveredPrompts.set(id, { text, messageId: options.messageId });
          },
          timeline: {
            refetch: async () => ({
              entries: [
                { turnId: activeTurn, item: { type: "user_message", text: deliveredPrompts.get(id)?.text ?? "开始", messageId: deliveredPrompts.get(id)?.messageId } },
                { turnId: activeTurn, item: { type: "assistant_message", text: replies[id] ?? "好" } },
              ],
            }),
            append: async (item: unknown) => { notices.push(item); },
          },
        }),
      },
    } as never);
    const journal = new MemoryJournal();
    const scheduler = { finished: async () => {} };
    const agent = (id: string) => ({ id, workspaceId: null, parentAgentId: null, provider: "codex", cwd: "/", title: null });

    const end = async (id: string, turnId: string) => {
      activeTurn = turnId;
      await turnEnded(host, journal, scheduler, { agent: agent(id), turnId, outcome: { kind: "completed" } });
    };
    await end("agent-me", "turn-me");
    await end("agent-tester", "turn-tester-1");
    await end("agent-review", "turn-review-1");
    await end("agent-tester", "turn-tester-2");
    await end("agent-review", "turn-review-2");
    await end("agent-broadcast", "turn-broadcast");

    expect(sent.map((item) => item.agentId)).toEqual(["agent-tester", "agent-review", "agent-tester", "agent-review"]);
    expect(sent[0]!.text).toContain("群成员「Alice」@ 了你");
    expect(sent[0]!.text).toContain("【群成员消息】");
    expect(sent[0]!.options.activeTurnBehavior).toBe("steer");
    expect(sent.every((item) => item.options.messageId.startsWith("bots-relay:v1:"))).toBe(true);
    expect(new Set(sent.map((item) => item.options.messageId)).size).toBe(4);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toEqual(expect.objectContaining({ kind: "group-relay-stop", data: expect.objectContaining({ reason: "returns" }) }));
  });

  it("starts a member that hasn't run in the topic yet when a reply @mentions it", async () => {
    const { turnEnded } = await import("../server/activity");
    const { startChat } = await import("../server/chats");
    const { MemoryJournal } = await import("../server/journal");
    const me = makeBot({ id: "bot-me", name: "Alice" });
    const tester = makeBot({ id: "bot-tester", name: "Tester" });
    const host = fakeHost([me, tester]);
    const values = (await host.values())!;
    values.groupChats = [
      {
        id: "room-1",
        name: "Example Team",
        groupId: null,
        members: [me, tester].map((bot) => ({ botId: bot.id })),
        threads: [{ id: "thread-1", title: "主话题", members: [{ botId: me.id, agentId: "agent-me" }, { botId: tester.id, agentId: null }], createdAt: "2026-12-02T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z" }],
        createdAt: "2026-12-02T00:00:00.000Z",
        updatedAt: "2026-12-02T00:00:00.000Z",
      },
    ];
    host.chatOf = async (agentId: string) => (agentId === "agent-me" ? { botId: me.id, title: "Example Team", routineId: null, labels: {} } : null);
    host.attach({
      agents: {
        ref: () => ({
          send: async () => {
            throw new Error("should not send to a member without a chat");
          },
          timeline: {
            refetch: async () => ({
              entries: [
                { turnId: "turn-start", item: { type: "user_message", text: "开始" } },
                { turnId: "turn-start", item: { type: "assistant_message", text: "@Tester 帮忙看下" } },
              ],
            }),
          },
        }),
      },
    } as never);
    vi.mocked(startChat).mockClear();

    await turnEnded(host, new MemoryJournal(), { finished: async () => {} }, { agent: { id: "agent-me", title: null }, turnId: "turn-start", outcome: { kind: "completed" } }, {} as never);

    expect(startChat).toHaveBeenCalledWith(host, expect.anything(), tester, expect.objectContaining({
      prompt: expect.stringContaining("群成员「Alice」@ 了你"),
      labels: { "paseo-bot-team.group": "room-1", "paseo-bot-team.group-thread": "thread-1" },
    }));
  });

  it("relays a task owner's mention through the task's source topic", async () => {
    const { turnEnded } = await import("../server/activity");
    const { createGroupTask } = await import("../server/group-tasks");
    const { GROUP_HANDOFF_METADATA } = await import("../shared/handoff");
    const { MemoryJournal } = await import("../server/journal");
    const worker = makeBot({ id: "bot-worker", name: "Worker" });
    const reviewer = makeBot({ id: "bot-reviewer", name: "Reviewer" });
    const host = fakeHost([worker, reviewer]);
    const values = (await host.values())!;
    const now = "2026-12-02T00:00:00.000Z";
    values.groupChats = [{ id: "room-task", name: "Team", groupId: null, members: [{ botId: worker.id }, { botId: reviewer.id }], threads: [{ id: "source", title: "Source", members: [{ botId: worker.id, agentId: "source-worker" }, { botId: reviewer.id, agentId: "source-reviewer" }], createdAt: now, updatedAt: now }], createdAt: now, updatedAt: now }];
    const task = await createGroupTask({ roomId: "room-task", title: "Prepare", assigneeBotId: worker.id, createdBy: "user", start: { requestKey: "request-task-relay", sourceThreadId: "source", sourceAgentId: "source-worker" } });
    const workerAgent = task.runs[0]!.agentId;
    host.chatOf = async () => ({ botId: worker.id, title: "Task", routineId: null, labels: {} });
    const sent: string[] = [];
    const metadata: unknown[] = [];
    host.attach({ agents: { ref: (id: string) => ({
      send: async (text: string) => { sent.push(id + ":" + text); },
      setMetadata: async (data: unknown) => { metadata.push(data); },
      timeline: { refetch: async () => ({ entries: [
        { turnId: "turn-1", item: { type: "user_message", text: "开始处理任务" } },
        { turnId: "turn-1", item: { type: "assistant_message", text: "@Reviewer please check" } },
      ] }) },
    }) } } as never);

    await turnEnded(host, new MemoryJournal(), { finished: async () => {} }, { agent: { id: workerAgent, title: null }, turnId: "turn-1", outcome: { kind: "completed" } }, {} as never);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("source-reviewer:");
    expect(metadata[0]).toEqual(expect.objectContaining({ [GROUP_HANDOFF_METADATA]: expect.stringContaining(workerAgent) }));
  });

  it("keeps routine and daily-log replies when the hook has no turn id, but never relays", async () => {
    const { turnEnded } = await import("../server/activity");
    const { MemoryJournal } = await import("../server/journal");
    const { recentLogEntries } = await import("../server/memory");
    const scout = makeBot({ id: "bot-fallback", name: "Scout" });
    const peer = makeBot({ id: "bot-fallback-peer", name: "Peer" });
    const host = fakeHost([scout, peer]);
    const values = (await host.values())!;
    const at = "2026-12-02T00:00:00.000Z";
    values.groupChats = [{
      id: "room-fallback", name: "Room", groupId: null,
      members: [{ botId: scout.id }, { botId: peer.id }],
      threads: [{ id: "thread-fallback", title: "Main", members: [{ botId: scout.id, agentId: "agent-fallback" }, { botId: peer.id, agentId: "agent-fallback-peer" }], createdAt: at, updatedAt: at }],
      createdAt: at, updatedAt: at,
    }];
    host.chatOf = async (agentId: string) => agentId === "agent-fallback"
      ? { botId: scout.id, title: "Routine chat", routineId: "routine-fallback", labels: {} }
      : null;
    const send = vi.fn(async () => {});
    host.attach({
      agents: {
        ref: (id: string) => ({
          send,
          timeline: { refetch: async () => ({ entries: [
            { item: { type: "user_message", text: "Run the report" } },
            { item: { type: "assistant_message", text: "Routine answer for the user." } },
          ] }) },
        }),
      },
    } as never);
    const finished = vi.fn(async () => {});
    await turnEnded(host, new MemoryJournal(), { finished }, { agent: { id: "agent-fallback", title: null }, turnId: null, outcome: { kind: "completed" } }, {} as never);
    expect(finished).toHaveBeenCalledWith("routine-fallback", "agent-fallback", { kind: "completed" }, "Routine answer for the user.", []);
    const [entry] = await recentLogEntries("bot-fallback", 1);
    expect(entry?.text).toContain("Routine answer for the user.");
    expect(send).not.toHaveBeenCalled();
  });
});

describe("turn end reading boundaries", () => {
  it("uses the tail-80 fallback only for a null turn id and keeps an unreadable exact turn unknown", async () => {
    const { turnEnded } = await import("../server/activity");
    const { MemoryJournal } = await import("../server/journal");
    const { recentLogEntries } = await import("../server/memory");
    const scout = makeBot({ id: "bot-unknown", name: "Scout" });
    const host = fakeHost([scout]);
    host.chatOf = async () => ({ botId: scout.id, title: "Routine chat", routineId: "routine-unknown", labels: {} });
    const calls: Array<{ id: string; options: unknown }> = [];
    let failTimeline = false;
    host.attach({
      agents: {
        ref: (id: string) => ({
          timeline: {
            refetch: async (options: unknown) => {
              calls.push({ id, options });
              if (failTimeline) throw new Error("timeline offline");
              return {
                entries: Array.from({ length: 80 }, (_, index) => ({
                  seqStart: index + 1,
                  item: index === 79
                    ? { type: "assistant_message", text: "Tail fallback answer." }
                    : { type: "user_message", text: `message ${index}` },
                })),
              };
            },
          },
        }),
      },
    } as never);
    const finished = vi.fn(async () => {});
    await turnEnded(host, new MemoryJournal(), { finished }, {
      agent: { id: "agent-unknown", title: null }, turnId: null, outcome: { kind: "completed" },
    }, {} as never);
    expect(calls).toEqual([{ id: "agent-unknown", options: { direction: "tail", projection: "projected", limit: 80 } }]);
    expect(finished).toHaveBeenCalledWith("routine-unknown", "agent-unknown", { kind: "completed" }, "Tail fallback answer.", []);
    const [fallback] = await recentLogEntries("bot-unknown", 1);
    expect(fallback?.text).toContain("Tail fallback answer.");

    calls.length = 0;
    failTimeline = true;
    finished.mockClear();
    await turnEnded(host, new MemoryJournal(), { finished }, {
      agent: { id: "agent-unknown", title: null }, turnId: "turn-missing", outcome: { kind: "completed" },
    }, {} as never);
    expect(calls).toEqual([{ id: "agent-unknown", options: { direction: "tail", projection: "projected", limit: 1, wholeTurns: true } }]);
    expect(finished).toHaveBeenCalledWith("routine-unknown", "agent-unknown", {
      kind: "failed",
      error: { message: expect.stringContaining("Couldn't read the reply") },
    }, "", []);
    const entries = await recentLogEntries("bot-unknown", 5);
    expect(entries.some((entry) => entry.text.includes("reply unavailable"))).toBe(true);
    expect(entries.filter((entry) => entry.text.includes("reply unavailable"))[0]?.text).not.toContain("Tail fallback answer.");
  });
});
