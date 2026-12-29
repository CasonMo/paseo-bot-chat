import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotsHost } from "../server/host";
import { clearJevDebug, listJevDebugDecisions } from "../server/jev-debug";
import { evaluateJevTodo, jevRoutingMode, jevStatus, removeJevKey, routeWithJev, saveJevKey, setJevDebug, setJevMode } from "../server/jev";
import { contextSeedText } from "../shared/agent-context";
import { groupPrompt } from "../shared/group-chat";
import {
  DEFAULT_JEV_BASE_URL,
  DEFAULT_JEV_MODEL,
  JEV_ENDPOINT,
  jevRouteRpc,
  jevSystemOneEndpoint,
  normalizeJevBaseUrl,
  normalizeJevModel,
} from "../shared/room-routing";
import type { BotSettingsValues, GroupChat } from "../shared/bot";
import { makeBot, NOW } from "./helpers";

const KEY = "ts_test_key_123456";
const KEY_2 = "ts_replacement_key_456";
const KEY_3 = "ts_second_key_789";
const DEFAULT_STATUS = { configured: false, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false };
let home: string;
const previousHome = process.env.PASEO_HOME;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "paseo-bot-chat-jev-"));
  process.env.PASEO_HOME = home;
});

afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

const settingsPath = () => join(home, "plugin-data", "paseo-bot-chat", "jev.json");

async function writeStored(value: unknown): Promise<void> {
  await mkdir(dirname(settingsPath()), { recursive: true });
  await writeFile(settingsPath(), JSON.stringify(value), "utf8");
}

function settings(overrides: Partial<BotSettingsValues> = {}): BotSettingsValues {
  const bots = [
    makeBot({ id: "bot-1", name: "Alice", title: "Reviewer", description: "Reviews code and tests" }),
    makeBot({ id: "bot-2", name: "Bobby", title: "Tester", description: "Runs the test suite" }),
  ];
  const thread = { id: "thread-1", title: "Main", members: bots.map((bot) => ({ botId: bot.id, agentId: null })), createdAt: NOW, updatedAt: NOW };
  const room: GroupChat = {
    id: "room-1",
    name: "Example room",
    groupId: null,
    members: bots.map((bot) => ({ botId: bot.id })),
    threads: [thread],
    createdAt: NOW,
    updatedAt: NOW,
  };
  return { bots, history: [], groupChats: [room], ...overrides };
}

function hostWith(values: BotSettingsValues, localServerId?: string): BotsHost {
  const settingsPort = { read: async () => ({ status: "ready" as const, values, revision: "1" }) };
  const host = new BotsHost(settingsPort as never);
  if (localServerId) {
    host.attach({
      hosts: { list: async () => ({ self: { serverId: localServerId, label: "Local" }, hosts: [] }) },
    } as never);
  }
  return host;
}

function okResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

const routeInput = { roomId: "room-1", threadId: "thread-1", text: "hi" };

describe("host Jev settings", () => {
  it("saves, replaces and removes the key plus the explicit host-wide mode in a 0600 file", async () => {
    expect(await jevStatus()).toEqual(DEFAULT_STATUS);
    expect(await saveJevKey(` ${KEY} `)).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false });
    expect(await jevStatus()).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false });
    expect(await jevRoutingMode()).toBe("admin");
    expect(JSON.stringify(await jevStatus())).not.toContain(KEY);
    expect(await setJevMode("jev")).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "jev", debug: false });
    expect(await jevRoutingMode()).toBe("jev");
    expect(await saveJevKey(KEY_2)).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "jev", debug: false });
    expect(await saveJevKey({ apiKey: KEY, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin" } as never))
      .toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "jev", debug: false });

    const path = settingsPath();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await removeJevKey()).toEqual({ configured: false, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false });
    expect(await jevStatus()).toEqual(DEFAULT_STATUS);
    await expect(setJevMode("jev")).rejects.toThrow("Save a Jev API key before enabling Jev routing.");
    expect(await jevStatus()).toEqual(DEFAULT_STATUS);
    expect(await saveJevKey(KEY_3)).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false });
    expect(await jevRoutingMode()).toBe("admin");
    expect(await setJevMode("jev")).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "jev", debug: false });
  });

  it("rejects malformed keys and forged modes without echoing or logging them", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(saveJevKey("bad key with spaces")).rejects.toThrow("Enter a valid Jev API key.");
    await expect(saveJevKey("bad-key\nnext")).rejects.toThrow("Enter a valid Jev API key.");
    await expect(setJevMode("bot")).rejects.toThrow("Choose a valid routing mode.");
    await expect(setJevMode("owner")).rejects.toThrow("Choose a valid routing mode.");
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    log.mockRestore();
    warn.mockRestore();
  });

  it("treats legacy key-only and empty files as official defaults without migrating them", async () => {
    await writeStored({ apiKey: KEY });
    const before = await readFile(settingsPath(), "utf8");
    expect(await jevStatus()).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false });
    const fetchImpl = vi.fn(async () => okResponse({}));
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl)).toEqual({ ok: false, reason: "not-enabled" });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await readFile(settingsPath(), "utf8")).toBe(before);

    await writeStored({ apiKey: KEY, mode: "jev" });
    const beforeJev = await readFile(settingsPath(), "utf8");
    expect(await jevStatus()).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "jev", debug: false });
    const fetchJev = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe(JEV_ENDPOINT);
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
      expect(JSON.parse(String(init?.body)).model).toBe(DEFAULT_JEV_MODEL);
      return okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } });
    });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchJev))
      .toEqual({ ok: true, botId: "bot-1", confidence: 0.95 });
    expect(await readFile(settingsPath(), "utf8")).toBe(beforeJev);

    for (const stored of [{}, { apiKey: null }, { mode: "future" }, { apiKey: KEY, mode: "future" }, { apiKey: KEY, mode: "bot" }]) {
      await writeStored(stored);
      const raw = await readFile(settingsPath(), "utf8");
      expect(await jevStatus()).toEqual(stored.apiKey ? { configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: DEFAULT_JEV_MODEL, mode: "admin", debug: false } : DEFAULT_STATUS);
      expect(await readFile(settingsPath(), "utf8")).toBe(raw);
    }
    await writeStored({});
    expect(await readFile(settingsPath(), "utf8")).toBe("{}");
  });

  it("normalizes API roots, appends /systemone once and preserves the saved model", async () => {
    const cases: [string, string][] = [
      ["https://api.typesafe.ai", "https://api.typesafe.ai/v1"],
      ["https://api.typesafe.ai/", "https://api.typesafe.ai/v1"],
      ["https://api.typesafe.ai/v1/", "https://api.typesafe.ai/v1"],
      ["http://127.0.0.1:3425", "http://127.0.0.1:3425/v1"],
      ["http://127.0.0.1:3425/v1/", "http://127.0.0.1:3425/v1"],
      ["http://127.0.0.1:3425/gateway/", "http://127.0.0.1:3425/gateway"],
      ["http://[::1]:3425/v1/", "http://[::1]:3425/v1"],
      ["http://localhost:3425/", "http://localhost:3425/v1"],
    ];
    for (const [input, expected] of cases) expect(normalizeJevBaseUrl(input)).toBe(expected);
    expect(jevSystemOneEndpoint("http://127.0.0.1:3425")).toBe("http://127.0.0.1:3425/v1/systemone");
    expect(jevSystemOneEndpoint("http://127.0.0.1:3425/v1/")).toBe("http://127.0.0.1:3425/v1/systemone");
    expect(jevSystemOneEndpoint("http://127.0.0.1:3425/gateway")).toBe("http://127.0.0.1:3425/gateway/systemone");
    expect(jevSystemOneEndpoint("http://127.0.0.1:3425/v1/systemone")).toBeNull();
    expect(JEV_ENDPOINT).toBe("https://api.typesafe.ai/v1/systemone");
    expect(normalizeJevModel("typesafe/jev-latest")).toBe("typesafe/jev-latest");

    expect(await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1/", model: "typesafe/jev-latest" }))
      .toEqual({ configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "typesafe/jev-latest", mode: "admin", debug: false });
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:3425/v1/systemone");
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
      const body = JSON.parse(String(init?.body)) as { model: string; state: string };
      expect(body.model).toBe("typesafe/jev-latest");
      expect(body.state).toBe("hi");
      return okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } });
    });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl)).toEqual({ ok: false, reason: "not-enabled" });
    expect(fetchImpl).not.toHaveBeenCalled();
    await setJevMode("jev");
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl))
      .toMatchObject({ ok: true, botId: "bot-1" });
  });

  it("reuses the key only for the same normalized base URL and preserves old settings when a save fails", async () => {
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/first" });
    const first = await readFile(settingsPath(), "utf8");
    expect(JSON.parse(first)).toEqual({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/first", mode: "admin", debug: false });

    expect(await saveJevKey({ apiKey: "", baseUrl: "http://127.0.0.1:3425/v1/", model: "provider/second" }))
      .toEqual({ configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/second", mode: "admin", debug: false });
    const afterModel = await readFile(settingsPath(), "utf8");
    expect(JSON.parse(afterModel)).toEqual({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/second", mode: "admin", debug: false });

    for (const baseUrl of ["http://127.0.0.1:3426/v1", "http://127.0.0.1:3425/gateway", "http://localhost:3425/v1"]) {
      await expect(saveJevKey({ apiKey: "", baseUrl, model: "provider/second" }))
        .rejects.toThrow("Enter the Jev API key again when changing the base URL.");
    }
    for (const model of ["bad model", "bad\nmodel", "model\\x", "model?x", "a".repeat(201)]) {
      await expect(saveJevKey({ apiKey: "", baseUrl: "http://127.0.0.1:3425/v1", model }))
        .rejects.toThrow("Enter a valid Jev model.");
    }
    expect(await readFile(settingsPath(), "utf8")).toBe(afterModel);
    expect(await jevStatus()).toEqual({ configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/second", mode: "admin", debug: false });

    await setJevMode("jev");
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:3425/v1/systemone");
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
      expect(JSON.parse(String(init?.body)).model).toBe("provider/second");
      return okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } });
    });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl))
      .toMatchObject({ ok: true });

    expect(await saveJevKey({ apiKey: KEY_3, baseUrl: "http://127.0.0.1:3425/gateway", model: "provider/third" }))
      .toMatchObject({ configured: true, mode: "jev" });
    const fetchNew = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:3425/gateway/systemone");
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY_3}`);
      expect(JSON.stringify(init)).not.toContain(KEY);
      return okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } });
    });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchNew))
      .toMatchObject({ ok: true });
  });

  it("keeps legacy key-only saves on an official endpoint and rejects a moved endpoint", async () => {
    await saveJevKey({ apiKey: KEY, baseUrl: DEFAULT_JEV_BASE_URL, model: "provider/model" });
    expect(await saveJevKey(KEY_2)).toEqual({ configured: true, baseUrl: DEFAULT_JEV_BASE_URL, model: "provider/model", mode: "admin", debug: false });
    expect(JSON.parse(await readFile(settingsPath(), "utf8"))).toMatchObject({ apiKey: KEY_2, mode: "admin" });

    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model" });
    const before = await readFile(settingsPath(), "utf8");
    await expect(saveJevKey(KEY_3)).rejects.toThrow("Reopen Jev settings and enter the base URL and model again.");
    await expect(saveJevKey({ apiKey: KEY_3 })).rejects.toThrow("Reopen Jev settings and enter the base URL and model again.");
    await expect(saveJevKey({})).rejects.toThrow("Enter a valid Jev API key.");
    await expect(saveJevKey({ apiKey: "" })).rejects.toThrow("Enter a valid Jev API key.");
    await expect(saveJevKey({ apiKey: KEY_3, baseUrl: "http://127.0.0.1:3425/v1" })).rejects.toThrow("Enter a valid Jev model.");
    expect(await readFile(settingsPath(), "utf8")).toBe(before);
    expect(await jevStatus()).toEqual({ configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: "admin", debug: false });
  });

  it("removes the key, preserves safe settings, returns to AdminBot and does not auto-enable on re-save", async () => {
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model" });
    await setJevMode("jev");
    expect(await removeJevKey()).toEqual({ configured: false, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: "admin", debug: false });
    const status = await jevStatus();
    expect(status).toEqual({ configured: false, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: "admin", debug: false });
    expect(JSON.stringify(status)).not.toContain(KEY);
    const fetchImpl = vi.fn(async () => okResponse({}));
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl))
      .toEqual({ ok: false, reason: "not-enabled" });
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(saveJevKey({ baseUrl: "http://127.0.0.1:3425/v1", model: "provider/next" }))
      .rejects.toThrow("Enter a valid Jev API key.");
    expect(await saveJevKey({ apiKey: KEY_3, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/next" }))
      .toEqual({ configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/next", mode: "admin", debug: false });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl)).toEqual({ ok: false, reason: "not-enabled" });
    expect(fetchImpl).not.toHaveBeenCalled();
    await setJevMode("jev");
    const okFetch = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } }));
    expect(await routeWithJev(hostWith(settings()), routeInput, okFetch)).toMatchObject({ ok: true, botId: "bot-1" });
  });

  it("treats a stored Jev mode without a key as AdminBot and blocks enabling it", async () => {
    await writeStored({ mode: "jev", baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model" });
    expect(await jevStatus()).toEqual({ configured: false, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: "admin", debug: false });
    await expect(setJevMode("jev")).rejects.toThrow("Save a Jev API key before enabling Jev routing.");
    const fetchImpl = vi.fn(async () => okResponse({}));
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl)).toEqual({ ok: false, reason: "not-configured" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects unsafe or malformed endpoints and models without writing settings", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no network"); });
    try {
      const badUrls = [
        "",
        " ",
        "http://example.com/v1",
        "http://127.0.0.2:3425/v1",
        "http://127.1:3425/v1",
        "http://2130706433:3425/v1",
        "http://0x7f000001:3425/v1",
        "http://127.0.0.1.:3425/v1",
        "http://[0:0:0:0:0:0:0:1]:3425/v1",
        "http://localhost.evil.com:3425/v1",
        "http://127.0.0.1.evil.com:3425/v1",
        "http://localhost.:3425/v1",
        "http://localhost@evil.example/v1",
        "https:api.typesafe.ai/v1",
        "https:///v1",
        "https://user:example@api.typesafe.ai/v1",
        "https://@api.typesafe.ai/v1",
        "https://api.typesafe.ai/v1?x=1",
        "https://api.typesafe.ai/v1#frag",
        "https://api.typesafe.ai/v1\n",
        "https://api.typesafe.ai\\@evil.example/v1",
        "ftp://127.0.0.1/v1",
        "file:///tmp/jev",
        "javascript:alert(1)",
        "https://api.typesafe.ai/v1/systemone",
        "https://api.typesafe.ai/v1/systemone/",
        "https://api.typesafe.ai/" + "a".repeat(2100),
      ];
      for (const baseUrl of badUrls) {
        await expect(saveJevKey({ apiKey: KEY, baseUrl, model: "jev-latest" }))
          .rejects.toThrow("Enter a valid Jev API base URL.");
      }
      for (const model of ["", " ", "bad model", "bad\nmodel", "bad\\model", "bad?model", "bad#model", "a".repeat(201)]) {
        await expect(saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model }))
          .rejects.toThrow("Enter a valid Jev model.");
      }
      expect(await jevStatus()).toEqual(DEFAULT_STATUS);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("saves, loads and removes settings without network probes", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => { throw new Error("no network"); });
    try {
      await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model" });
      await setJevMode("jev");
      await jevStatus();
      await setJevMode("admin");
      await removeJevKey();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("fails closed on invalid or damaged stored settings instead of sending the saved key to defaults", async () => {
    const bad = [
      { apiKey: KEY, baseUrl: "http://127.0.0.2:3425/v1" },
      { apiKey: KEY, baseUrl: "https://api.typesafe.ai/v1/systemone" },
      { apiKey: KEY, baseUrl: "https://api.typesafe.ai/v1?x=1" },
      { apiKey: KEY, baseUrl: "" },
      { apiKey: KEY, baseUrl: null },
      { apiKey: KEY, baseUrl: DEFAULT_JEV_BASE_URL, model: "" },
      { apiKey: KEY, model: "bad model" },
    ];
    for (const stored of bad) {
      await writeStored(stored);
      const before = await readFile(settingsPath(), "utf8");
      const fetchImpl = vi.fn(async () => okResponse({}));
      expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl))
        .toEqual({ ok: false, reason: "unavailable" });
      expect(fetchImpl).not.toHaveBeenCalled();
      await expect(jevStatus()).rejects.toThrow(/^Couldn't read the Jev settings\.$/);
      await expect(saveJevKey(KEY_2)).rejects.toThrow("Couldn't update the Jev settings.");
      expect(await readFile(settingsPath(), "utf8")).toBe(before);
      expect(await jevRoutingMode()).toBe("admin");
    }
    await writeFile(settingsPath(), "{broken", "utf8");
    expect(await jevRoutingMode()).toBe("admin");
    expect(await routeWithJev(hostWith(settings()), routeInput, vi.fn(async () => okResponse({}))))
      .toEqual({ ok: false, reason: "unavailable" });
    await expect(jevStatus()).rejects.toThrow(/^Couldn't read the Jev settings\.$/);
    await expect(setJevMode("jev")).rejects.toThrow("Couldn't update the Jev settings.");
    expect(await readFile(settingsPath(), "utf8")).toBe("{broken");
  });

  it("compares the base URL atomically inside the serialized settings update", async () => {
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model" });
    const results = await Promise.allSettled([
      saveJevKey({ apiKey: KEY_3, baseUrl: "http://127.0.0.1:3426/v1", model: "provider/model" }),
      saveJevKey({ baseUrl: "http://127.0.0.1:3427/v1", model: "provider/model" }),
    ]);
    expect(results.map((entry) => entry.status)).toEqual(["fulfilled", "rejected"]);
    expect((results[1] as PromiseRejectedResult).reason.message).toBe("Enter the Jev API key again when changing the base URL.");
    expect(await jevStatus()).toEqual({ configured: true, baseUrl: "http://127.0.0.1:3426/v1", model: "provider/model", mode: "admin", debug: false });
  });

  it("serializes mode validation with saves so enabling without a key cannot race a key save", async () => {
    const [enable, save] = await Promise.allSettled([
      setJevMode("jev"),
      saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model" }),
    ]);
    expect(enable.status).toBe("rejected");
    expect((enable as PromiseRejectedResult).reason.message).toBe("Save a Jev API key before enabling Jev routing.");
    expect(save.status).toBe("fulfilled");
    expect(await jevStatus()).toEqual({ configured: true, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model", mode: "admin", debug: false });
  });
});

describe("server Jev routing", () => {
  it("never calls Jev or the network in AdminBot mode even with a saved key", async () => {
    await saveJevKey(KEY);
    const fetchImpl = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } }));
    const values = settings();
    (values.groupChats![0] as unknown as { routing: unknown }).routing = { mode: "jev" };
    expect(await routeWithJev(hostWith(values), routeInput, fetchImpl)).toEqual({ ok: false, reason: "not-enabled" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("ignores legacy per-room routing fields when Jev is explicitly enabled", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const values = settings();
    (values.groupChats![0] as unknown as { routing: unknown }).routing = { mode: "owner" };
    const fetchImpl = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.9 } } }));
    expect(await routeWithJev(hostWith(values), routeInput, fetchImpl))
      .toEqual({ ok: true, botId: "bot-2", confidence: 0.9 });
  });

  it("posts only the current body to the configured endpoint with a Bearer key and no redirects", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const secret = "sk-" + "abc123".repeat(4);
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe(JEV_ENDPOINT);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
      const body = JSON.parse(String(init?.body)) as { model: string; state: string; questions: Record<string, unknown> };
      expect(body.model).toBe("jev-latest");
      expect(body.state).toBe("帮我看下 token [redacted]");
      expect(JSON.stringify(body)).not.toContain("Alice");
      expect(JSON.stringify(body)).not.toContain("Bobby");
      expect(JSON.stringify(body)).not.toContain("bot-1");
      expect(JSON.stringify(body)).not.toContain("bot-2");
      expect(JSON.stringify(body)).not.toContain(secret);
      return okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.91 } } });
    });
    const result = await routeWithJev(hostWith(settings()), { ...routeInput, text: `帮我看下 token ${secret}` }, fetchImpl);
    expect(result).toEqual({ ok: true, botId: "bot-2", confidence: 0.91 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("never calls Jev for task, missing, follow-up or named requests once enabled", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const fetchImpl = vi.fn(async () => okResponse({}));
    const taskValues = settings();
    taskValues.groupChats![0]!.threads[0]!.taskId = "task-1";
    expect(await routeWithJev(hostWith(taskValues), routeInput, fetchImpl)).toEqual({ ok: false, reason: "task-topic" });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, roomId: "missing" }, fetchImpl)).toEqual({ ok: false, reason: "room-missing" });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, threadId: "missing" }, fetchImpl)).toEqual({ ok: false, reason: "thread-missing" });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, text: "再跑一次" }, fetchImpl)).toEqual({ ok: false, reason: "follow-up" });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, text: "继续", hasQuote: true }, fetchImpl)).toEqual({ ok: false, reason: "follow-up" });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, text: "@Alice 帮我看下" }, fetchImpl)).toEqual({ ok: false, reason: "named" });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, text: "@everyone 帮我看下" }, fetchImpl)).toEqual({ ok: false, reason: "named" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not call Jev for a single owner candidate but still guards named messages by room members", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const fetchImpl = vi.fn(async () => okResponse({}));
    const single = settings();
    single.bots[1] = { ...single.bots[1]!, archived: true };
    expect(await routeWithJev(hostWith(single), routeInput, fetchImpl)).toEqual({ ok: false, reason: "single-candidate" });
    expect(await routeWithJev(hostWith(single), { ...routeInput, text: "@Bobby 帮我看下" }, fetchImpl)).toEqual({ ok: false, reason: "named" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("falls back without calling Jev when no key or no candidate is active", async () => {
    const fetchImpl = vi.fn(async () => okResponse({}));
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl)).toEqual({ ok: false, reason: "not-enabled" });
    await writeStored({ mode: "jev" });
    expect(await jevStatus()).toMatchObject({ configured: false, mode: "admin" });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl)).toEqual({ ok: false, reason: "not-configured" });
    await saveJevKey(KEY);
    await setJevMode("jev");
    const archived = settings();
    archived.bots = archived.bots.map((bot) => ({ ...bot, archived: true }));
    expect(await routeWithJev(hostWith(archived), routeInput, fetchImpl)).toEqual({ ok: false, reason: "no-candidates" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("skips archived and remote bots and only accepts active room candidates", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const values = settings();
    values.bots[0] = { ...values.bots[0]!, archived: true };
    values.bots[1] = { ...values.bots[1]!, hostId: "other-host" };
    expect(await routeWithJev(hostWith(values), routeInput, vi.fn(async () => okResponse({}))))
      .toEqual({ ok: false, reason: "no-candidates" });
  });

  it("treats a member whose hostId is this host's server id as local", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const values = settings();
    values.bots[0] = { ...values.bots[0]!, hostId: "local-host" };
    values.bots[1] = { ...values.bots[1]!, hostId: "other-host" };
    values.groups = [{ id: "team-1", name: "Team", logo: null, leadId: "bot-2", memberIds: ["bot-1", "bot-2"], instructions: "", createdAt: NOW, updatedAt: NOW }];
    values.groupChats![0]!.groupId = "team-1";
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } }));
    expect(await routeWithJev(hostWith(values, "local-host"), routeInput, fetchImpl))
      .toEqual({ ok: true, botId: "bot-1", confidence: 0.95 });
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as { questions: { route: { criteria: Record<string, string> } } };
    expect(Object.keys(body.questions.route.criteria).sort()).toEqual(["cannot_route", "option_1"]);
  });

  it("re-checks the room, topic and target after the Jev call before returning a winner", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const values = settings();
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const fetchImpl = vi.fn(async () => {
      started();
      await gate;
      return okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } });
    });
    const pending = routeWithJev(hostWith(values), routeInput, fetchImpl);
    await startedPromise;
    values.bots[1] = { ...values.bots[1]!, archived: true };
    release();
    expect(await pending).toEqual({ ok: false, reason: "target-unavailable" });

    values.bots[1] = { ...values.bots[1]!, archived: false };
    const fetchOk = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } }));
    expect(await routeWithJev(hostWith(values), routeInput, fetchOk)).toMatchObject({ ok: true, botId: "bot-2" });
  });

  it.each(["before-fetch", "during-fetch", "after-fetch"] as const)(
    "discards a stale route when Jev is closed and reopened during the %s window",
    async (window) => {
      await saveJevKey(KEY);
      await setJevMode("jev");
      const values = settings();
      const host = hostWith(values);
      let releaseValues!: () => void;
      let valuesBlocked!: () => void;
      const valuesGate = new Promise<void>((resolve) => { releaseValues = resolve; });
      const blockedPromise = new Promise<void>((resolve) => { valuesBlocked = resolve; });
      let releaseFetch!: () => void;
      let fetchStarted!: () => void;
      const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
      const fetchStartedPromise = new Promise<void>((resolve) => { fetchStarted = resolve; });
      const originalValues = host.values.bind(host);
      let sent = false;
      host.values = async () => {
        if (window === "before-fetch" || (window === "after-fetch" && sent)) {
          valuesBlocked();
          await valuesGate;
        }
        return originalValues();
      };
      const fetchImpl = vi.fn(async () => {
        sent = true;
        if (window === "during-fetch") {
          fetchStarted();
          await fetchGate;
        }
        return okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } });
      });
      const pending = routeWithJev(host, routeInput, fetchImpl);
      if (window === "before-fetch" || window === "after-fetch") {
        await blockedPromise;
      } else {
        await fetchStartedPromise;
      }
      await setJevMode("admin");
      await setJevMode("jev");
      if (window === "during-fetch") releaseFetch();
      else releaseValues();
      expect(await pending).toEqual({ ok: false, reason: "unavailable" });
      expect(fetchImpl).toHaveBeenCalledTimes(window === "before-fetch" ? 0 : 1);
    },
  );

  it("does not follow a base URL and key change that lands after the request started", async () => {
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/old" });
    await setJevMode("jev");
    const host = hostWith(settings());
    let releaseValues!: () => void;
    let valuesBlocked!: () => void;
    const valuesGate = new Promise<void>((resolve) => { releaseValues = resolve; });
    const blockedPromise = new Promise<void>((resolve) => { valuesBlocked = resolve; });
    const originalValues = host.values.bind(host);
    let valueCalls = 0;
    host.values = async () => {
      valueCalls += 1;
      if (valueCalls === 1) {
        valuesBlocked();
        await valuesGate;
      }
      return originalValues();
    };
    const fetchImpl = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } }));
    const pending = routeWithJev(host, routeInput, fetchImpl);
    await blockedPromise;
    await saveJevKey({ apiKey: KEY_2, baseUrl: "http://127.0.0.1:3426/v1", model: "provider/new" });
    releaseValues();
    expect(await pending).toEqual({ ok: false, reason: "unavailable" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not leak the original read exception", async () => {
    await saveJevKey(KEY);
    await writeFile(settingsPath(), "{broken", "utf8");
    expect(await routeWithJev(hostWith(settings()), routeInput, vi.fn(async () => okResponse({}))))
      .toEqual({ ok: false, reason: "unavailable" });
    await expect(jevStatus()).rejects.toThrow(/^Couldn't read the Jev settings\.$/);
    await expect(saveJevKey(KEY)).rejects.toThrow("Couldn't update the Jev settings.");
  });

  it("uses only saved settings when a route request tries to override the mode, address or model", async () => {
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/saved" });
    await setJevMode("jev");
    const input = {
      ...routeInput,
      mode: "admin", baseUrl: "http://127.0.0.1:9999/v1", model: "provider/override",
    };
    expect(jevRouteRpc.input.parse(input)).toEqual(routeInput);
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe("http://127.0.0.1:3425/v1/systemone");
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
      expect(JSON.parse(String(init?.body)).model).toBe("provider/saved");
      return okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.95 } } });
    });
    expect(await routeWithJev(hostWith(settings()), input as never, fetchImpl)).toMatchObject({ ok: true, botId: "bot-1" });
  });

  it("sanitizes raw history before sending, including nested seeds, quotes, cards and placeholders", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const values = settings();
    const room = values.groupChats![0]!;
    const bot = values.bots[0]!;
    const inner = groupPrompt({ chat: room, self: bot, bots: values.bots, history: [], text: "BLOCK-OTHER" });
    const seed = contextSeedText([{
      agentId: "fake", title: "Importer", provider: "claude", cwd: "/tmp", projectName: "Demo", workspaceName: "Main",
      updatedAt: NOW, summary: inner, recentSummary: "BLOCK-RECENT", summarySource: "local", importedAt: NOW,
    }]);
    const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { state: string };
      expect(body.state).toContain("User: FOUR-7");
      expect(body.state).toContain("User: 帮我看下发布");
      expect(body.state).toContain("User: SAFE-NEXT");
      expect(body.state).not.toContain("BLOCK-");
      expect(body.state).not.toContain("无文字内容");
      expect(body.state).not.toContain("attached files");
      expect(body.state).toContain("Current user message:\n当前问题");
      return okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } });
    });
    const history = [
      { role: "user", text: "> 引用消息：\n> BLOCK-QUOTE\n\nFOUR-7" },
      { role: "user", text: "（无文字内容）" },
      { role: "user", text: seed },
      { role: "user", text: groupPrompt({ chat: room, self: bot, bots: values.bots, history: [], text: "帮我看下发布\n（有图片下载失败）" }) },
      { role: "user", text: "_" },
      { role: "assistant", text: "reply" },
      { role: "user", text: "SAFE-NEXT" },
    ];
    expect(await routeWithJev(hostWith(values), { ...routeInput, text: "当前问题", history: history as never }, fetchImpl))
      .toMatchObject({ ok: true, botId: "bot-2" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("loads history lazily only when Jev is needed and falls back to the current body on loader errors", async () => {
    await saveJevKey(KEY);
    const fetchImpl = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } }));
    const loadHistory = vi.fn(async () => [{ role: "user" as const, text: "earlier" }]);
    const options = { loadHistory };
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchImpl, options)).toEqual({ ok: false, reason: "not-enabled" });
    expect(loadHistory).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    await setJevMode("jev");
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, text: "@Alice 帮我看下" }, fetchImpl, options)).toEqual({ ok: false, reason: "named" });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, text: "再跑一次" }, fetchImpl, options)).toEqual({ ok: false, reason: "follow-up" });
    const single = settings();
    single.bots[1] = { ...single.bots[1]!, archived: true };
    expect(await routeWithJev(hostWith(single), routeInput, fetchImpl, options)).toEqual({ ok: false, reason: "single-candidate" });
    expect(loadHistory).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    const fetchWithHistory = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { state: string };
      expect(body.state).toContain("User: earlier");
      expect(body.state).toContain("Current user message:\nhi");
      return okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } });
    });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchWithHistory, options)).toMatchObject({ ok: true, botId: "bot-2" });
    expect(loadHistory).toHaveBeenCalledTimes(1);

    const failingLoader = vi.fn(async () => { throw new Error("BLOCK-LOADER-ERROR"); });
    const fetchAfterError = vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { state: string };
      expect(body.state).toBe("hi");
      expect(JSON.stringify(body)).not.toContain("BLOCK-LOADER-ERROR");
      return okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } });
    });
    expect(await routeWithJev(hostWith(settings()), routeInput, fetchAfterError, { loadHistory: failingLoader })).toMatchObject({ ok: true, botId: "bot-2" });
    expect(failingLoader).toHaveBeenCalledTimes(1);
  });

  it("discards a route when Jev is disabled or its endpoint changes while history is loading", async () => {
    await saveJevKey({ apiKey: KEY, baseUrl: "http://127.0.0.1:3425/v1", model: "provider/model" });
    await setJevMode("jev");
    for (const change of ["disable", "move"] as const) {
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const startedPromise = new Promise<void>((resolve) => { started = resolve; });
      const fetchImpl = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } }));
      const pending = routeWithJev(hostWith(settings()), routeInput, fetchImpl, {
        loadHistory: async () => {
          started();
          await gate;
          return [{ role: "user", text: "stale" }];
        },
      });
      await startedPromise;
      if (change === "disable") await setJevMode("admin");
      else await saveJevKey({ apiKey: KEY_2, baseUrl: "http://127.0.0.1:3426/v1", model: "provider/new" });
      release();
      expect(await pending).toEqual({ ok: false, reason: change === "disable" ? "not-enabled" : "unavailable" });
      expect(fetchImpl).not.toHaveBeenCalled();
      await setJevMode("jev");
    }
  });

  it("keeps history out of routing debug records", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    await setJevDebug(true);
    clearJevDebug();
    const fetchImpl = vi.fn(async () => okResponse({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.95 } } }));
    const result = await routeWithJev(hostWith(settings()), { ...routeInput, text: "CURRENT-SECRET-TEXT", history: [{ role: "user", text: "HISTORY-SECRET-TEXT" }] }, fetchImpl);
    expect(result.ok).toBe(true);
    const serialized = JSON.stringify(listJevDebugDecisions("room-1", "thread-1"));
    expect(serialized).not.toContain("CURRENT-SECRET-TEXT");
    expect(serialized).not.toContain("HISTORY-SECRET-TEXT");
    await setJevDebug(false);
  });

  it("maps low confidence, invalid answers, HTTP errors and timeouts to fallback reasons", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const host = hostWith(settings());
    expect(await routeWithJev(host, routeInput, async () => okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 0.2 } } })))
      .toEqual({ ok: false, reason: "low-confidence" });
    expect(await routeWithJev(host, routeInput, async () => okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 2 } } })))
      .toEqual({ ok: false, reason: "invalid" });
    expect(await routeWithJev(host, routeInput, async () => okResponse({ answers: { route: { type: "choice", choice: "cannot_route", confidence: 1 } } })))
      .toEqual({ ok: false, reason: "fallback" });
    expect(await routeWithJev(host, routeInput, async () => new Response("no", { status: 500 })))
      .toEqual({ ok: false, reason: "http" });
    expect(await routeWithJev(host, routeInput, async () => { throw Object.assign(new Error("slow"), { name: "TimeoutError" }); }))
      .toEqual({ ok: false, reason: "timeout" });
    expect(await routeWithJev(host, routeInput, async () => { throw new Error("offline"); }))
      .toEqual({ ok: false, reason: "http" });
    expect(await routeWithJev(host, routeInput, async () => okResponse({ answers: { route: { type: "choice", choice: "option_1", confidence: 1 } } })))
      .toEqual({ ok: true, botId: "bot-1", confidence: 1 });
  });

  it("stops oversized responses at the byte limit, cancels the body and never returns its content", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("x".repeat(70 * 1024))); },
      cancel() { cancelled = true; },
    });
    const result = await routeWithJev(hostWith(settings()), routeInput, async () => ({ ok: true, status: 200, body: stream } as unknown as Response));
    expect(result).toEqual({ ok: false, reason: "invalid" });
    expect(cancelled).toBe(true);
  });
});

function todoSettings(): BotSettingsValues {
  const values = settings();
  const third = makeBot({ id: "bot-3", name: "Cara", title: "Reviewer", description: "Checks releases" });
  values.bots.push(third);
  values.groupChats![0]!.members.push({ botId: third.id });
  values.groupChats![0]!.threads[0]!.members.push({ botId: third.id, agentId: null });
  return values;
}

const todoInput = {
  roomId: "room-1",
  threadId: "thread-1",
  botId: "bot-1",
  agentId: "thread-1-agent-1",
  reply: "开发完成",
  prompt: "完成之后交测试验证",
};

describe.each(["route", "todo"] as const)("Jev %s preflight", (kind) => {
  it.each([
    "room removed", "thread removed", "task", "room member", "thread member", "empty roster", "order",
    "agent", "archived", "remote", "role", "duty", "host changed", "host unavailable", "settings unavailable", "removed during host lookup",
    "unrelated changes",
  ])("rechecks the snapshot after loading history: %s", async (change) => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    await setJevDebug(true);
    const values = todoSettings();
    const room = values.groupChats![0]!;
    const thread = room.threads[0]!;
    const member = values.bots[1]!;
    const host = hostWith(values);
    const loadHistory = vi.fn(async () => {
      switch (change) {
        case "room removed": values.groupChats = []; break;
        case "thread removed": room.threads = []; break;
        case "task": thread.taskId = "task-1"; break;
        case "room member": room.members.splice(1, 1); break;
        case "thread member": thread.members.splice(1, 1); break;
        case "empty roster": thread.members = []; break;
        case "order": thread.members.reverse(); break;
        case "agent": thread.members[1]!.agentId = "replacement"; break;
        case "archived": member.archived = true; break;
        case "remote": member.hostId = "other"; break;
        case "role": member.title = "New role"; break;
        case "duty": member.description = "Different duties"; break;
        case "host changed": host.localServerId = async () => "another"; break;
        case "host unavailable": host.localServerId = async () => { throw new Error("unavailable"); }; break;
        case "settings unavailable": host.values = async () => null; break;
        case "removed during host lookup":
          host.values = async () => structuredClone(values);
          host.localServerId = async () => {
            await Promise.resolve();
            values.groupChats = [];
            return null;
          };
          break;
        case "unrelated changes":
          room.updatedAt = "2026-12-29T12:00:00.000Z";
          values.bots.push(makeBot({ id: "unrelated" }));
          host.values = async () => structuredClone(values);
          await setJevDebug(false);
          break;
      }
      return [{ role: "user" as const, text: "earlier" }];
    });
    const fetchImpl = vi.fn(async () => okResponse({ answers: {
      route: { type: "choice", choice: "option_2", confidence: 0.95 },
      todo: { type: "choice", choice: "needs_action", confidence: 0.95 },
      assignee: { type: "choice", choice: "option_1", confidence: 0.95 },
    } }));
    const result = kind === "route"
      ? await routeWithJev(host, routeInput, fetchImpl, { loadHistory })
      : await evaluateJevTodo(host, todoInput, fetchImpl, { loadHistory });
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(change === "unrelated changes" ? 1 : 0);
    expect(result).not.toHaveProperty("traceId");
    expect(result).toMatchObject(change === "unrelated changes" ? { ok: true, botId: "bot-2" } : { ok: false });
  });
});

describe("Jev pending-todo check", () => {
  it("posts the current request, separated final reply and option-labeled history, then assigns one valid member", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const values = todoSettings();
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      expect(url).toBe(JEV_ENDPOINT);
      expect((init?.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
      const body = JSON.parse(String(init?.body)) as {
        state: string;
        questions: { todo: { criteria: Record<string, string>; instructions: string }; assignee: { criteria: Record<string, string> } };
      };
      expect(body.state).toContain("Current request that this reply answers:\n完成之后交测试验证\n\nCurrent final reply to evaluate:\n开发完成");
      expect(body.state).toContain("Assistant (option_1): 早期回复");
      expect(body.state).toContain("User: 早期问题");
      expect(body.state).not.toContain("bot-1");
      expect(body.state).not.toContain("bot-2");
      expect(body.state).not.toContain("bot-3");
      expect(body.state).not.toContain("Alice");
      expect(body.questions.todo.criteria).toHaveProperty("needs_action");
      expect(body.questions.todo.instructions).toContain("current request");
      expect(Object.keys(body.questions.assignee.criteria).sort()).toEqual(["cannot_route", "option_1", "option_2"]);
      return okResponse({
        answers: {
          todo: { type: "choice", choice: "needs_action", confidence: 0.9 },
          assignee: { type: "choice", choice: "option_2", confidence: 0.85 },
        },
      });
    });
    const loadHistory = vi.fn(async () => [
      { role: "user" as const, text: "早期问题" },
      { role: "assistant" as const, text: "早期回复", option: "option_1" },
    ]);
    expect(await evaluateJevTodo(hostWith(values), todoInput, fetchImpl, { loadHistory }))
      .toEqual({ ok: true, kind: "assign", botId: "bot-3", confidence: 0.85 });
    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("returns fallback for an uncertain assignee, and never dispatches done, waiting, unclear or invalid answers", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const host = hostWith(todoSettings());
    const todoResponse = (todo: string, todoConfidence: number, assignee: string, assigneeConfidence: number) =>
      okResponse({
        answers: {
          todo: { type: "choice", choice: todo, confidence: todoConfidence },
          assignee: { type: "choice", choice: assignee, confidence: assigneeConfidence },
        },
      });
    expect(await evaluateJevTodo(host, todoInput, async () => todoResponse("needs_action", 0.9, "option_1", 0.79)))
      .toEqual({ ok: true, kind: "fallback" });
    expect(await evaluateJevTodo(host, todoInput, async () => todoResponse("needs_action", 0.9, "cannot_route", 0.95)))
      .toEqual({ ok: true, kind: "fallback" });
    expect(await evaluateJevTodo(host, todoInput, async () => todoResponse("done", 0.95, "option_1", 0.1)))
      .toEqual({ ok: false, reason: "done" });
    expect(await evaluateJevTodo(host, todoInput, async () => todoResponse("waiting_user", 0.95, "option_1", 0.95)))
      .toEqual({ ok: false, reason: "waiting_user" });
    expect(await evaluateJevTodo(host, todoInput, async () => todoResponse("needs_action", 0.79, "option_1", 0.99)))
      .toEqual({ ok: false, reason: "unclear" });
    expect(await evaluateJevTodo(host, todoInput, async () => todoResponse("needs_action", 0.9, "option_9", 0.99)))
      .toEqual({ ok: false, reason: "invalid" });
    expect(await evaluateJevTodo(host, todoInput, async () => okResponse({ answers: {} })))
      .toEqual({ ok: false, reason: "invalid" });
    expect(await evaluateJevTodo(host, todoInput, async () => new Response("no", { status: 500 })))
      .toEqual({ ok: false, reason: "http" });
    expect(await evaluateJevTodo(host, todoInput, async () => { throw new Error("BLOCK-RAW-ERROR"); }))
      .toEqual({ ok: false, reason: "http" });
  });

  it("never sends without an effective key or settings, and revalidates mode and target after waiting", async () => {
    const fetchImpl = vi.fn(async () => okResponse({}));
    const loadHistory = vi.fn(async () => []);
    expect(await evaluateJevTodo(hostWith(todoSettings()), todoInput, fetchImpl, { loadHistory }))
      .toEqual({ ok: false, reason: "not-enabled" });
    await writeStored({ mode: "jev" });
    expect(await evaluateJevTodo(hostWith(todoSettings()), todoInput, fetchImpl, { loadHistory }))
      .toEqual({ ok: false, reason: "not-configured" });
    await writeStored({ apiKey: "bad key", mode: "jev" });
    expect(await evaluateJevTodo(hostWith(todoSettings()), todoInput, fetchImpl, { loadHistory }))
      .toEqual({ ok: false, reason: "unavailable" });
    expect(loadHistory).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();

    await writeStored({ apiKey: KEY, mode: "jev" });
    const taskValues = todoSettings();
    taskValues.groupChats![0]!.threads[0]!.taskId = "task-1";
    expect(await evaluateJevTodo(hostWith(taskValues), todoInput, fetchImpl, { loadHistory }))
      .toEqual({ ok: false, reason: "task-topic" });

    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    const waitingFetch = vi.fn(async () => {
      started();
      await gate;
      return okResponse({
        answers: {
          todo: { type: "choice", choice: "needs_action", confidence: 0.9 },
          assignee: { type: "choice", choice: "option_2", confidence: 0.95 },
        },
      });
    });
    const pending = evaluateJevTodo(hostWith(todoSettings()), todoInput, waitingFetch);
    await startedPromise;
    await setJevMode("admin");
    release();
    expect(await pending).toEqual({ ok: false, reason: "not-enabled" });

    await setJevMode("jev");
    const mutable = todoSettings();
    let releaseTarget!: () => void;
    let startedTarget!: () => void;
    const targetGate = new Promise<void>((resolve) => { releaseTarget = resolve; });
    const startedTargetPromise = new Promise<void>((resolve) => { startedTarget = resolve; });
    const targetFetch = vi.fn(async () => {
      startedTarget();
      await targetGate;
      return okResponse({
        answers: {
          todo: { type: "choice", choice: "needs_action", confidence: 0.9 },
          assignee: { type: "choice", choice: "option_2", confidence: 0.95 },
        },
      });
    });
    const targetPending = evaluateJevTodo(hostWith(mutable), todoInput, targetFetch);
    await startedTargetPromise;
    mutable.bots.find((bot) => bot.id === "bot-3")!.archived = true;
    releaseTarget();
    expect(await targetPending).toEqual({ ok: false, reason: "target-unavailable" });
    expect(JSON.stringify(await targetPending)).not.toContain("BLOCK-");
  });

  it("never calls the endpoint for internal notices or card receipts in route or todo requests", async () => {
    await saveJevKey(KEY);
    await setJevMode("jev");
    const fetchImpl = vi.fn(async () => okResponse({}));
    const proposal = "Proposal p-0123456789 dismissed by the user.";
    const applied = groupPrompt({
      chat: todoSettings().groupChats![0]!, self: makeBot({ id: "bot-1", name: "Alice" }),
      bots: todoSettings().bots, history: [], text: "Proposal p-0123456789 applied by the user (1 change).",
    });
    expect(await routeWithJev(hostWith(settings()), { ...routeInput, text: proposal }, fetchImpl))
      .toEqual({ ok: false, reason: "no-text" });
    expect(await evaluateJevTodo(hostWith(todoSettings()), { ...todoInput, prompt: proposal }, fetchImpl))
      .toEqual({ ok: false, reason: "no-text" });
    expect(await evaluateJevTodo(hostWith(todoSettings()), { ...todoInput, prompt: applied }, fetchImpl))
      .toEqual({ ok: false, reason: "no-text" });
    expect(await evaluateJevTodo(hostWith(todoSettings()), { ...todoInput, reply: proposal }, fetchImpl))
      .toEqual({ ok: false, reason: "no-text" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
