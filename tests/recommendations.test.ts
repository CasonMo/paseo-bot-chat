import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotsHost } from "../server/host";
import { postBoundedJson } from "../server/bounded-json";
import { MemoryJournal } from "../server/journal";
import { saveJevKey, jevStatus } from "../server/jev";
import {
  confirmRecommendationGateway,
  noteRecommendationTurnEnded,
  recommendationStatus,
  recommendationTurnStarted,
  recommendFinishedTurn,
  removeRecommendationCustom,
  saveRecommendationCustom,
  setRecommendationEnabled,
  setRecommendationSource,
  watchRecommendations,
} from "../server/recommendations";
import { turnEnded } from "../server/activity";
import {
  buildRecommendationRequest,
  inspectRecommendationAnswer,
  normalizeRecommendationBaseUrl,
  recommendationChatCompletionsEndpoint,
  RECOMMENDATION_TTL_MS,
  type RecommendationWatchEvent,
  type RecommendationWatchScope,
} from "../shared/recommendations";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { makeBot, NOW } from "./helpers";

const KEY = "ts_test_recommendation_key_123";
const originalFetch = globalThis.fetch;
const previousHome = process.env.PASEO_HOME;
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-recommendations-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const recommendationsPath = () => join(home, "plugin-data", "paseo-bot-chat", "recommendations.json");
const jevPath = () => join(home, "plugin-data", "paseo-bot-chat", "jev.json");
const payload = (suggestions = ["Sounds good", "Please continue", "Show me the details"], extra: Record<string, unknown> = {}) => ({
    choices: [{
      finish_reason: "stop",
      message: { role: "assistant", content: JSON.stringify({ suggestions }), ...extra },
    }],
  });
const answer = (suggestions = ["Sounds good", "Please continue", "Show me the details"], extra: Record<string, unknown> = {}) =>
  new Response(JSON.stringify(payload(suggestions, extra)), { status: 200, headers: { "content-type": "application/json" } });

function configuredHost(values: BotSettingsValues, extra: {
  chats?: Record<string, { botId: string; title: string | null; routineId: string | null; labels: Record<string, string> }>;
  timelines?: Record<string, unknown[]>;
  providers?: unknown;
} = {}) {
  const host = new BotsHost({ read: async () => ({ status: "ready" as const, values, revision: "1" }) } as never);
  if (extra.chats) host.chatOf = async (agentId: string) => extra.chats![agentId] ?? null;
  host.attach({
    hosts: { list: async () => ({ self: { serverId: "local-host", label: "Local" }, hosts: [] }) },
    agents: {
      ref: (agentId: string) => ({
        send: vi.fn(async () => undefined),
        timeline: {
          refetch: async () => ({ error: null, entries: extra.timelines?.[agentId] ?? [], hasOlder: false }),
        },
      }),
    },
    providers: { snapshot: async () => extra.providers ?? { entries: [] } },
  } as never);
  return host;
}

function privateValues(adminModel: string | null = "claude-sonnet-4") {
  const admin = makeBot({ id: "bot-admin", name: "AdminBot", isAdmin: true, model: adminModel, provider: "claude" });
  const worker = makeBot({ id: "bot-worker", name: "Worker", model: "worker-model" });
  return {
    values: { bots: [admin, worker], history: [] } as BotSettingsValues,
    admin,
    worker,
  };
}

function groupValues() {
  const admin = makeBot({ id: "bot-admin", name: "AdminBot", isAdmin: true, model: "admin-model" });
  const a = makeBot({ id: "bot-a", name: "Alice", title: "Writer" });
  const b = makeBot({ id: "bot-b", name: "Bob", title: "Reviewer" });
  const thread = {
    id: "thread-1",
    title: "Main",
    members: [{ botId: a.id, agentId: "agent-a" }, { botId: b.id, agentId: "agent-b" }],
    createdAt: NOW,
    updatedAt: NOW,
  };
  const room: GroupChat = {
    id: "room-1",
    name: "Room",
    groupId: null,
    members: [{ botId: a.id }, { botId: b.id }],
    threads: [thread],
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { values: { bots: [admin, a, b], history: [], groupChats: [room] } as BotSettingsValues, admin, a, b, room, thread };
}

async function enableCustom(host: BotsHost, baseUrl = "http://127.0.0.1:3425/v1", model = "gateway-model", key = KEY) {
  await setRecommendationSource(host, "custom");
  await saveRecommendationCustom(host, { baseUrl, model, apiKey: key });
  await setRecommendationSource(host, "custom");
  await confirmRecommendationGateway(host, baseUrl);
  await setRecommendationEnabled(host, true);
}

function watch(host: BotsHost, scope: RecommendationWatchScope) {
  const controller = new AbortController();
  const events: RecommendationWatchEvent[] = [];
  watchRecommendations(host, scope, controller.signal, async (event) => { events.push(event); });
  return { controller, events };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function privateEntries(turnId: string, reply = "reply") {
  return [
    { turnId, item: { type: "user_message", text: `question ${turnId}`, clientMessageId: `m-${turnId}` } },
    { turnId, item: { type: "assistant_message", text: reply } },
  ];
}

describe("shared recommendation contracts", () => {
  it("rejects official, /chat/completions and non-loopback HTTP gateway addresses", () => {
    expect(normalizeRecommendationBaseUrl("https://api.typesafe.ai/v1")).toBeNull();
    expect(normalizeRecommendationBaseUrl("https://api.typesafe.ai./v1")).toBeNull();
    expect(normalizeRecommendationBaseUrl("https://api.typesafe.ai/v1/systemone")).toBeNull();
    expect(normalizeRecommendationBaseUrl("http://127.0.0.1:3425/v1/chat/completions")).toBeNull();
    expect(normalizeRecommendationBaseUrl("http://127.0.0.1:3425/v1/")).toBe("http://127.0.0.1:3425/v1");
    expect(normalizeRecommendationBaseUrl("http://example.com/v1")).toBeNull();
    expect(recommendationChatCompletionsEndpoint("http://127.0.0.1:3425/v1")).toBe("http://127.0.0.1:3425/v1/chat/completions");
  });

  it("builds a bounded sanitized request and validates exactly three distinct short replies", () => {
    const secret = "sk-" + "a".repeat(24);
    const long = `quoted ${"测".repeat(1500)} ${secret}`;
    const request = buildRecommendationRequest("provider/model", long)!;
    expect(request.model).toBe("provider/model");
    expect(request.messages).toHaveLength(2);
    expect(request.messages[1]!.content.length).toBe(1200);
    expect(request.messages[1]!.content).not.toContain(secret);
    expect(request).not.toHaveProperty("tools");
    expect(JSON.stringify(request)).not.toContain("user prompt");

    expect(inspectRecommendationAnswer(payload(["A", "B", "C"]))).toEqual(["A", "B", "C"]);
    expect(inspectRecommendationAnswer(payload(["A", "A", "C"]))).toBeNull();
    expect(inspectRecommendationAnswer(payload(["A", "B", "C"], { tool_calls: [{ id: "1" }] }))).toBeNull();
    expect(inspectRecommendationAnswer(payload(["/learn", "B", "C"]))).toBeNull();
    expect(inspectRecommendationAnswer(payload(["@Alice", "B", "C"]))).toBeNull();
    expect(inspectRecommendationAnswer(payload(["A\u202eB", "B", "C"]))).toBeNull();
    expect(inspectRecommendationAnswer(payload(["x".repeat(41), "B", "C"]))).toBeNull();
    expect(inspectRecommendationAnswer(payload(["A", "B"]))).toBeNull();
    expect(inspectRecommendationAnswer({ choices: [{ message: { content: "not json" } }] })).toBeNull();
  });

  it("keeps the shared bounded POST classification for HTTP failures and oversized bodies", async () => {
    expect(await postBoundedJson("http://127.0.0.1/x", KEY, {}, vi.fn(async () => new Response("no", { status: 503 })) as never))
      .toEqual({ ok: false, reason: "http" });
    expect(await postBoundedJson("http://127.0.0.1/x", KEY, {}, vi.fn(async () => new Response("x".repeat(65 * 1024), { status: 200 })) as never))
      .toEqual({ ok: false, reason: "invalid" });
    expect(await postBoundedJson("http://127.0.0.1/x", KEY, {}, vi.fn(async () => { throw new DOMException("aborted", "AbortError"); }) as never))
      .toEqual({ ok: false, reason: "timeout" });
  });
});

describe("host recommendation settings", () => {
  it("defaults on for a new install without writing, stores custom credentials separately in 0600, and never echoes the key", async () => {
    const { values, worker } = privateValues();
    const host = configuredHost(values);
    const initial = await recommendationStatus(host);
    expect(initial).toMatchObject({ enabled: true, source: "admin", confirmedBaseUrl: null });
    expect(initial.follow).toMatchObject({ available: false, reason: "not-configured" });
    expect(JSON.stringify(initial)).not.toContain(KEY);
    expect(await stat(recommendationsPath()).catch((error: NodeJS.ErrnoException) => error.code)).toBe("ENOENT");

    await setRecommendationSource(host, "custom");
    expect(await recommendationStatus(host)).toMatchObject({ enabled: false, source: "custom", confirmedBaseUrl: null });
    await saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3425/v1", model: "model-a", apiKey: KEY });
    const saved = await recommendationStatus(host);
    expect(saved.custom).toEqual({ configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "model-a" });
    expect(JSON.stringify(saved)).not.toContain(KEY);
    expect((await stat(recommendationsPath())).mode & 0o777).toBe(0o600);
    expect(await readFile(jevPath(), "utf8").catch(() => "")).not.toContain(KEY);

    await expect(saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3426/v1", model: "model-a" }))
      .rejects.toThrow("Enter the API key again when changing the base URL.");
    await saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3425/v1/", model: "model-b" });
    expect((await recommendationStatus(host)).custom.model).toBe("model-b");
    await expect(saveRecommendationCustom(host, { baseUrl: "https://api.typesafe.ai./v1", model: "model-b", apiKey: KEY }))
      .rejects.toThrow("Official System One addresses can't be used for recommended replies.");
    await expect(saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3425/v1/chat/completions", model: "model-b", apiKey: KEY }))
      .rejects.toThrow("Enter a valid OpenAI-compatible gateway URL.");
    await expect(saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3425/v1", model: "model-b", apiKey: "bad key" }))
      .rejects.toThrow("Enter a valid API key.");

    await expect(setRecommendationEnabled(host, true)).rejects.toThrow("Confirm a ready recommendation gateway");
    await confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1/");
    expect((await recommendationStatus(host)).active.ready).toBe(true);
    await setRecommendationEnabled(host, true);
    const enabled = await recommendationStatus(host);
    expect(enabled.enabled).toBe(true);
    expect(enabled.active).toEqual({ baseUrl: "http://127.0.0.1:3425/v1", model: "model-b", ready: true, reason: null });

    await saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3426/v1", model: "model-c", apiKey: KEY });
    const changed = await recommendationStatus(host);
    expect(changed.enabled).toBe(false);
    expect(changed.confirmedBaseUrl).toBeNull();
    expect(changed.active.reason).toBe("not-confirmed");

    await removeRecommendationCustom(host);
    const removed = await recommendationStatus(host);
    expect(removed.custom).toEqual({ configured: false, baseUrl: null, model: null });
    expect(await readFile(recommendationsPath(), "utf8")).not.toContain(KEY);
    expect(worker.id).toBe("bot-worker");
  });

  it("keeps existing files unchanged and fails closed on missing, invalid or damaged settings", async () => {
    const { values } = privateValues("admin-model");
    const host = configuredHost(values);
    await mkdir(join(home, "plugin-data", "paseo-bot-chat"), { recursive: true });
    const confirmedCustom = {
      source: "custom",
      confirmedBaseUrl: "http://127.0.0.1:3425/v1",
      customBaseUrl: "http://127.0.0.1:3425/v1",
      customModel: "model-a",
      customApiKey: KEY,
    };
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const fetchImpl = vi.fn(async () => answer());
    globalThis.fetch = fetchImpl as never;
    const valuesSpy = vi.spyOn(host, "values");

    for (const [index, text] of [
      JSON.stringify(confirmedCustom),
      JSON.stringify({ ...confirmedCustom, enabled: false }),
      JSON.stringify({ ...confirmedCustom, enabled: "yes" }),
    ].entries()) {
      await writeFile(recommendationsPath(), text);
      const status = await recommendationStatus(host);
      expect(status).toMatchObject({ enabled: false, source: "custom", confirmedBaseUrl: "http://127.0.0.1:3425/v1" });
      expect(status.active.ready).toBe(true);
      valuesSpy.mockClear();
      const turnId = `turn-legacy-${index}`;
      await recommendFinishedTurn(host, {
        scope,
        agentId: "agent-1",
        turnId,
        reply: "reply",
        entries: privateEntries(turnId) as never,
      }, fetchImpl);
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(valuesSpy).not.toHaveBeenCalled();
      expect(await readFile(recommendationsPath(), "utf8")).toBe(text);
    }

    const damaged = '{"enabled":true,';
    await writeFile(recommendationsPath(), damaged);
    await expect(recommendationStatus(host)).rejects.toThrow("Couldn't read the recommended reply settings.");
    await expect(setRecommendationEnabled(host, false)).rejects.toThrow("Couldn't update the recommended reply settings.");
    await recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-damaged",
      reply: "reply",
      entries: privateEntries("turn-damaged") as never,
    }, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await readFile(recommendationsPath(), "utf8")).toBe(damaged);
  });

  it("persists an explicit off across confirmation and reload", async () => {
    const { values } = privateValues("claude-sonnet-4");
    const host = configuredHost(values);
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "jev-model" });
    await confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1");
    expect((await recommendationStatus(host)).enabled).toBe(true);
    await setRecommendationEnabled(host, false);
    expect((await recommendationStatus(host)).enabled).toBe(false);
    await confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1");
    const reconfirmed = await recommendationStatus(host);
    expect(reconfirmed).toMatchObject({ enabled: false, confirmedBaseUrl: "http://127.0.0.1:3425/v1" });
    expect(reconfirmed.active.ready).toBe(true);

    const restartedHost = configuredHost(values);
    expect(await recommendationStatus(restartedHost)).toMatchObject({ enabled: false, confirmedBaseUrl: "http://127.0.0.1:3425/v1" });
    const fetchImpl = vi.fn(async () => answer());
    globalThis.fetch = fetchImpl as never;
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    await recommendFinishedTurn(restartedHost, {
      scope,
      agentId: "agent-1",
      turnId: "turn-off",
      reply: "reply",
      entries: privateEntries("turn-off") as never,
    }, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("follows the active local AdminBot model, resolves provider defaults, and keeps Jev separate", async () => {
    const { values, admin } = privateValues("claude-sonnet-4");
    const host = configuredHost(values);
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "jev-model" });
    const beforeJev = await readFile(jevPath(), "utf8");
    const status = await recommendationStatus(host);
    expect(status.follow).toEqual({
      baseUrl: "http://127.0.0.1:3425/v1",
      model: "claude-sonnet-4",
      available: true,
      reason: null,
    });
    expect(status.active.reason).toBe("not-confirmed");
    await confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1");
    await setRecommendationEnabled(host, true);
    expect(await readFile(jevPath(), "utf8")).toBe(beforeJev);
    expect(await jevStatus()).toMatchObject({ configured: true, mode: "admin", model: "jev-model" });

    const defaultValues = privateValues(null);
    const defaultHost = configuredHost(defaultValues.values, {
      providers: { entries: [{ provider: "claude", models: [{ id: "claude-default", isDefault: true }, { id: "other" }] }] },
    });
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "jev-model" });
    const defaultStatus = await recommendationStatus(defaultHost);
    expect(defaultStatus.follow.model).toBe("claude-default");
    expect(defaultStatus.follow.available).toBe(true);
    expect(admin.isAdmin).toBe(true);
  });

  it("refuses the official Jev gateway as a follow source and requires re-confirmation after address changes", async () => {
    const { values } = privateValues("admin-model");
    const host = configuredHost(values);
    await saveJevKey(KEY);
    const official = await recommendationStatus(host);
    expect(official.follow).toMatchObject({ available: false, reason: "official-gateway" });
    expect(official.active.ready).toBe(false);
    await expect(confirmRecommendationGateway(host, "https://api.typesafe.ai/v1")).rejects.toThrow("Enter a valid gateway URL");

    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "jev-model" });
    await confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1");
    await setRecommendationEnabled(host, true);
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3426/v1", model: "jev-model" });
    const moved = await recommendationStatus(host);
    expect(moved.active.ready).toBe(false);
    expect(moved.active.reason).toBe("not-confirmed");
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => answer());
    globalThis.fetch = fetchImpl as never;
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const valuesSpy = vi.spyOn(host, "values");
    await recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-moved",
      reply: "reply",
      entries: privateEntries("turn-moved") as never,
    }, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(valuesSpy).not.toHaveBeenCalled();
    await expect(confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1")).rejects.toThrow("The gateway address changed.");
    await confirmRecommendationGateway(host, "http://127.0.0.1:3426/v1");
    expect((await recommendationStatus(host)).active.ready).toBe(true);
    valuesSpy.mockClear();
    await recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-reconfirmed",
      reply: "reply",
      entries: privateEntries("turn-reconfirmed") as never,
    }, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![0]).toBe("http://127.0.0.1:3426/v1/chat/completions");
  });
});

describe("recommended reply generation", () => {
  it("starts with new replies only after the default-on gateway is confirmed", async () => {
    const { values } = privateValues("claude-sonnet-4");
    const host = configuredHost(values);
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => answer(["One", "Two", "Three"]));
    globalThis.fetch = fetchImpl as never;
    const valuesSpy = vi.spyOn(host, "values");

    const unconfiguredEntries = privateEntries("turn-1", "reply 1");
    await recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-1",
      reply: "reply 1",
      entries: unconfiguredEntries as never,
    }, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(valuesSpy).not.toHaveBeenCalled();
    expect(await readFile(recommendationsPath(), "utf8").catch(() => null)).toBeNull();

    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "jev-model" });
    const configured = await recommendationStatus(host);
    expect(configured).toMatchObject({ enabled: true, source: "admin", confirmedBaseUrl: null });
    expect(configured.active).toMatchObject({ baseUrl: "http://127.0.0.1:3425/v1", model: "claude-sonnet-4", ready: false, reason: "not-confirmed" });
    valuesSpy.mockClear();
    const unconfirmedEntries = privateEntries("turn-1b", "reply 1b");
    await recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-1b",
      reply: "reply 1b",
      entries: unconfirmedEntries as never,
    }, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(valuesSpy).not.toHaveBeenCalled();
    expect(await readFile(recommendationsPath(), "utf8").catch(() => null)).toBeNull();

    await confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1");
    const ready = await recommendationStatus(host);
    expect(ready).toMatchObject({ enabled: true, confirmedBaseUrl: "http://127.0.0.1:3425/v1" });
    expect(ready.active.ready).toBe(true);
    await recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-1",
      reply: "reply 1",
      entries: unconfiguredEntries as never,
    }, fetchImpl);
    expect(fetchImpl).not.toHaveBeenCalled();

    const nextEntries = privateEntries("turn-2", "reply 2");
    await recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-2",
      reply: "reply 2",
      entries: nextEntries as never,
    }, fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:3425/v1/chat/completions");
    expect(JSON.parse(String(init?.body)).model).toBe("claude-sonnet-4");
  });

  it("sends only the sanitized final reply through /chat/completions and publishes one suggestion per turn", async () => {
    const { values, worker } = privateValues();
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const chat = { botId: worker.id, title: "Private", routineId: null, labels: { [BOT_LABEL]: worker.id } };
    const entries = [
      { turnId: "turn-1", item: { type: "user_message", text: "original secret prompt", clientMessageId: "m-1" } },
      { turnId: "turn-1", item: { type: "assistant_message", text: `Here is the summary. sk-${"a".repeat(24)} ${"测".repeat(1300)}` } },
    ];
    const host = configuredHost(values, { chats: { "agent-1": chat }, timelines: { "agent-1": entries } });
    await enableCustom(host);
    const calls: Array<{ url: unknown; init?: RequestInit; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      calls.push({ url, init, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return answer(["Sounds good", "Please continue", "Show me the details"]);
    });
    globalThis.fetch = fetchImpl as never;
    const watched = watch(host, scope);
    const journal = new MemoryJournal();
    await turnEnded(host, journal, { finished: async () => {} }, {
      agent: { id: "agent-1", title: "Private" },
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await vi.waitFor(() => expect(watched.events.some((event) => event.suggestion)).toBe(true), { timeout: 2000, interval: 5 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("http://127.0.0.1:3425/v1/chat/completions");
    expect(calls[0]!.init).toMatchObject({ method: "POST", redirect: "error" });
    expect((calls[0]!.init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.body.model).toBe("gateway-model");
    expect(calls[0]!.body).not.toHaveProperty("tools");
    const userContent = (calls[0]!.body.messages as Array<{ content: string }>)[1]!.content;
    expect(userContent).toHaveLength(1200);
    expect(userContent).not.toContain("original secret prompt");
    expect(userContent).not.toContain(KEY);
    expect(userContent).toContain("[redacted]");
    const suggestion = watched.events.find((event) => event.suggestion)!.suggestion!;
    expect(suggestion).toMatchObject({
      agentId: "agent-1",
      turnId: "turn-1",
      replies: ["Sounds good", "Please continue", "Show me the details"],
    });
    expect(suggestion.expiresAt - Date.now()).toBeLessThanOrEqual(RECOMMENDATION_TTL_MS);
    expect(JSON.stringify(watched.events)).not.toContain(KEY);
    watched.controller.abort();

    // A duplicate turn.after hook does not call the model again.
    await turnEnded(host, journal, { finished: async () => {} }, {
      agent: { id: "agent-1", title: "Private" },
      turnId: "turn-1",
      outcome: { kind: "completed" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("skips failed, canceled, routine, card, peer, empty and unknown turns without requesting a model", async () => {
    const { values, worker } = privateValues();
    const host = configuredHost(values);
    await enableCustom(host);
    const fetchImpl = vi.fn(async () => answer());
    globalThis.fetch = fetchImpl as never;
    const journal = new MemoryJournal();
    const scheduler = { finished: async () => {} };
    const baseEntries = [
      { turnId: "turn-x", item: { type: "user_message", text: "prompt", clientMessageId: "m-x" } },
      { turnId: "turn-x", item: { type: "assistant_message", text: "ordinary reply" } },
    ];
    const cases: Array<{
      chat: { botId: string; title: string | null; routineId: string | null; labels: Record<string, string> };
      entries: unknown[];
      outcome: { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string };
      turnId: string;
    }> = [
      {
        chat: { botId: worker.id, title: "Routine", routineId: "routine-1", labels: {} },
        entries: baseEntries,
        outcome: { kind: "completed" },
        turnId: "turn-x",
      },
      {
        chat: { botId: worker.id, title: "Private", routineId: null, labels: {} },
        entries: baseEntries,
        outcome: { kind: "failed", error: { message: "boom" } },
        turnId: "turn-x",
      },
      {
        chat: { botId: worker.id, title: "Private", routineId: null, labels: {} },
        entries: baseEntries,
        outcome: { kind: "canceled", reason: "stopped" },
        turnId: "turn-x",
      },
      {
        chat: { botId: worker.id, title: "Private", routineId: null, labels: {} },
        entries: [
          { turnId: "turn-x", item: { type: "user_message", text: "prompt", clientMessageId: "m-x" } },
          { turnId: "turn-x", item: { type: "plugin", pluginId: "paseo-bot-chat", kind: "interaction", version: 1, data: {} } },
        ],
        outcome: { kind: "completed" },
        turnId: "turn-x",
      },
      {
        chat: { botId: worker.id, title: "Private", routineId: null, labels: {} },
        entries: [
          { turnId: "turn-x", item: { type: "user_message", text: "prompt", clientMessageId: "bots-card-i-0123456789abcdef01234567" } },
          { turnId: "turn-x", item: { type: "assistant_message", text: "ordinary reply" } },
        ],
        outcome: { kind: "completed" },
        turnId: "turn-x",
      },
      {
        chat: { botId: worker.id, title: "Private", routineId: null, labels: {} },
        entries: [
          { turnId: "turn-x", item: { type: "user_message", text: "prompt", clientMessageId: "m-x" } },
          { turnId: "turn-x", item: { type: "assistant_message", text: "   " } },
        ],
        outcome: { kind: "completed" },
        turnId: "turn-x",
      },
      {
        chat: { botId: worker.id, title: "Private", routineId: null, labels: {} },
        entries: [{ turnId: "other", item: { type: "user_message", text: "other", clientMessageId: "m-other" } }],
        outcome: { kind: "completed" },
        turnId: "turn-x",
      },
    ];
    for (const item of cases) {
      host.chatOf = async () => item.chat;
      host.attach({
        hosts: { list: async () => ({ self: { serverId: "local-host", label: "Local" }, hosts: [] }) },
        agents: {
          ref: () => ({
            send: vi.fn(async () => undefined),
            timeline: { refetch: async () => ({ error: null, entries: item.entries, hasOlder: false }) },
          }),
        },
        providers: { snapshot: async () => ({ entries: [] }) },
      } as never);
      await turnEnded(host, journal, scheduler, {
        agent: { id: "agent-x", title: "Chat" },
        turnId: item.turnId,
        outcome: item.outcome,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("drops an in-flight result when disabled and re-enabled, and when a new turn starts", async () => {
    const { values, worker } = privateValues();
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const host = configuredHost(values);
    await enableCustom(host);
    const delayed = deferred<Response>();
    const fetchImpl = vi.fn(() => delayed.promise);
    globalThis.fetch = fetchImpl as never;
    const watched = watch(host, scope);
    const entries = [
      { turnId: "turn-1", item: { type: "user_message", text: "prompt", clientMessageId: "m-1" } },
      { turnId: "turn-1", item: { type: "assistant_message", text: "reply" } },
    ];
    const running = recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-1",
      reply: "reply",
      entries: entries as never,
    }, fetchImpl);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await setRecommendationEnabled(host, false);
    await setRecommendationEnabled(host, true);
    delayed.resolve(answer());
    await running;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(watched.events.some((event) => event.suggestion)).toBe(false);
    watched.controller.abort();

    const delayed2 = deferred<Response>();
    const fetch2 = vi.fn(() => delayed2.promise);
    const watched2 = watch(host, scope);
    const running2 = recommendFinishedTurn(host, {
      scope,
      agentId: "agent-1",
      turnId: "turn-2",
      reply: "reply",
      entries: entries as never,
    }, fetch2);
    await vi.waitFor(() => expect(fetch2).toHaveBeenCalledTimes(1));
    recommendationTurnStarted(host, "agent-1", "turn-3");
    delayed2.resolve(answer());
    await running2;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(watched2.events.some((event) => event.suggestion)).toBe(false);
    watched2.controller.abort();
    expect(worker.id).toBe("bot-worker");
  });

  it("keeps the newest group reply when two agents finish out of order and when the newer turn fails", async () => {
    const { values, a, b, room, thread } = groupValues();
    const scope: RecommendationWatchScope = { kind: "group", roomId: room.id, threadId: thread.id };
    const host = configuredHost(values);
    await enableCustom(host);
    const calls: Array<ReturnType<typeof deferred<Response>>> = [];
    const fetchImpl = vi.fn(() => {
      const next = deferred<Response>();
      calls.push(next);
      return next.promise;
    });
    globalThis.fetch = fetchImpl as never;
    const watched = watch(host, scope);
    const entriesA = [
      { turnId: "turn-a", item: { type: "user_message", text: "question A", clientMessageId: "m-a" } },
      { turnId: "turn-a", item: { type: "assistant_message", text: "reply A" } },
    ];
    const entriesB = [
      { turnId: "turn-b", item: { type: "user_message", text: "question B", clientMessageId: "m-b" } },
      { turnId: "turn-b", item: { type: "assistant_message", text: "reply B" } },
    ];
    host.chatOf = async (agentId: string) => ({
      botId: agentId === "agent-a" ? a.id : b.id,
      title: "Room",
      routineId: null,
      labels: { [BOT_LABEL]: agentId === "agent-a" ? a.id : b.id, [GROUP_CHAT_LABEL]: room.id, [GROUP_THREAD_LABEL]: thread.id },
    });
    host.attach({
      hosts: { list: async () => ({ self: { serverId: "local-host", label: "Local" }, hosts: [] }) },
      agents: {
        ref: (agentId: string) => ({
          send: vi.fn(async () => undefined),
          timeline: { refetch: async () => ({ error: null, entries: agentId === "agent-a" ? entriesA : entriesB, hasOlder: false }) },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
    } as never);
    const journal = new MemoryJournal();
    await turnEnded(host, journal, { finished: async () => {} }, {
      agent: { id: "agent-a", title: "Room" }, turnId: "turn-a", outcome: { kind: "completed" },
    });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await turnEnded(host, journal, { finished: async () => {} }, {
      agent: { id: "agent-b", title: "Room" }, turnId: "turn-b", outcome: { kind: "completed" },
    });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[1]!.resolve(answer(["B1", "B2", "B3"]));
    await vi.waitFor(() => expect(watched.events.some((event) => event.suggestion?.turnId === "turn-b")).toBe(true));
    calls[0]!.resolve(answer(["A1", "A2", "A3"]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    const latest = watched.events.at(-1)!;
    expect(latest.suggestion?.turnId).toBe("turn-b");
    expect(latest.suggestion?.replies).toEqual(["B1", "B2", "B3"]);
    watched.controller.abort();

    // A slow older turn cannot revive itself after a newer turn fails.
    const slow = deferred<Response>();
    const fetchSlow = vi.fn(() => slow.promise);
    globalThis.fetch = fetchSlow as never;
    const watched2 = watch(host, scope);
    const slowRun = recommendFinishedTurn(host, {
      scope,
      agentId: "agent-a",
      turnId: "turn-c",
      reply: "reply C",
      entries: [
        { turnId: "turn-c", item: { type: "user_message", text: "question C", clientMessageId: "m-c" } },
        { turnId: "turn-c", item: { type: "assistant_message", text: "reply C" } },
      ] as never,
    }, fetchSlow);
    await vi.waitFor(() => expect(fetchSlow).toHaveBeenCalledTimes(1));
    noteRecommendationTurnEnded(host, scope, "agent-b", "turn-d");
    slow.resolve(answer(["C1", "C2", "C3"]));
    await slowRun;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(watched2.events.some((event) => event.suggestion?.turnId === "turn-c")).toBe(false);
    watched2.controller.abort();
  });

  it("fails silently on HTTP errors, invalid responses and timeouts without logging user data", async () => {
    const { values } = privateValues();
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const host = configuredHost(values);
    await enableCustom(host);
    const entries = [
      { turnId: "turn-1", item: { type: "user_message", text: "prompt", clientMessageId: "m-1" } },
      { turnId: "turn-1", item: { type: "assistant_message", text: "reply" } },
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    for (const fetchImpl of [
      vi.fn(async () => new Response("nope", { status: 500 })),
      vi.fn(async () => new Response("not json", { status: 200 })),
      vi.fn(async () => answer(["A", "A", "B"])),
      vi.fn(async () => { throw new Error(`raw response ${KEY}`); }),
    ]) {
      const watched = watch(host, scope);
      await recommendFinishedTurn(host, {
        scope,
        agentId: "agent-1",
        turnId: `turn-${Math.random()}`,
        reply: "reply",
        entries: entries.map((entry) => ({ ...entry, turnId: `turn-${Math.random()}` })) as never,
        }, fetchImpl as never);
      expect(watched.events.some((event) => event.suggestion)).toBe(false);
      watched.controller.abort();
    }
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("never generates while off or replays an old turn after enable, and does not leak across hosts", async () => {
    const { values, worker } = privateValues();
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    let entries = [
      { turnId: "turn-1", item: { type: "user_message", text: "question 1", clientMessageId: "m-1" } },
      { turnId: "turn-1", item: { type: "assistant_message", text: "reply 1" } },
    ];
    const host = configuredHost(values);
    host.chatOf = async () => ({ botId: worker.id, title: "Private", routineId: null, labels: { [BOT_LABEL]: worker.id } });
    host.attach({
      hosts: { list: async () => ({ self: { serverId: "local-host", label: "Local" }, hosts: [] }) },
      agents: {
        ref: () => ({
          send: vi.fn(async () => undefined),
          timeline: { refetch: async () => ({ error: null, entries, hasOlder: false }) },
        }),
      },
      providers: { snapshot: async () => ({ entries: [] }) },
    } as never);
    await setRecommendationSource(host, "custom");
    await saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3425/v1", model: "gateway-model", apiKey: KEY });
    await confirmRecommendationGateway(host, "http://127.0.0.1:3425/v1");
    const fetchImpl = vi.fn(async () => answer(["One", "Two", "Three"]));
    globalThis.fetch = fetchImpl as never;
    const journal = new MemoryJournal();
    await turnEnded(host, journal, { finished: async () => {} }, {
      agent: { id: "agent-1", title: "Private" }, turnId: "turn-1", outcome: { kind: "completed" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchImpl).not.toHaveBeenCalled();

    await setRecommendationEnabled(host, true);
    await turnEnded(host, journal, { finished: async () => {} }, {
      agent: { id: "agent-1", title: "Private" }, turnId: "turn-1", outcome: { kind: "completed" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetchImpl).not.toHaveBeenCalled();

    entries = [
      { turnId: "turn-2", item: { type: "user_message", text: "question 2", clientMessageId: "m-2" } },
      { turnId: "turn-2", item: { type: "assistant_message", text: "reply 2" } },
    ];
    await turnEnded(host, journal, { finished: async () => {} }, {
      agent: { id: "agent-1", title: "Private" }, turnId: "turn-2", outcome: { kind: "completed" },
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));

    const restartedHost = configuredHost(values);
    restartedHost.chatOf = host.chatOf;
    restartedHost.attach({
      hosts: { list: async () => ({ self: { serverId: "local-host", label: "Local" }, hosts: [] }) },
      agents: { ref: () => ({ timeline: { refetch: async () => ({ error: null, entries, hasOlder: false }) } }) },
      providers: { snapshot: async () => ({ entries: [] }) },
    } as never);
    const restarted = watch(restartedHost, scope);
    await vi.waitFor(() => expect(restarted.events.length).toBeGreaterThan(0));
    expect(restarted.events.every((event) => event.suggestion === null)).toBe(true);
    restarted.controller.abort();
  });

  it("expires cached suggestions after the five-minute window", async () => {
    const { values } = privateValues();
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const host = configuredHost(values);
    await enableCustom(host);
    const entries = [
      { turnId: "turn-1", item: { type: "user_message", text: "question", clientMessageId: "m-1" } },
      { turnId: "turn-1", item: { type: "assistant_message", text: "reply" } },
    ];
    const watched = watch(host, scope);
    await recommendFinishedTurn(host, {
      scope, agentId: "agent-1", turnId: "turn-1", reply: "reply", entries: entries as never,
    }, vi.fn(async () => answer(["One", "Two", "Three"])) as never);
    await vi.waitFor(() => expect(watched.events.some((event) => event.suggestion)).toBe(true));
    const expiresAt = watched.events.find((event) => event.suggestion)!.suggestion!.expiresAt;
    const now = vi.spyOn(Date, "now").mockReturnValue(expiresAt + 1);
    const after = watch(host, scope);
    await vi.waitFor(() => expect(after.events.length).toBeGreaterThan(0));
    expect(after.events.at(-1)!.suggestion).toBeNull();
    after.controller.abort();
    watched.controller.abort();
    now.mockRestore();
  });

  it("discards an in-flight result after configuration changes during the request", async () => {
    const { values } = privateValues();
    const scope: RecommendationWatchScope = { kind: "private", agentId: "agent-1" };
    const host = configuredHost(values);
    await enableCustom(host);
    const delayed = deferred<Response>();
    const fetchImpl = vi.fn(() => delayed.promise);
    globalThis.fetch = fetchImpl as never;
    const watched = watch(host, scope);
    const entries = [
      { turnId: "turn-1", item: { type: "user_message", text: "question", clientMessageId: "m-1" } },
      { turnId: "turn-1", item: { type: "assistant_message", text: "reply" } },
    ];
    const running = recommendFinishedTurn(host, {
      scope, agentId: "agent-1", turnId: "turn-1", reply: "reply", entries: entries as never,
    }, fetchImpl);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    await saveRecommendationCustom(host, { baseUrl: "http://127.0.0.1:3425/v1", model: "changed-model" });
    delayed.resolve(answer(["One", "Two", "Three"]));
    await running;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(watched.events.some((event) => event.suggestion)).toBe(false);
    watched.controller.abort();
  });
});
