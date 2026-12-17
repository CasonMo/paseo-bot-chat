import { describe, expect, it } from "vitest";
import { darkBackground } from "../shared/pixel";
import { botSettings, BotListUiSchema, DEFAULT_BOT_LIST_UI } from "../shared/bot";
import { aggregateBuckets, applyStoredOrdering, chatBucket, displayBucket, moveKey, orderChats } from "../shared/sidebar";

describe("chatBucket", () => {
  const base = { status: "idle", pendingPermissions: [], requiresAttention: false, attentionReason: null };

  it("puts a pending permission above an error", () => {
    expect(chatBucket({ ...base, status: "error", pendingPermissions: [{}] })).toBe("needs_input");
    expect(chatBucket({ ...base, attentionReason: "permission" })).toBe("needs_input");
  });

  it("maps errors, running and unread replies like Paseo", () => {
    expect(chatBucket({ ...base, status: "error" })).toBe("failed");
    expect(chatBucket({ ...base, attentionReason: "error" })).toBe("failed");
    expect(chatBucket({ ...base, status: "running", requiresAttention: true })).toBe("running");
    expect(chatBucket({ ...base, requiresAttention: true })).toBe("attention");
  });

  it("does not treat initializing as running", () => {
    expect(chatBucket({ ...base, status: "initializing" })).toBe("done");
  });
});

describe("displayBucket", () => {
  const base = { status: "idle", pendingPermissions: [], requiresAttention: true, attentionReason: null };

  it("drops a read attention dot but keeps other statuses", () => {
    expect(displayBucket(base, true)).toBe("attention");
    expect(displayBucket(base, false)).toBe("done");
    expect(displayBucket({ ...base, status: "running" }, false)).toBe("running");
    expect(displayBucket({ ...base, pendingPermissions: [{}] }, false)).toBe("needs_input");
  });

  it("shows an ordinary unread reply as ready to review", () => {
    expect(displayBucket({ ...base, requiresAttention: false }, true)).toBe("attention");
    expect(displayBucket({ ...base, requiresAttention: false }, false)).toBe("done");
  });
});

describe("aggregateBuckets", () => {
  it("keeps the most urgent, with running above attention", () => {
    expect(aggregateBuckets(["attention", "running", "done"])).toBe("running");
    expect(aggregateBuckets(["running", "failed"])).toBe("failed");
    expect(aggregateBuckets(["failed", "needs_input"])).toBe("needs_input");
    expect(aggregateBuckets([])).toBe("done");
  });
});

describe("applyStoredOrdering", () => {
  const key = (item: string) => item;

  it("reorders stored items within their own slots and leaves new ones in place", () => {
    expect(applyStoredOrdering(["new", "a", "b", "c"], ["c", "a", "b"], key)).toEqual(["new", "c", "a", "b"]);
  });

  it("ignores unknown and duplicate keys", () => {
    expect(applyStoredOrdering(["a", "b"], ["x", "b", "b", "a"], key)).toEqual(["b", "a"]);
    expect(applyStoredOrdering(["a", "b"], ["x"], key)).toEqual(["a", "b"]);
  });
});

describe("orderChats", () => {
  const chat = (id: string, createdAt: string, activityAt: string) => ({ id, createdAt, updatedAt: activityAt, activityAt });
  const chats = [chat("old", "2026-01-01T00:00:00Z", "2026-03-01T00:00:00Z"), chat("new", "2026-02-01T00:00:00Z", "2026-02-02T00:00:00Z")];

  it("sorts manual order newest-created first so replies don't reshuffle rows", () => {
    expect(orderChats(chats, "manual").map((entry) => entry.id)).toEqual(["new", "old"]);
    expect(orderChats(chats, "manual", ["old", "new"]).map((entry) => entry.id)).toEqual(["old", "new"]);
  });

  it("sorts by last activity when asked", () => {
    expect(orderChats(chats, "activity").map((entry) => entry.id)).toEqual(["old", "new"]);
  });
});

describe("moveKey", () => {
  it("swaps with the neighbour and stops at the edges", () => {
    expect(moveKey(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveKey(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveKey(["a", "b"], "a", -1)).toBeNull();
    expect(moveKey(["a", "b"], "z", 1)).toBeNull();
  });
});

describe("bot list UI state", () => {
  it("is optional in the settings document and fills its defaults", () => {
    expect(botSettings.schema.parse({}).ui).toBeUndefined();
    expect(botSettings.schema.parse({ ui: {} }).ui).toEqual(DEFAULT_BOT_LIST_UI);
    expect(DEFAULT_BOT_LIST_UI).toEqual({ collapsed: [], expandedBots: [], expandedRooms: [], pinnedCollapsed: false, pinnedChats: [], chatOrder: {}, chatSort: "manual", showArchived: false, tab: null, groupChatsCollapsed: false, botsCollapsed: false, processExpanded: false, userAvatar: "1", listWidth: 320, panelWidth: 320 });
  });

  it("rejects an unknown sort", () => {
    expect(BotListUiSchema.safeParse({ chatSort: "alphabetical" }).success).toBe(false);
  });
});

describe("dark avatar backgrounds", () => {
  it("leaves already dark backgrounds alone", () => {
    expect(darkBackground({ body: "#93C5FD", background: "#0F172A" })).toBe("#0F172A");
  });
});

import { CENTER_MIN_WIDTH, fitColumns, isTouchLayout } from "../shared/layout";

describe("fitColumns", () => {
  it("keeps the chat at least 400 wide, shrinking the panel before the list", () => {
    expect(fitColumns(1600, 320, 320)).toEqual({ list: 320, panel: 320 });
    const tight = fitColumns(1000, 320, 320);
    expect(tight).toEqual({ list: 320, panel: 280 });
    expect(1000 - tight.list - tight.panel!).toBeGreaterThanOrEqual(CENTER_MIN_WIDTH);
    expect(fitColumns(800, 320, 320)).toEqual({ list: 200, panel: 240 });
    expect(fitColumns(900, 700, null)).toEqual({ list: 500, panel: null });
  });
});

import { readFileSync } from "node:fs";
import { PLUGIN_VERSION } from "../shared/version";

describe("plugin version", () => {
  it("matches package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(PLUGIN_VERSION).toBe(pkg.version);
  });
});

describe("isTouchLayout", () => {
  // An iPad in the browser gets the wide web layout but can only touch: its row actions
  // (new chat, the bot menu) were hidden behind a hover it cannot do.
  it("treats a wide web layout with a touch screen as touch", () => {
    expect(isTouchLayout({ compact: false, platform: "web" }, true)).toBe(true);
  });

  it("keeps hover-revealed actions for a wide web layout with only a mouse", () => {
    expect(isTouchLayout({ compact: false, platform: "web" }, false)).toBe(false);
  });

  it("treats phones and native apps as touch", () => {
    expect(isTouchLayout({ compact: true, platform: "web" }, false)).toBe(true);
    expect(isTouchLayout({ compact: false, platform: "ios" }, false)).toBe(true);
  });
});


describe("activity ignores viewing metadata", () => {
  it("does not promote an older conversation when opening it updates updatedAt", () => {
    const old = { id: "viewed", createdAt: "2026-01-01", lastUserMessageAt: "2026-01-03", updatedAt: "2026-01-04" };
    const recent = { id: "recent", createdAt: "2026-01-02", lastUserMessageAt: "2026-01-10", updatedAt: "2026-01-11" };
    expect(orderChats([old, recent], "activity").map(x => x.id)).toEqual(["recent", "viewed"]);
    expect(orderChats([{ ...old, updatedAt: "2026-02-01" }, recent], "activity").map(x => x.id)).toEqual(["recent", "viewed"]);
  });
});
