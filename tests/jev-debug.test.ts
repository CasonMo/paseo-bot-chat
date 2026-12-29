import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotsHost } from "../server/host";
import { setLocale } from "../server/i18n";
import {
  confirmJevDebug,
  jevDebugEnabled,
  routeWithJev,
  saveJevKey,
  setJevDebug,
  setJevMode,
  watchJevDebug,
} from "../server/jev";
import {
  clearJevDebug,
  confirmJevDebugRecord,
  currentJevDebugEpoch,
  escapeJevDebugMarkdown,
  getJevDebugCardDetails,
  getJevDebugRecord,
  listJevDebugDecisions,
  newJevDebugTraceId,
  recordJevDebugDecision,
} from "../server/jev-debug";
import type { Bot, BotSettingsValues, GroupChat } from "../shared/bot";
import {
  JEV_DEBUG_MAX_RECORDS,
  JEV_DEBUG_TTL_MS,
  jevDebugConfirmRpc,
  jevRouteRpc,
} from "../shared/room-routing";
import { makeBot, NOW } from "./helpers";

const KEY = "ts_test_key_123456";
const LOCAL_URL = "http://127.0.0.1:3425/v1";
const MODEL = "typesafe/jev_custom-1";
let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-jev-debug-"));
  process.env.PASEO_HOME = home;
  clearJevDebug();
});

afterEach(async () => {
  setLocale("en");
  vi.restoreAllMocks();
  clearJevDebug();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const settingsPath = () => join(home, "plugin-data", "paseo-bot-chat", "jev.json");

async function writeStored(value: unknown): Promise<void> {
  await mkdir(dirname(settingsPath()), { recursive: true });
  await writeFile(settingsPath(), JSON.stringify(value), "utf8");
}

function valuesFor(bots: Bot[], roomMembers?: string[], threadMembers?: string[]): BotSettingsValues {
  const members = roomMembers ?? bots.map((bot) => bot.id);
  const threadMembersList = threadMembers ?? members;
  const thread = {
    id: "thread-1",
    title: "Main",
    members: threadMembersList.map((botId) => ({ botId, agentId: null })),
    createdAt: NOW,
    updatedAt: NOW,
  };
  const room: GroupChat = {
    id: "room-1",
    name: "Example room",
    groupId: null,
    members: members.map((botId) => ({ botId })),
    threads: [thread],
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { bots, history: [], groupChats: [room] };
}

function defaultBots(): Bot[] {
  return [
    makeBot({ id: "bot-1", name: "Alice", title: "Reviewer", description: "Reviews code" }),
    makeBot({ id: "bot-2", name: "Bobby", title: "Tester", description: "Runs tests" }),
    makeBot({ id: "bot-3", name: "Helper_Bot", title: "", description: "" }),
  ];
}

function hostFor(values: BotSettingsValues, localServerId: string | null = null): BotsHost {
  return {
    values: async () => values,
    localServerId: async () => localServerId,
  } as unknown as BotsHost;
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function answer(choice: string, confidence: number): Response {
  return okResponse({ answers: { route: { type: "choice", choice, confidence } } });
}

const routeInput = { roomId: "room-1", threadId: "thread-1", text: "帮我看下发布" };

async function enableDebug(baseUrl = LOCAL_URL, model = MODEL): Promise<void> {
  await saveJevKey({ apiKey: KEY, baseUrl, model });
  await setJevMode("jev");
  await setJevDebug(true);
}

describe("Jev debug switch and storage", () => {
  it("defaults off for legacy files and persists the flag without touching other settings", async () => {
    await writeStored({ apiKey: KEY, baseUrl: LOCAL_URL, model: MODEL, mode: "jev" });
    const before = await readFile(settingsPath(), "utf8");
    expect(await jevDebugEnabled()).toBe(false);
    expect(JSON.parse(before)).not.toHaveProperty("debug");
    expect(await readFile(settingsPath(), "utf8")).toBe(before);

    await setJevDebug(true);
    expect(await jevDebugEnabled()).toBe(true);
    expect((await stat(settingsPath())).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(settingsPath(), "utf8"))).toEqual({
      apiKey: KEY, baseUrl: LOCAL_URL, model: MODEL, mode: "jev", debug: true,
    });

    await saveJevKey({ apiKey: "", baseUrl: LOCAL_URL, model: "provider/next" });
    expect(await jevDebugEnabled()).toBe(true);
    await setJevMode("admin");
    expect(await jevDebugEnabled()).toBe(true);
    const status = await (await import("../server/jev")).jevStatus();
    expect(status).toEqual({ configured: true, baseUrl: LOCAL_URL, model: "provider/next", mode: "admin", debug: true });
    await (await import("../server/jev")).removeJevKey();
    expect(await jevDebugEnabled()).toBe(true);
    await setJevDebug(false);
    expect(await jevDebugEnabled()).toBe(false);
  });

  it("fails the switch on damaged settings without overwriting the file", async () => {
    await mkdir(dirname(settingsPath()), { recursive: true });
    await writeFile(settingsPath(), "{broken", "utf8");
    await expect(setJevDebug(true)).rejects.toThrow("Couldn't update the Jev settings.");
    expect(await readFile(settingsPath(), "utf8")).toBe("{broken");
    expect(await jevDebugEnabled()).toBe(false);
  });

  it("does not advance the routing generation, so an in-flight route still succeeds when debug toggles", async () => {
    await enableDebug();
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
    const values = valuesFor(defaultBots());
    const host = {
      values: async () => { entered(); await gate; return values; },
      localServerId: async () => null,
    } as unknown as BotsHost;
    const fetchImpl = vi.fn(async () => answer("option_2", 0.95));
    const pending = routeWithJev(host, routeInput, fetchImpl);
    await enteredPromise;
    await setJevDebug(false);
    await setJevDebug(true);
    release();
    const result = await pending;
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, botId: "bot-2", confidence: 0.95 });
    expect(listJevDebugDecisions("room-1", "thread-1")).toEqual([]);
  });

  it("captures the debug epoch before async work so a close-and-reopen during host.values cannot revive an old request", async () => {
    await enableDebug();
    const values = valuesFor(defaultBots());
    let calls = 0;
    const host = {
      values: async () => {
        calls += 1;
        if (calls === 1) {
          await setJevDebug(false);
          await setJevDebug(true);
        }
        return values;
      },
      localServerId: async () => null,
    } as unknown as BotsHost;
    const fetchImpl = vi.fn(async () => answer("option_2", 0.95));
    const result = await routeWithJev(host, routeInput, fetchImpl);
    expect(result).toEqual({ ok: true, botId: "bot-2", confidence: 0.95 });
    expect(result).not.toHaveProperty("traceId");
    expect(listJevDebugDecisions("room-1", "thread-1")).toEqual([]);
  });

  it("does not record or probe debug when routing is off, named, task, follow-up, empty or single-candidate", async () => {
    const values = valuesFor(defaultBots());
    const host = hostFor(values);
    const fetchSpy = vi.fn(async () => answer("option_2", 0.95));
    await saveJevKey({ apiKey: KEY, baseUrl: LOCAL_URL, model: MODEL });
    await setJevDebug(true);
    expect(await routeWithJev(host, routeInput, fetchSpy)).toEqual({ ok: false, reason: "not-enabled" });
    await setJevMode("jev");
    for (const input of [
      { ...routeInput, text: "@Alice 帮我看下" },
      { ...routeInput, text: "@everyone 帮我看下" },
      { ...routeInput, text: "再跑一次" },
      { ...routeInput, text: "   " },
    ]) {
      const result = await routeWithJev(host, input, fetchSpy);
      expect(result).toEqual({ ok: false, reason: expect.any(String) });
      expect(result).not.toHaveProperty("traceId");
    }
    const single = valuesFor([defaultBots()[0]!]);
    const singleResult = await routeWithJev(hostFor(single), routeInput, fetchSpy);
    expect(singleResult).toEqual({ ok: false, reason: "single-candidate" });
    expect(singleResult).not.toHaveProperty("traceId");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(listJevDebugDecisions("room-1", "thread-1")).toEqual([]);
  });
});

describe("Jev debug decisions and confirmation", () => {
  it("records safe candidates, selected option, confidence, model and elapsed time for a real pick", async () => {
    await enableDebug();
    const values = valuesFor(defaultBots());
    const host = hostFor(values);
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { questions: { route: { criteria: Record<string, string> } } };
      expect(Object.keys(body.questions.route.criteria).sort()).toEqual(["cannot_route", "option_1", "option_2", "option_3"]);
      return answer("option_2", 0.95);
    });
    const result = await routeWithJev(host, routeInput, fetchImpl);
    expect(result).toMatchObject({ ok: true, botId: "bot-2", confidence: 0.95 });
    expect(result.traceId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(getJevDebugRecord(result.traceId!)).not.toBeNull();
    expect(listJevDebugDecisions("room-1", "thread-1")).toEqual([]);

    expect(await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1",
      clientMessageId: "client-1", recipientBotId: "bot-2",
    })).toMatchObject({ ok: true, created: true });
    const decisions = listJevDebugDecisions("room-1", "thread-1");
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      clientMessageId: "client-1",
      selected: "option_2",
      confidence: 0.95,
      model: MODEL,
      recipientName: "Bobby",
      fallback: false,
      fallbackReason: null,
    });
    expect(decisions[0]!.candidates).toEqual([
      { option: "option_1", name: "Alice", dutyConfigured: true },
      { option: "option_2", name: "Bobby", dutyConfigured: true },
      { option: "option_3", name: "Helper_Bot", dutyConfigured: false },
    ]);
    expect(decisions[0]!.elapsedMs).toBeGreaterThanOrEqual(0);
    const safe = JSON.stringify(decisions[0]);
    expect(safe).not.toContain(KEY);
    expect(safe).not.toContain(LOCAL_URL);
    expect(safe).not.toContain("帮我看下发布");
    expect(safe).not.toContain("bot-2");
  });

  it("covers real fallbacks: owner pick, cannot_route, low confidence, invalid, timeout, HTTP, unknown choice and target unavailable", async () => {
    await enableDebug();
    const host = hostFor(valuesFor(defaultBots()));
    const cases: {
      name: string;
      response: () => Response | Promise<Response>;
      pick: string;
      expect: { ok: boolean; reason?: string };
      selected: string | null;
      confidence: number | null;
      fallbackReason: string | null;
    }[] = [
      { name: "owner hit", response: () => answer("option_1", 0.95), pick: "bot-1", expect: { ok: true }, selected: "option_1", confidence: 0.95, fallbackReason: null },
      { name: "cannot_route", response: () => answer("cannot_route", 0.9), pick: "bot-1", expect: { ok: false, reason: "fallback" }, selected: "cannot_route", confidence: 0.9, fallbackReason: "cannot_route" },
      { name: "low confidence", response: () => answer("option_2", 0.2), pick: "bot-1", expect: { ok: false, reason: "low-confidence" }, selected: "option_2", confidence: 0.2, fallbackReason: "low-confidence" },
      { name: "invalid JSON shape", response: () => okResponse({}), pick: "bot-1", expect: { ok: false, reason: "invalid" }, selected: null, confidence: null, fallbackReason: "invalid" },
      { name: "unknown option", response: () => answer("option_9", 0.9), pick: "bot-1", expect: { ok: false, reason: "unknown-choice" }, selected: null, confidence: 0.9, fallbackReason: "invalid" },
      { name: "timeout", response: () => { throw Object.assign(new Error("slow"), { name: "TimeoutError" }); }, pick: "bot-1", expect: { ok: false, reason: "timeout" }, selected: null, confidence: null, fallbackReason: "timeout" },
      { name: "http failure", response: () => new Response("no", { status: 500 }), pick: "bot-1", expect: { ok: false, reason: "http" }, selected: null, confidence: null, fallbackReason: "failure" },
    ];
    for (const entry of cases) {
      clearJevDebug();
      const result = await routeWithJev(host, routeInput, vi.fn(async () => entry.response()));
      expect(result, entry.name).toMatchObject(entry.expect);
      expect(result.traceId, entry.name).toBeTruthy();
      await confirmJevDebug(host, {
        traceId: result.traceId!, roomId: "room-1", threadId: "thread-1",
        clientMessageId: `msg-${entry.name}`, recipientBotId: entry.pick,
      });
      const decision = listJevDebugDecisions("room-1", "thread-1")[0]!;
      expect(decision.selected, entry.name).toBe(entry.selected);
      expect(decision.confidence, entry.name).toBe(entry.confidence);
      expect(decision.fallbackReason, entry.name).toBe(entry.fallbackReason);
      expect(decision.fallback, entry.name).toBe(entry.fallbackReason !== null);
      expect(decision.recipientName, entry.name).toBe(entry.pick === "bot-1" ? "Alice" : "Bobby");
    }

    clearJevDebug();
    const shrinkingHost = hostFor(valuesFor(defaultBots()));
    const unavailable = await routeWithJev(shrinkingHost, routeInput, vi.fn(async () => {
      shrinkingHost.values = async () => valuesFor(defaultBots().filter((bot) => bot.id !== "bot-2"));
      return answer("option_2", 0.95);
    }));
    expect(unavailable).toEqual({ ok: false, reason: "target-unavailable", traceId: expect.any(String) });
    await confirmJevDebug(shrinkingHost, {
      traceId: unavailable.traceId!, roomId: "room-1", threadId: "thread-1",
      clientMessageId: "msg-target-unavailable", recipientBotId: "bot-1",
    });
    const unavailableDecision = listJevDebugDecisions("room-1", "thread-1")[0]!;
    expect(unavailableDecision).toMatchObject({
      selected: "option_2", confidence: 0.95, fallback: true, fallbackReason: "target-unavailable", recipientName: "Alice",
    });
  });

  it("only confirms the valid pick or the original owner for the current room topic", async () => {
    await enableDebug();
    const host = hostFor(valuesFor(defaultBots()));
    const result = await routeWithJev(host, routeInput, vi.fn(async () => answer("option_2", 0.95)));
    const base = { traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "client-owner" };
    expect((await confirmJevDebug(host, { ...base, recipientBotId: "bot-3" })).ok).toBe(false);
    expect((await confirmJevDebug(host, { ...base, roomId: "room-other", recipientBotId: "bot-2" })).ok).toBe(false);
    expect((await confirmJevDebug(host, { ...base, threadId: "thread-other", recipientBotId: "bot-2" })).ok).toBe(false);
    expect((await confirmJevDebug(host, { ...base, recipientBotId: "bot-2" }))).toMatchObject({ ok: true, created: true });
    expect((await confirmJevDebug(host, { ...base, recipientBotId: "bot-2" }))).toMatchObject({ ok: true, created: false });
    expect((await confirmJevDebug(host, { ...base, clientMessageId: "client-other", recipientBotId: "bot-2" })).ok).toBe(false);

    clearJevDebug();
    const fallback = await routeWithJev(host, routeInput, vi.fn(async () => answer("cannot_route", 0.9)));
    const fallbackBase = { traceId: fallback.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "client-fallback" };
    expect((await confirmJevDebug(host, { ...fallbackBase, recipientBotId: "bot-2" })).ok).toBe(false);
    expect((await confirmJevDebug(host, { ...fallbackBase, recipientBotId: "bot-1" })).ok).toBe(true);

    clearJevDebug();
    const removedHost = hostFor(valuesFor(defaultBots()));
    const picked = await routeWithJev(removedHost, routeInput, vi.fn(async () => answer("option_2", 0.95)));
    const shrunk = valuesFor(defaultBots(), ["bot-1", "bot-3"]);
    expect((await confirmJevDebug(hostFor(shrunk), {
      traceId: picked.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "client-removed", recipientBotId: "bot-2",
    })).ok).toBe(false);
  });

  it("accepts a local member on this host and rejects an archived owner", async () => {
    await enableDebug();
    const bots = defaultBots();
    bots[2] = { ...bots[2]!, hostId: "this-host" };
    const values = valuesFor(bots);
    const host = hostFor(values, "this-host");
    const result = await routeWithJev(host, routeInput, vi.fn(async () => answer("option_3", 0.95)));
    expect((await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "client-local", recipientBotId: "bot-3",
    })).ok).toBe(true);

    clearJevDebug();
    const archivedBots = defaultBots().map((bot) => bot.id === "bot-1" ? { ...bot, archived: true } : bot);
    const archivedHost = hostFor(valuesFor(archivedBots));
    const fallback = await routeWithJev(archivedHost, routeInput, vi.fn(async () => answer("cannot_route", 0.9)));
    expect((await confirmJevDebug(archivedHost, {
      traceId: fallback.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "client-archived", recipientBotId: "bot-1",
    })).ok).toBe(false);
  });

  it("binds external origin once and exposes details only for confirmed external records", async () => {
    setLocale("zh");
    await enableDebug();
    const host = hostFor(valuesFor(defaultBots()));
    const external = { platform: "wecom" as const, account: "account-1", externalChatId: "chat-1", targetKind: "room", targetId: "room-1" };
    const result = await routeWithJev(host, routeInput, vi.fn(async () => answer("option_2", 0.95)));
    expect(getJevDebugCardDetails(result.traceId!)).toBeNull();
    const input = {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1",
      clientMessageId: "external-message", recipientBotId: "bot-2",
    };
    expect(await confirmJevDebug(host, { ...input, external })).toMatchObject({ ok: true, created: true });
    expect((await confirmJevDebug(host, { ...input, external: { ...external, account: "other" } })).ok).toBe(false);
    expect((await confirmJevDebug(host, input)).ok).toBe(false);
    expect((await confirmJevDebug(host, { ...input, external: { ...external, externalChatId: "chat-other" } })).ok).toBe(false);
    const details = getJevDebugCardDetails(result.traceId!);
    expect(details).toContain("Jev → Bobby");
    expect(details).toContain("选中：option_2");
    expect(details).toContain(`模型：${MODEL}`);

    clearJevDebug();
    const local = await routeWithJev(host, routeInput, vi.fn(async () => answer("option_2", 0.95)));
    await confirmJevDebug(host, {
      traceId: local.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "local-message", recipientBotId: "bot-2",
    });
    expect(getJevDebugCardDetails(local.traceId!)).toBeNull();
  });
});

describe("Jev debug lifecycle, limits and display safety", () => {
  it("expires decisions after 30 minutes and evicts the oldest beyond 100", async () => {
    await enableDebug();
    const host = hostFor(valuesFor(defaultBots()));
    let now = Date.parse("2026-12-28T00:00:00.000Z");
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const result = await routeWithJev(host, routeInput, vi.fn(async () => answer("option_2", 0.95)));
    const record = getJevDebugRecord(result.traceId!);
    expect(record).not.toBeNull();
    await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "expiring", recipientBotId: "bot-2",
    });
    expect(listJevDebugDecisions("room-1", "thread-1")).toHaveLength(1);
    now += JEV_DEBUG_TTL_MS + 1;
    expect(listJevDebugDecisions("room-1", "thread-1")).toEqual([]);
    expect(getJevDebugCardDetails(result.traceId!)).toBeNull();
    expect(getJevDebugRecord(result.traceId!)).toBeNull();
    expect(confirmJevDebugRecord(record!, {
      clientMessageId: "late", recipientBotId: "bot-2", recipientName: "Bobby",
    })).toBeNull();
    expect((await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "expiring", recipientBotId: "bot-2",
    })).ok).toBe(false);
    nowSpy.mockRestore();

    clearJevDebug();
    const epoch = currentJevDebugEpoch();
    const traceIds: string[] = [];
    for (let index = 0; index < JEV_DEBUG_MAX_RECORDS + 1; index += 1) {
      const traceId = newJevDebugTraceId();
      traceIds.push(traceId);
      expect(recordJevDebugDecision({
        epoch, traceId, roomId: "room-1", threadId: "thread-1", model: MODEL, elapsedMs: index,
        candidates: [{ option: "option_1", botId: "bot-1", name: "Alice", dutyConfigured: true }],
        selected: "option_1", selectedBotId: "bot-1", confidence: 0.95, outcome: "ok", ownerIds: ["bot-1"],
      })).toBe(true);
    }
    expect(confirmJevDebugRecord(getJevDebugRecord(traceIds[0]!) ?? { traceId: traceIds[0]! } as never, {
      clientMessageId: "evicted", recipientBotId: "bot-1", recipientName: "Alice",
    })).toBeNull();
    expect(getJevDebugRecord(traceIds[0]!)).toBeNull();
    const newest = traceIds.at(-1)!;
    const confirmed = await confirmJevDebug(host, {
      traceId: newest, roomId: "room-1", threadId: "thread-1", clientMessageId: "newest", recipientBotId: "bot-1",
    });
    expect(confirmed.ok).toBe(true);
  });

  it("clears on disable, never revives on re-enable and notifies topic watchers", async () => {
    await enableDebug();
    const host = hostFor(valuesFor(defaultBots()));
    const controller = new AbortController();
    const events: { enabled: boolean; decisions: unknown[] }[] = [];
    watchJevDebug("room-1", "thread-1", controller.signal, async (event) => { events.push(event); });
    await vi.waitFor(() => expect(events).toEqual([{ enabled: true, decisions: [] }]));

    const result = await routeWithJev(host, routeInput, vi.fn(async () => answer("option_2", 0.95)));
    await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "watched", recipientBotId: "bot-2",
    });
    await vi.waitFor(() => expect(events.at(-1)!.decisions).toHaveLength(1));

    await setJevDebug(false);
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ enabled: false, decisions: [] }));
    await setJevDebug(true);
    await vi.waitFor(() => expect(events.at(-1)).toEqual({ enabled: true, decisions: [] }));
    expect((await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "watched", recipientBotId: "bot-2",
    })).ok).toBe(false);
    expect(getJevDebugCardDetails(result.traceId!)).toBeNull();
    expect(listJevDebugDecisions("room-1", "thread-1")).toEqual([]);
    const count = events.length;
    controller.abort();
    await setJevDebug(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toHaveLength(count);

    const raw = await readFile(settingsPath(), "utf8");
    expect(raw).not.toContain("watched");
    expect(raw).not.toContain("option_2");
  });

  it("puts key fields before candidates, keeps UTF-8 output bounded and preserves normal underscores and hyphens", async () => {
    setLocale("zh");
    await enableDebug(LOCAL_URL, MODEL);
    const manyBots = Array.from({ length: 254 }, (_, index) => makeBot({
      id: `bot-${index + 1}`,
      name: index === 0 ? "Helper_Bot" : `成员${"长".repeat(38)}${index}`,
      title: index === 0 ? "" : "角色",
      description: index === 0 ? "" : "敏感职责原文不应展示",
    }));
    const host = hostFor(valuesFor(manyBots));
    const result = await routeWithJev(host, routeInput, vi.fn(async () => answer("option_254", 0.95)));
    await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "many",
      recipientBotId: "bot-254",
      external: { platform: "wecom", account: "account-1", externalChatId: "chat-1", targetKind: "room", targetId: "room-1" },
    });
    const details = getJevDebugCardDetails(result.traceId!)!;
    expect(Buffer.byteLength(details, "utf8")).toBeLessThanOrEqual(3200);
    expect(details.indexOf("选中：option_254")).toBeLessThan(details.indexOf("候选"));
    expect(details).toContain("置信度：0.95");
    expect(details).toContain("耗时：");
    expect(details).toContain(`模型：${MODEL}`);
    expect(details).toContain("是否回退：否");
    expect(details).toContain("Helper_Bot");
    expect(details).toContain("职责未配置");
    expect(details).not.toContain("敏感职责原文不应展示");
    expect(details).toContain("其余");
    expect(details).toContain("Bot Chat");
    expect(escapeJevDebugMarkdown(MODEL)).toBe("typesafe/jev\\_custom-1");
    for (const locale of ["zh", "en", "pt-BR"]) {
      setLocale(locale);
      const localized = getJevDebugCardDetails(result.traceId!)!;
      expect(Buffer.byteLength(escapeJevDebugMarkdown(localized), "utf8")).toBeLessThanOrEqual(3200);
      expect(localized).toContain("option_254");
      expect(localized).toContain(MODEL);
      expect(localized).toContain(locale === "zh" ? "职责未配置" : locale === "en" ? "duties not configured" : "atribuições não configuradas");
      expect(localized).toMatch(locale === "zh" ? /Bot Chat 查看。$/ : /Bot Chat\.$/);
    }
  });

  it("translates missing debug values at display time without changing the stored decision", () => {
    const traceId = newJevDebugTraceId();
    recordJevDebugDecision({
      epoch: currentJevDebugEpoch(), traceId, roomId: "room-1", threadId: "thread-1", model: MODEL, elapsedMs: 7,
      candidates: [], selected: null, selectedBotId: null, confidence: null, outcome: "timeout", ownerIds: ["bot-1"],
    });
    confirmJevDebugRecord(getJevDebugRecord(traceId)!, {
      clientMessageId: "unknown", recipientBotId: "bot-1", recipientName: "",
      external: { platform: "feishu", account: "account-1", externalChatId: "chat-1", targetKind: "room", targetId: "room-1" },
    });
    const english = getJevDebugCardDetails(traceId);
    expect(english).toContain("Jev → Member (fallback: timeout)");
    expect(english).toContain("Selected: Unknown\nConfidence: Unknown");
    expect(english).toContain("Candidates: none");
    setLocale("pt-BR");
    const portuguese = getJevDebugCardDetails(traceId);
    expect(portuguese).toContain("Jev → Membro (alternativa: tempo esgotado)");
    expect(portuguese).toContain("Tempo decorrido: 7 ms");
    expect(portuguese).toContain("Candidatos: nenhum");
    expect(getJevDebugRecord(traceId)!.view?.fallbackReason).toBe("timeout");
  });

  it("keeps 50 long names bounded and never leaks secrets, addresses, text, attachments, raw responses or errors", async () => {
    await enableDebug();
    const secretText = "secret message text for routing";
    const rawFailure = "raw gateway failure with header x-secret-token";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const bots = Array.from({ length: 50 }, (_, index) => makeBot({
      id: `bot-${index + 1}`,
      name: `${"名".repeat(39)}${index}`,
      title: "角色",
      description: "职责",
    }));
    const host = hostFor(valuesFor(bots));
    const result = await routeWithJev(host, { ...routeInput, text: secretText }, vi.fn(async () => { throw new Error(rawFailure); }));
    expect(result.ok).toBe(false);
    await confirmJevDebug(host, {
      traceId: result.traceId!, roomId: "room-1", threadId: "thread-1", clientMessageId: "secret",
      recipientBotId: "bot-1",
      external: { platform: "feishu", account: "account-1", externalChatId: "chat-1", targetKind: "room", targetId: "room-1" },
    });
    const details = getJevDebugCardDetails(result.traceId!)!;
    expect(Buffer.byteLength(details, "utf8")).toBeLessThanOrEqual(3200);
    const combined = JSON.stringify({ decisions: listJevDebugDecisions("room-1", "thread-1"), details });
    for (const forbidden of [KEY, LOCAL_URL, "127.0.0.1", secretText, rawFailure, "x-secret-token", "职责", "\"answers\""]) {
      expect(combined).not.toContain(forbidden);
    }
    for (const spy of [log, warn, error]) expect(spy).not.toHaveBeenCalled();
  });

  it("does not accept routing overrides on the route or confirm RPCs", () => {
    const routeInput = jevRouteRpc.input.parse({
      roomId: "room-1", threadId: "thread-1", text: "hi",
      baseUrl: "https://evil.example/v1", model: "evil/model", mode: "jev", candidates: ["bot-x"], apiKey: "ts_secret",
    });
    expect(routeInput).toEqual({ roomId: "room-1", threadId: "thread-1", text: "hi" });
    expect(jevDebugConfirmRpc.input.safeParse({
      traceId: "trace_12345678", roomId: "room-1", threadId: "thread-1", clientMessageId: "m1", recipientBotId: "bot-1",
      recipientName: "Forged",
    }).success).toBe(true);
    expect(jevDebugConfirmRpc.input.safeParse({
      traceId: "../../etc", roomId: "room-1", threadId: "thread-1", clientMessageId: "m1", recipientBotId: "bot-1",
    }).success).toBe(false);
  });
});
