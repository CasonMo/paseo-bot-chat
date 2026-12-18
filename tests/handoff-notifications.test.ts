import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { HandoffNotifications } from "../server/handoff-notifications";
import { BOT_LABEL, GROUP_CHAT_LABEL } from "../shared/bot";
import { ASKED_BY_LABEL, ASKED_IN_LABEL, ASK_NOTIFY_LABEL, GROUP_HANDOFF_METADATA, HANDOFF_REQUEST_METADATA } from "../shared/handoff";
import { groupPrompt } from "../shared/group-chat";
import { fakeHost, makeBot } from "./helpers";

let temporary: string;
const previousHome = process.env.PASEO_HOME;
beforeAll(async () => {
  const root = process.env.HS_TEMP || join(homedir(), "Temp");
  await mkdir(root, { recursive: true });
  temporary = await mkdtemp(join(root, "bots-handoff-tests-"));
  process.env.PASEO_HOME = temporary;
});
afterAll(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome;
  await rm(temporary, { recursive: true, force: true });
});

async function noticeRecords(directory: string): Promise<Array<{ settled: boolean }>> {
  const names = (await readdir(directory).catch(() => [])).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(directory, name), "utf8")) as { settled: boolean }));
}

function fixture(directory: string) {
  const bots = [makeBot({ id: "lead", name: "Lead" }), makeBot({ id: "worker", name: "Worker" })];
  const host = fakeHost(bots);
  const agents: Record<string, { labels: Record<string, string>; archivedAt?: string; status?: string; pendingPermissions?: unknown[]; metadata?: Record<string, unknown> }> = {
    asking: { labels: { [BOT_LABEL]: "lead" } },
    working: { labels: { [BOT_LABEL]: "worker", [ASKED_BY_LABEL]: "lead", [ASKED_IN_LABEL]: "asking", [ASK_NOTIFY_LABEL]: "true" } },
  };
  const send = vi.fn(async (_id: string, _text: string, _options: unknown) => {});
  const setMetadata = vi.fn(async (_id: string, _patch: Record<string, unknown>) => {});
  const timeline = vi.fn(async () => ({ entries: [
    { seqEnd: 1, turnId: "old-turn", item: { type: "assistant_message", text: "Old answer, never quote this." } },
    { seqEnd: 2, turnId: "turn-1", item: { type: "assistant_message", text: "The worker finished its task." } },
  ] }));
  const refresh = vi.fn(async (id: string) => agents[id] ? { agent: { id, ...agents[id] } } : null);
  const paseo = { agents: { ref: (id: string) => ({
    refresh: () => refresh(id),
    setMetadata: (patch: Record<string, unknown>) => setMetadata(id, patch),
    send: (text: string, options: unknown) => send(id, text, options), timeline: { refetch: timeline },
  }) } } as never;
  host.attach(paseo);
  const notifications = new HandoffNotifications(host, directory);
  const event = { agent: { id: "working" }, turnId: "turn-1", outcome: { kind: "completed" as const } };
  return { bots, host, agents, refresh, send, setMetadata, timeline, paseo, notifications, event };
}

describe("delegation completion notifications", () => {
  it("wakes exactly the asking chat with a bounded turn-specific answer and stable receipt", async () => {
    const f = fixture(join(temporary, "completed"));
    await Promise.all([f.notifications.finished(f.event, f.paseo), f.notifications.finished(f.event, f.paseo)]);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send).toHaveBeenCalledWith("asking", expect.stringContaining("Worker finished (chat working)"), {
      sourceAgentId: "working", messageId: expect.stringMatching(/^bots-handoff-[a-f0-9]{64}$/), activeTurnBehavior: "steer",
    });
    expect(f.send.mock.calls[0]![1]).toContain("The worker finished its task.");
    expect(f.send.mock.calls[0]![1]).not.toContain("Old answer");
    await f.notifications.stop();
    const restarted = new HandoffNotifications(f.host, join(temporary, "completed"));
    await restarted.retry();
    await restarted.finished(f.event, f.paseo);
    expect(f.send).toHaveBeenCalledOnce();
    await restarted.stop();
  });

  it("replays the identical frozen payload after an ambiguous send error and restart", async () => {
    const directory = join(temporary, "retry");
    const f = fixture(directory);
    f.send.mockRejectedValueOnce(new Error("Connection lost after accepting the message"));
    await expect(f.notifications.finished(f.event, f.paseo)).rejects.toThrow("Connection lost");
    const original = f.send.mock.calls[0];
    await f.notifications.stop();
    f.timeline.mockResolvedValue({ entries: [
      { seqEnd: 2, turnId: "turn-1", item: { type: "assistant_message", text: "The worker finished its task." } },
      { seqEnd: 3, turnId: "turn-2", item: { type: "assistant_message", text: "Different later answer" } },
    ] });
    const restarted = new HandoffNotifications(f.host, directory);
    await restarted.retry();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[1]).toEqual(original);
    const files = await readdir(directory);
    expect(JSON.parse(await readFile(join(directory, files[0]!), "utf8")).settled).toBe(true);
    await restarted.stop();
  });

  it.each(["false", undefined])("does not notify opted-out or legacy chats (%s)", async (notify) => {
    const f = fixture(join(temporary, `opt-out-${notify}`));
    if (notify) f.agents.working!.labels[ASK_NOTIFY_LABEL] = notify;
    else delete f.agents.working!.labels[ASK_NOTIFY_LABEL];
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    expect(f.timeline).not.toHaveBeenCalled();
    await f.notifications.stop();
  });

  it.each(["foreign", "missing", "archived", "deleted-bot", "archived-bot", "archived-worker"])("never revives an unavailable or foreign requester: %s", async (kind) => {
    const f = fixture(join(temporary, kind));
    if (kind === "foreign") f.agents.asking!.labels[BOT_LABEL] = "stranger";
    if (kind === "missing") delete f.agents.asking;
    if (kind === "archived") f.agents.asking!.archivedAt = "2026-01-01";
    if (kind === "deleted-bot") f.bots.shift();
    if (kind === "archived-bot") f.bots[0]!.archived = true;
    if (kind === "archived-worker") f.agents.working!.archivedAt = "2026-01-01";
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    await f.notifications.stop();
  });

  it("reports failure and cancellation, but never presents a stale turn as the answer", async () => {
    const f = fixture(join(temporary, "outcomes"));
    await f.notifications.finished({ ...f.event, turnId: "turn-failed", outcome: { kind: "failed", error: { message: "Provider disconnected" } } }, f.paseo);
    await f.notifications.finished({ ...f.event, turnId: "turn-canceled", outcome: { kind: "canceled", reason: "user" } }, f.paseo);
    expect(f.send.mock.calls[0]![1]).toContain("stopped with an error: Provider disconnected");
    expect(f.send.mock.calls[1]![1]).toContain("was stopped before completing the request");
    for (const [, text] of f.send.mock.calls) expect(text).not.toContain("The worker finished its task.");
    await f.notifications.stop();
  });

  it.each(["throw", "error"] as const)("keeps a private handoff retryable when the timeline read fails (%s)", async (mode) => {
    const directory = join(temporary, `timeline-failed-${mode}`);
    const f = fixture(directory);
    if (mode === "throw") f.timeline.mockRejectedValue(new Error("timeline unavailable"));
    else f.timeline.mockResolvedValue({ entries: [], error: "timeline unavailable" } as never);
    await expect(f.notifications.finished(f.event, f.paseo)).rejects.toThrow(/Couldn't read/);
    expect(f.send).not.toHaveBeenCalled();
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(true);
    await f.notifications.stop();

    f.timeline.mockResolvedValue({ entries: [{ seqEnd: 2, turnId: "turn-1", item: { type: "assistant_message", text: "The worker finished its task." } }] });
    const restarted = new HandoffNotifications(f.host, directory);
    await restarted.retry();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![1]).toContain("The worker finished its task.");
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(false);
    await restarted.stop();
  });

  it("marks a null-turn private handoff as unattributed without reading a newer turn", async () => {
    const directory = join(temporary, "null-turn-unknown");
    const f = fixture(directory);
    await f.notifications.finished({ ...f.event, turnId: null }, f.paseo);
    expect(f.timeline).toHaveBeenCalledTimes(1);
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![1]).toContain("uncertain");
    expect(f.send.mock.calls[0]![1]).toContain("did not report a turn id");
    expect(f.send.mock.calls[0]![1]).toContain("Use check_chat");
    expect(f.send.mock.calls[0]![1]).not.toContain("The worker finished its task.");

    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(false);
    await f.notifications.stop();

    const failed = fixture(join(temporary, "null-turn-failed-event"));
    await failed.notifications.finished({ ...failed.event, turnId: null, outcome: { kind: "failed", error: { message: "boom" } } }, failed.paseo);
    expect(failed.timeline).not.toHaveBeenCalled();
    expect(failed.send).toHaveBeenCalledOnce();
    expect(failed.send.mock.calls[0]![1]).toContain("stopped with an error: boom");
    expect(failed.send.mock.calls[0]![1]).not.toContain("The worker finished its task.");
    await failed.notifications.stop();
  });

  it("keeps a null-turn private handoff capture retryable when the latest timeline read fails", async () => {
    const directory = join(temporary, "null-turn-read-failed");
    const f = fixture(directory);
    f.timeline.mockRejectedValueOnce(new Error("timeline unavailable"));
    await expect(f.notifications.finished({ ...f.event, turnId: null }, f.paseo)).rejects.toThrow(/Couldn't read the latest turn/);
    expect(f.send).not.toHaveBeenCalled();
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(true);
    await f.notifications.stop();
    const restarted = new HandoffNotifications(f.host, directory);
    await restarted.retry();
    expect(f.send).toHaveBeenCalledOnce();
    expect(f.send.mock.calls[0]![1]).toContain("uncertain");
    expect(f.send.mock.calls[0]![1]).not.toContain("The worker finished its task.");
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(false);
    await restarted.stop();
  });

  it("gives consecutive null-turn private completions distinct persisted occurrence identities", async () => {
    const directory = join(temporary, "null-turn-occurrences");
    const f = fixture(directory);
    await f.notifications.finished({ ...f.event, turnId: null }, f.paseo);
    await f.notifications.finished({ ...f.event, turnId: null }, f.paseo);
    expect(f.send).toHaveBeenCalledTimes(2);
    const firstOptions = f.send.mock.calls[0]![2] as { messageId: string };
    const secondOptions = f.send.mock.calls[1]![2] as { messageId: string };
    expect(firstOptions.messageId).not.toBe(secondOptions.messageId);
    for (const call of f.send.mock.calls) {
      expect(call[1]).toContain("uncertain");
      expect(call[1]).not.toContain("The worker finished its task.");
    }
    await f.notifications.stop();

    const mixed = fixture(join(temporary, "null-turn-outcomes"));
    await mixed.notifications.finished({ ...mixed.event, turnId: null, outcome: { kind: "completed" } }, mixed.paseo);
    await mixed.notifications.finished({ ...mixed.event, turnId: null, outcome: { kind: "failed", error: { message: "boom" } } }, mixed.paseo);
    await mixed.notifications.finished({ ...mixed.event, turnId: null, outcome: { kind: "canceled", reason: "user" } }, mixed.paseo);
    expect(mixed.send).toHaveBeenCalledTimes(3);
    expect(new Set(mixed.send.mock.calls.map((call) => (call[2] as { messageId: string }).messageId)).size).toBe(3);
    expect(mixed.send.mock.calls[0]![1]).toContain("uncertain");
    expect(mixed.send.mock.calls[1]![1]).toContain("stopped with an error: boom");
    expect(mixed.send.mock.calls[2]![1]).toContain("was stopped before completing the request");
    await mixed.notifications.stop();
  });

  it("persists the null-turn occurrence id and replays one capture idempotently", async () => {
    const directory = join(temporary, "null-turn-replay");
    const f = fixture(directory);
    f.timeline.mockRejectedValueOnce(new Error("timeline unavailable"));
    await expect(f.notifications.finished({ ...f.event, turnId: null }, f.paseo)).rejects.toThrow(/Couldn't read the latest turn/);
    const captureName = (await readdir(directory)).find((name) => name.startsWith("capture-"))!;
    const capture = JSON.parse(await readFile(join(directory, captureName), "utf8")) as { occurrenceId?: string };
    expect(capture.occurrenceId).toEqual(expect.any(String));
    await f.notifications.stop();

    const restarted = new HandoffNotifications(f.host, directory);
    await restarted.retry();
    await restarted.retry();
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0]![1]).toContain("uncertain");
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(false);
    await restarted.stop();
  });

  it("does not send a second receipt when a legacy non-null-turn private capture replays against its settled notice", async () => {
    const directory = join(temporary, "legacy-turn-receipt");
    const f = fixture(directory);
    const oldId = createHash("sha256").update(JSON.stringify(["working", "turn-1"])).digest("hex");
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, `${oldId}.json`), JSON.stringify({
      id: oldId, targetId: "working", targetBotId: "worker",
      requesterId: "asking", requesterBotId: "lead",
      text: "旧版已完成回执", createdAt: Date.now(), settled: true,
    }));
    f.timeline.mockRejectedValueOnce(new Error("timeline unavailable"));
    await expect(f.notifications.finished(f.event, f.paseo)).rejects.toThrow(/Couldn't read/);
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(true);
    await f.notifications.stop();

    const restarted = new HandoffNotifications(f.host, directory);
    await restarted.retry();
    await restarted.retry();
    expect(f.send).not.toHaveBeenCalled();
    const files = await readdir(directory);
    expect(files).toContain(`${oldId}.json`);
    expect(files.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))).toEqual([`${oldId}.json`]);
    expect(files.some((name) => name.startsWith("capture-"))).toBe(false);
    await restarted.stop();
  });

  it("keeps a completion notice unsettled when requester or target refresh is null", async () => {
    const requesterDirectory = join(temporary, "deliver-null-requester");
    const f = fixture(requesterDirectory);
    const requester = f.agents.asking!;
    delete f.agents.asking;
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    expect((await noticeRecords(requesterDirectory))[0]?.settled).toBe(false);
    f.agents.asking = requester;
    await f.notifications.retry();
    expect(f.send).toHaveBeenCalledOnce();
    expect((await noticeRecords(requesterDirectory))[0]?.settled).toBe(true);
    await f.notifications.stop();

    const targetDirectory = join(temporary, "deliver-null-target");
    const g = fixture(targetDirectory);
    g.send.mockRejectedValueOnce(new Error("offline"));
    await expect(g.notifications.finished(g.event, g.paseo)).rejects.toThrow("offline");
    const target = g.agents.working!;
    delete g.agents.working;
    g.send.mockClear();
    await g.notifications.retry();
    expect(g.send).not.toHaveBeenCalled();
    expect((await noticeRecords(targetDirectory))[0]?.settled).toBe(false);
    g.agents.working = target;
    await g.notifications.retry();
    expect(g.send).toHaveBeenCalledOnce();
    expect((await noticeRecords(targetDirectory))[0]?.settled).toBe(true);
    await g.notifications.stop();
  });

  it("bounds large replies and isolates malformed receipts without following symlinks", async () => {
    const directory = join(temporary, "bounded");
    const f = fixture(directory);
    f.timeline.mockResolvedValue({ entries: [{ seqEnd: 2, turnId: "turn-1", item: { type: "assistant_message", text: "a".repeat(30_000) } }] });
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send.mock.calls[0]![1].length).toBeLessThan(7000);
    expect(f.send.mock.calls[0]![1]).toContain("Reply shortened");
    const outside = join(temporary, "outside.json");
    await writeFile(outside, "must not be read or replaced");
    await symlink(outside, join(directory, `${"a".repeat(64)}.json`));
    await writeFile(join(directory, `${"b".repeat(64)}.json`), "invalid");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await f.notifications.retry();
    expect(log).toHaveBeenCalledTimes(2);
    expect(await readFile(outside, "utf8")).toBe("must not be read or replaced");
    log.mockRestore();
    await f.notifications.stop();
  });

  it("does not send after disposal", async () => {
    const f = fixture(join(temporary, "stopped"));
    await f.notifications.stop();
    await f.notifications.finished(f.event, f.paseo);
    await f.notifications.retry();
    expect(f.send).not.toHaveBeenCalled();
  });

  it("rechecks ownership before retrying a pending completion", async () => {
    const f = fixture(join(temporary, "revoked"));
    f.send.mockRejectedValueOnce(new Error("offline"));
    await expect(f.notifications.finished(f.event, f.paseo)).rejects.toThrow("offline");
    f.agents.asking!.labels[BOT_LABEL] = "different-bot";
    await f.notifications.retry();
    expect(f.send).toHaveBeenCalledOnce();
    await f.notifications.stop();
  });

  it("retains a pending completion while settings are unavailable", async () => {
    const f = fixture(join(temporary, "settings-unavailable"));
    const read = vi.spyOn(f.host.settings, "read");
    read.mockResolvedValue({ status: "invalid", issues: [] } as never);
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    read.mockRestore();
    await f.notifications.retry();
    expect(f.send).toHaveBeenCalledOnce();
    await f.notifications.stop();
  });

  it.each(["running", "initializing", "permission"])("waits for an idle requester without interrupting %s", async (status) => {
    const f = fixture(join(temporary, `busy-${status}`));
    f.agents.asking!.status = status === "permission" ? "idle" : status;
    f.agents.asking!.pendingPermissions = status === "permission" ? [{}] : [];
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    f.agents.asking!.status = "idle";
    f.agents.asking!.pendingPermissions = [];
    await f.notifications.retry();
    expect(f.send).toHaveBeenCalledOnce();
    await f.notifications.stop();
  });

  it.each(["refresh", "settings"])("recovers a pre-receipt %s failure after a plugin reload", async (failure) => {
    const directory = join(temporary, `capture-${failure}`);
    const f = fixture(directory);
    const read = vi.spyOn(f.host.settings, "read");
    if (failure === "refresh") f.refresh.mockRejectedValueOnce(new Error("offline"));
    else read.mockRejectedValueOnce(new Error("offline"));
    await expect(f.notifications.finished(f.event, f.paseo)).rejects.toThrow("offline");
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(true);
    await f.notifications.stop();
    read.mockRestore();
    const restarted = new HandoffNotifications(f.host, directory);
    await restarted.retry();
    expect(f.send).toHaveBeenCalledOnce();
    expect((await readdir(directory)).some((name) => name.startsWith("capture-"))).toBe(false);
    await restarted.stop();
  });

  it("notifies each completed turn once, even when a chat has several turns", async () => {
    const f = fixture(join(temporary, "multi-turn"));
    f.timeline.mockResolvedValue({ entries: [
      { seqEnd: 1, turnId: "turn-1", item: { type: "assistant_message", text: "First answer." } },
      { seqEnd: 2, turnId: "turn-2", item: { type: "assistant_message", text: "Second answer." } },
    ] });
    await f.notifications.finished(f.event, f.paseo);
    await f.notifications.finished({ ...f.event, turnId: "turn-2" }, f.paseo);
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[0]![2]).not.toEqual(f.send.mock.calls[1]![2]);
    await f.notifications.stop();
  });

  it("routes a continued conversation to its new requesting chat", async () => {
    const f = fixture(join(temporary, "continued"));
    f.agents.second = { labels: { [BOT_LABEL]: "lead" } };
    f.agents.working!.metadata = { [HANDOFF_REQUEST_METADATA]: { requesterBotId: "lead", requesterAgentId: "second", notify: true } };
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).toHaveBeenCalledWith("second", expect.any(String), expect.anything());
    await f.notifications.stop();
  });

  it("wakes the asking room member after a room handoff finishes", async () => {
    const f = fixture(join(temporary, "group-handoff"));
    const at = "2026-12-05T00:00:00Z";
    // Older room agents have the room label but no thread label; the room/thread members are authoritative.
    f.agents.working!.labels = { [BOT_LABEL]: "worker", [GROUP_CHAT_LABEL]: "room-1" };
    f.agents.working!.metadata = {
      [GROUP_HANDOFF_METADATA]: JSON.stringify({ requesterBotId: "lead", requesterAgentId: "asking", groupId: "room-1", threadId: "thread-1", request: "review" }),
    };
    (await f.host.values())!.groupChats = [{
      id: "room-1",
      name: "Room",
      groupId: null,
      members: [{ botId: "lead" }, { botId: "worker" }],
      threads: [{ id: "thread-1", title: "Topic", members: [{ botId: "lead", agentId: "asking" }, { botId: "worker", agentId: "working" }], createdAt: at, updatedAt: at }],
      createdAt: at,
      updatedAt: at,
    }];
    const room = (await f.host.values())!.groupChats![0]!;
    f.timeline.mockResolvedValue({ entries: [
      {
        seqEnd: 2, turnId: "turn-1",
        item: { type: "user_message", text: groupPrompt({ chat: room, self: f.bots[1]!, bots: f.bots, history: [], text: "review", peer: "Lead" }) },
      },
      { seqEnd: 3, turnId: "turn-1", item: { type: "assistant_message", text: "The worker finished its task." } },
    ] });
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).toHaveBeenCalledWith("asking", expect.stringContaining("群成员「Worker」"), {
      sourceAgentId: "working", messageId: expect.stringMatching(/^bots-relay:v1:/), activeTurnBehavior: "steer",
    });
    expect(f.send.mock.calls[0]![1]).toContain("Worker finished");
    expect(f.setMetadata).toHaveBeenCalledWith("working", { [GROUP_HANDOFF_METADATA]: null });
    await f.notifications.stop();
  });

  it("uses the ended turn's captured requester instead of newer mutable metadata", async () => {
    const f = fixture(join(temporary, "captured-requester"));
    f.agents.second = { labels: { [BOT_LABEL]: "lead" } };
    const request = { requesterBotId: "lead", requesterAgentId: "second", notify: true };
    f.agents.working!.metadata = { [HANDOFF_REQUEST_METADATA]: { ...request, requesterAgentId: "asking", notify: false } };
    await f.notifications.finished({ ...f.event, agent: { id: "working", metadata: { [HANDOFF_REQUEST_METADATA]: request } } }, f.paseo);
    expect(f.send).toHaveBeenCalledWith("second", expect.any(String), expect.anything());
    await f.notifications.stop();
  });

  it.each([false, true])("applies each follow-up's notify override (%s) to the initial label", async (notify) => {
    const f = fixture(join(temporary, `continued-notify-${notify}`));
    f.agents.working!.labels[ASK_NOTIFY_LABEL] = String(!notify);
    f.agents.working!.metadata = { [HANDOFF_REQUEST_METADATA]: { requesterBotId: "lead", requesterAgentId: "asking", notify } };
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).toHaveBeenCalledTimes(notify ? 1 : 0);
    await f.notifications.stop();
  });

  it("fails closed for metadata pointing at another bot's requester", async () => {
    const f = fixture(join(temporary, "foreign-metadata"));
    f.agents.working!.metadata = { [HANDOFF_REQUEST_METADATA]: { requesterBotId: "someone-else", requesterAgentId: "asking", notify: true } };
    await f.notifications.finished(f.event, f.paseo);
    expect(f.send).not.toHaveBeenCalled();
    await f.notifications.stop();
  });

  it("preserves captured continuation routing across a failed refresh and plugin reload", async () => {
    const directory = join(temporary, "continued-reload");
    const f = fixture(directory);
    f.agents.second = { labels: { [BOT_LABEL]: "lead" } };
    f.refresh.mockRejectedValueOnce(new Error("offline"));
    await expect(f.notifications.finished({ ...f.event, agent: { id: "working", metadata: {
      [HANDOFF_REQUEST_METADATA]: { requesterBotId: "lead", requesterAgentId: "second", notify: true },
    } } }, f.paseo)).rejects.toThrow("offline");
    await f.notifications.stop();
    const restarted = new HandoffNotifications(f.host, directory);
    await restarted.retry();
    expect(f.send).toHaveBeenCalledWith("second", expect.any(String), expect.anything());
    await restarted.stop();
  });
});
