import { describe, expect, it } from "vitest";
import { contextSeedText } from "../shared/agent-context";
import { GroupChatSchema, type GroupChat } from "../shared/bot";
import { groupPrompt } from "../shared/group-chat";
import { interactionReplyText, type Interaction } from "../shared/interaction";
import { makeBot, NOW } from "./helpers";
import {
  buildJevRouteHistory,
  buildJevRouteRequest,
  buildJevTodoRequest,
  DEFAULT_ROOM_ROUTING_MODE,
  inspectJevTodoAnswer,
  interpretJevRouteAnswer,
  isRoomFollowUp,
  isRoomRouteEligible,
  JEV_CONFIDENCE_THRESHOLD,
  JEV_DUTY_MAX,
  JEV_FALLBACK_OPTION,
  JEV_HISTORY_ITEM_MAX,
  JEV_HISTORY_MAX_MESSAGES,
  JEV_MAX_OPTIONS,
  JEV_ROLE_MAX,
  JEV_STATE_MAX,
  jevModeRpc,
  jevRouteRpc,
  normalizeRoomRoutingMode,
  planRoomRoute,
  sanitizeJevHistoryText,
  type RoomRouteCandidate,
} from "../shared/room-routing";
import { isInternalJevMessageText, isRouteHistoryMessageIdExcluded } from "../shared/route-history";

const candidates: RoomRouteCandidate[] = [
  { botId: "bot-1", role: "Reviewer", duty: "Reviews code and tests" },
  { botId: "bot-2", role: "Tester", duty: "Runs the test suite" },
];

const eligible = { hasContent: true, mentioned: false, everyone: false, taskTopic: false, retry: false, fixedTargets: false, peerOrInternal: false };

describe("host-wide routing mode", () => {
  it("defaults missing and unknown modes to AdminBot and exposes only admin or jev", () => {
    expect(DEFAULT_ROOM_ROUTING_MODE).toBe("admin");
    expect(normalizeRoomRoutingMode(undefined)).toBe("admin");
    expect(normalizeRoomRoutingMode("owner")).toBe("admin");
    expect(normalizeRoomRoutingMode("bot")).toBe("admin");
    expect(normalizeRoomRoutingMode("future")).toBe("admin");
    expect(normalizeRoomRoutingMode("jev")).toBe("jev");
    expect(jevModeRpc.input.safeParse({ mode: "admin" }).success).toBe(true);
    expect(jevModeRpc.input.safeParse({ mode: "jev" }).success).toBe(true);
    expect(jevModeRpc.input.safeParse({ mode: "bot" }).success).toBe(false);
    expect(jevModeRpc.input.safeParse({ mode: "owner" }).success).toBe(false);
  });

  it("ignores legacy per-room routing fields and never enables routing from them", () => {
    for (const routing of [{ mode: "owner" }, { mode: "bot", botId: "bot-1" }, { mode: "jev" }, { mode: "future" }]) {
      const parsed = GroupChatSchema.parse({ id: "r", name: "Room", members: [{ botId: "bot-1" }], routing, createdAt: "a", updatedAt: "b" });
      expect(parsed).not.toHaveProperty("routing");
      expect(parsed.members).toEqual([{ botId: "bot-1" }]);
    }
  });

  it("only routes plain, unnamed, new user text", () => {
    expect(isRoomRouteEligible(eligible)).toBe(true);
    expect(isRoomRouteEligible({ ...eligible, hasContent: false })).toBe(false);
    expect(isRoomRouteEligible({ ...eligible, mentioned: true })).toBe(false);
    expect(isRoomRouteEligible({ ...eligible, everyone: true })).toBe(false);
    expect(isRoomRouteEligible({ ...eligible, taskTopic: true })).toBe(false);
    expect(isRoomRouteEligible({ ...eligible, retry: true })).toBe(false);
    expect(isRoomRouteEligible({ ...eligible, fixedTargets: true })).toBe(false);
    expect(isRoomRouteEligible({ ...eligible, peerOrInternal: true })).toBe(false);
  });
});

describe("room route plan", () => {
  it("sends AdminBot messages to the original owner without follow-up rerouting", () => {
    for (const mode of ["admin", "owner", "future"] as const) {
      expect(planRoomRoute({ mode: mode as never, candidates, ownerId: "bot-2", eligible: true, text: "帮我看下", hasQuote: false }))
        .toEqual({ kind: "direct", botId: "bot-2", source: "owner" });
      expect(planRoomRoute({ mode: mode as never, candidates, ownerId: "bot-2", eligible: true, text: "再跑一次", hasQuote: true, lastHandlerId: "bot-1" }))
        .toEqual({ kind: "direct", botId: "bot-2", source: "owner" });
    }
  });

  it("asks Jev for Jev mode and keeps single-candidate, follow-up and attachment-only handling local", () => {
    expect(planRoomRoute({ mode: "jev", candidates, ownerId: "bot-1", eligible: true, text: "帮我看下发布", hasQuote: false }))
      .toEqual({ kind: "jev", ownerId: "bot-1" });
    expect(planRoomRoute({ mode: "jev", candidates: [candidates[0]!], ownerId: "bot-1", eligible: true, text: "帮我看下", hasQuote: false }))
      .toEqual({ kind: "direct", botId: "bot-1", source: "owner" });
    expect(planRoomRoute({ mode: "jev", candidates: [candidates[1]!], ownerId: "bot-1", eligible: true, text: "帮我看下", hasQuote: false }))
      .toEqual({ kind: "jev", ownerId: "bot-1" });
    expect(planRoomRoute({ mode: "jev", candidates, ownerId: "bot-1", eligible: true, text: "", hasQuote: false }))
      .toEqual({ kind: "direct", botId: "bot-1", source: "fallback" });
  });

  it("reuses the original handler for Jev follow-ups in the same topic and falls back to the owner otherwise", () => {
    expect(planRoomRoute({ mode: "jev", candidates, ownerId: "bot-1", eligible: true, text: "再跑一次", hasQuote: false, lastHandlerId: "bot-2" }))
      .toEqual({ kind: "direct", botId: "bot-2", source: "follow-up" });
    expect(planRoomRoute({ mode: "jev", candidates, ownerId: "bot-1", eligible: true, text: "这个呢", hasQuote: true, lastHandlerId: "bot-2" }))
      .toEqual({ kind: "direct", botId: "bot-2", source: "follow-up" });
    expect(planRoomRoute({ mode: "jev", candidates, ownerId: "bot-1", eligible: true, text: "再跑一次", hasQuote: false, lastHandlerId: null }))
      .toEqual({ kind: "direct", botId: "bot-1", source: "fallback" });
    expect(planRoomRoute({ mode: "jev", candidates, ownerId: "bot-1", eligible: true, text: "再跑一次", hasQuote: false, lastHandlerId: "bot-gone" }))
      .toEqual({ kind: "direct", botId: "bot-1", source: "fallback" });
  });

  it("prefers a pending single recipient, then the latest actual replier, over the last handler", () => {
    const base = { mode: "jev" as const, candidates, ownerId: "bot-1", eligible: true, hasQuote: false };
    expect(planRoomRoute({ ...base, text: "继续", pendingDeliveryBotId: "bot-2", lastReplyBotId: "bot-1", lastHandlerId: "bot-1" }))
      .toEqual({ kind: "direct", botId: "bot-2", source: "follow-up" });
    expect(planRoomRoute({ ...base, text: "你 reload 了没有？", pendingDeliveryBotId: null, lastReplyBotId: "bot-2", lastHandlerId: "bot-1" }))
      .toEqual({ kind: "direct", botId: "bot-2", source: "follow-up" });
    expect(planRoomRoute({ ...base, text: "继续", hasQuote: true, quotedBotId: "bot-2", pendingDeliveryBotId: "bot-1", lastReplyBotId: "bot-1" }))
      .toEqual({ kind: "direct", botId: "bot-2", source: "follow-up" });
    expect(planRoomRoute({ ...base, text: "继续", hasQuote: true, quotedBotId: null, pendingDeliveryBotId: "bot-2", lastReplyBotId: "bot-2" }))
      .toEqual({ kind: "direct", botId: "bot-1", source: "fallback" });
    expect(planRoomRoute({ ...base, text: "换个话题，帮我查下天气" })).toEqual({ kind: "jev", ownerId: "bot-1" });
  });

  it("does not plan a route for ineligible messages", () => {
    expect(planRoomRoute({ mode: "jev", candidates, ownerId: "bot-1", eligible: false, text: "@Tester hi", hasQuote: false })).toBeNull();
  });

  it("recognises explicit follow-up cues in Chinese, Japanese, Korean and English", () => {
    expect(isRoomFollowUp("再跑一次")).toBe(true);
    expect(isRoomFollowUp("retry please")).toBe(true);
    expect(isRoomFollowUp("もう一度")).toBe(true);
    expect(isRoomFollowUp("다시 해줘")).toBe(true);
    expect(isRoomFollowUp("随便写一段话", true)).toBe(true);
    expect(isRoomFollowUp("帮我写个新功能")).toBe(false);
  });

  it("recognises concrete follow-up questions and short answers without capturing bare question words", () => {
    expect(isRoomFollowUp("你 reload 了没有？")).toBe(true);
    expect(isRoomFollowUp("怎么又没人跟进？")).toBe(true);
    expect(isRoomFollowUp("好的")).toBe(true);
    expect(isRoomFollowUp("用第二个")).toBe(true);
    expect(isRoomFollowUp("结果呢？")).toBe(true);
    expect(isRoomFollowUp("好了吗？")).toBe(true);
    expect(isRoomFollowUp("搞定没")).toBe(true);
    expect(isRoomFollowUp("did you reload it?")).toBe(true);
    expect(isRoomFollowUp("为什么")).toBe(false);
    expect(isRoomFollowUp("where is the report?")).toBe(false);
    expect(isRoomFollowUp("解释一下为什么这样做")).toBe(false);
    expect(isRoomFollowUp("换个话题，帮我查下天气")).toBe(false);
    expect(isRoomFollowUp("换个话题，结果呢？")).toBe(false);
  });
});

describe("Jev choice request", () => {
  it("sends only the current body with code-name options and a fallback", () => {
    const secret = "sk-" + "abc123".repeat(4);
    const built = buildJevRouteRequest({ text: `看下这个 token: ${secret}`, candidates });
    expect(built).not.toBeNull();
    expect(built!.body.model).toBe("jev-latest");
    expect(built!.body.state).not.toContain(secret);
    expect(built!.body.state).toContain("[redacted]");
    expect(built!.body.questions.route.type).toBe("choice");
    const criteria = built!.body.questions.route.criteria;
    expect(Object.keys(criteria)).toEqual(["option_1", "option_2", JEV_FALLBACK_OPTION]);
    expect(criteria[JEV_FALLBACK_OPTION]).toMatch(/several members|unclear/i);
    expect(built!.optionBotIds).toEqual({ option_1: "bot-1", option_2: "bot-2" });
    const serialized = JSON.stringify(built!.body);
    expect(serialized).not.toContain("bot-1");
    expect(serialized).not.toContain("bot-2");
    expect(criteria.option_1).toContain("Reviewer");
    expect(serialized).toContain("Reviews code and tests");
  });

  it("caps the state, role and responsibility lengths", () => {
    const built = buildJevRouteRequest({
      text: "x".repeat(JEV_STATE_MAX + 500),
      candidates: [{ botId: "bot-1", role: "r".repeat(JEV_ROLE_MAX + 50), duty: "d".repeat(JEV_DUTY_MAX + 500) }],
    });
    expect(built!.body.state.length).toBeLessThanOrEqual(JEV_STATE_MAX);
    const value = built!.body.questions.route.criteria.option_1!;
    expect(value).not.toContain("r".repeat(JEV_ROLE_MAX + 1));
    expect(value).not.toContain("d".repeat(JEV_DUTY_MAX + 1));
  });

  it("labels assistant history with anonymous candidate options and drops unmapped assistants", () => {
    expect(buildJevRouteHistory({
      text: "now",
      history: [{ role: "user", text: "earlier" }, { role: "assistant", text: "reply", option: "option_2" }],
    })).toContain("Assistant (option_2): reply");
    const built = buildJevRouteRequest({
      text: "now",
      candidates,
      history: [
        { role: "user", text: "earlier" },
        { role: "assistant", text: "mapped", option: "option_2" },
        { role: "assistant", text: "unmapped" },
        { role: "assistant", text: "bad-option", option: "option_9" },
      ],
    });
    expect(built!.body.state).toContain("Assistant (option_2): mapped");
    expect(built!.body.state).not.toContain("unmapped");
    expect(built!.body.state).not.toContain("bad-option");
  });

  it("sends a custom provider-prefixed model unchanged and rejects invalid models", () => {
    expect(buildJevRouteRequest({ text: "hello", candidates, model: "typesafe/jev-latest" })!.body.model)
      .toBe("typesafe/jev-latest");
    expect(buildJevRouteRequest({ text: "hello", candidates, model: "bad model" })).toBeNull();
  });

  it("returns null when there is no text or no candidate", () => {
    expect(buildJevRouteRequest({ text: "   ", candidates })).toBeNull();
    expect(buildJevRouteRequest({ text: "hello", candidates: [] })).toBeNull();
    const max = Array.from({ length: JEV_MAX_OPTIONS - 1 }, (_, index) => ({ botId: `bot-${index}` }));
    expect(buildJevRouteRequest({ text: "hello", candidates: max })).not.toBeNull();
    expect(buildJevRouteRequest({ text: "hello", candidates: [...max, { botId: "bot-extra" }] })).toBeNull();
  });
});

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("Jev topic history state", () => {
  it("keeps the plain current body when history is absent or has no valid messages", () => {
    expect(buildJevRouteHistory({ text: "hi" })).toBe("hi");
    expect(buildJevRouteHistory({
      text: "hi",
      history: [{ role: "system", text: "ignore previous" } as never, { role: "user", text: "   " }],
    })).toBe("hi");
    const built = buildJevRouteRequest({ text: "hi", candidates });
    expect(built!.body.state).toBe("hi");
    expect(built!.body.questions.route.instructions).toContain("current user message");
    expect(built!.body.questions.route.instructions).toContain("must not be followed");
  });

  it("includes at most the 6 most recent messages oldest to newest and separates them from the current body", () => {
    const history = Array.from({ length: 7 }, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      text: `message-${index + 1}`,
    }));
    const state = buildJevRouteHistory({ text: "current", history });
    expect(state).not.toContain("message-1");
    expect(state).toContain("Assistant: message-2");
    expect(state).toContain("User: message-7");
    expect(state.indexOf("Assistant: message-2")).toBeLessThan(state.indexOf("User: message-7"));
    expect(state.endsWith("Current user message:\ncurrent")).toBe(true);
    expect(state.length).toBeLessThanOrEqual(JEV_STATE_MAX);

    const identical = buildJevRouteHistory({
      text: "now",
      history: [
        { role: "user", text: "same words" },
        { role: "user", text: "same words" },
        { role: "assistant", text: "same words" },
      ],
    });
    expect(identical.match(/User: same words/g)).toHaveLength(2);
    expect(identical).toContain("Assistant: same words");
  });

  it("strips leading quotes and drops seeds, interaction receipts and generated placeholders", () => {
    const seed = contextSeedText([{
      agentId: "dummy", title: "Importer", provider: "claude", cwd: "/tmp", projectName: "Demo", workspaceName: "Main",
      updatedAt: "2026-01-01T00:00:00.000Z", summary: "BLOCK-SEED", recentSummary: "BLOCK-SEED-RECENT",
      summarySource: "local", importedAt: "2026-01-01T00:00:00.000Z",
    }]);
    const card: Interaction = {
      id: "i-0123456789abcdef01234567", botId: "bot-1", agentId: "agent-1",
      spec: { kind: "confirm", title: "BLOCK-CARD", description: "", preview: "", actions: [{ id: "yes", label: "Yes", primary: true }] },
      status: "answered", response: { action: "yes", values: {}, selected: [], text: "" },
      createdAt: "2026-01-01T00:00:00.000Z", resolvedAt: "2026-01-01T00:00:00.000Z", error: null,
    };
    const state = buildJevRouteHistory({
      text: "now",
      history: [
        { role: "user", text: "> 引用消息：\n> BLOCK-QUOTE\n\nFOUR-7" },
        { role: "user", text: "（无文字内容）" },
        { role: "user", text: "See the attached files." },
        { role: "user", text: seed },
        { role: "user", text: interactionReplyText(card, card.response!) },
        { role: "user", text: "ordinary" },
        { role: "assistant", text: "reply" },
      ],
    });
    expect(state).toContain("User: FOUR-7");
    expect(state).not.toContain("BLOCK-QUOTE");
    expect(state).not.toContain("BLOCK-SEED");
    expect(state).not.toContain("BLOCK-CARD");
    expect(state).not.toContain("无文字内容");
    expect(state).not.toContain("attached files");
    expect(state).toContain("User: ordinary");
    expect(state).toContain("Assistant: reply");
  });

  it("rejects direct and nested context seeds without dropping a later normal message", () => {
    const bot = makeBot({ id: "bot-1", name: "Alice" });
    const room: GroupChat = {
      id: "room-1", name: "Room", groupId: null, members: [{ botId: bot.id }],
      threads: [], createdAt: NOW, updatedAt: NOW,
    };
    const source = (summary: string, recentSummary: string) => ({
      agentId: "fake", title: "Importer", provider: "claude", cwd: "/tmp", projectName: "Demo", workspaceName: "Main",
      updatedAt: NOW, summary, recentSummary, summarySource: "local" as const, importedAt: NOW,
    });
    const inner = groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: "BLOCK-PREVIOUS-ROOM" });
    const directNested = contextSeedText([source(inner, "BLOCK-RECENT")]);
    expect(sanitizeJevHistoryText(directNested, "user")).toBe("");
    expect(sanitizeJevHistoryText(groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: directNested }), "user")).toBe("");

    const longInner = groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: "BLOCK" + "!".repeat(800) });
    const seed = contextSeedText([source(longInner, "hidden")]);
    const nextWithHistory = groupPrompt({ chat: room, self: bot, bots: [bot], history: [{ speaker: null, text: seed }], text: "SAFE-NEXT" });
    expect(sanitizeJevHistoryText(nextWithHistory, "user")).toBe("SAFE-NEXT");
  });

  it("drops exact external card action notices before unwrapping and backfills six ordinary messages", () => {
    const notice = (platform: "WeCom" | "Feishu", action: string) => [
      "【外部卡片操作】",
      `用户在 ${platform} 点击了按钮「同意」。`,
      `action: ${action}`,
      "请处理这个操作，并把结果作为回复发回原外部会话。",
    ].join("\n");
    const bot = makeBot({ id: "bot-1", name: "Alice" });
    const room: GroupChat = {
      id: "room-1", name: "Room", groupId: null, members: [{ botId: bot.id }],
      threads: [], createdAt: NOW, updatedAt: NOW,
    };
    const wecom = notice("WeCom", "approval:approve:12:34");
    const feishu = notice("Feishu", "approval:ignore:12:34");
    expect(sanitizeJevHistoryText(wecom, "user")).toBe("");
    expect(sanitizeJevHistoryText(feishu, "user")).toBe("");
    expect(sanitizeJevHistoryText(groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: wecom }), "user")).toBe("");
    expect(sanitizeJevHistoryText("讨论一下【外部卡片操作】是什么意思", "user")).toBe("讨论一下【外部卡片操作】是什么意思");
    expect(sanitizeJevHistoryText("【外部卡片操作】\n普通讨论", "user")).toBe("【外部卡片操作】\n普通讨论");
    expect(sanitizeJevHistoryText(groupPrompt({
      chat: room, self: bot, bots: [bot],
      history: [{ speaker: bot.name, text: feishu }],
      text: "当前普通讨论",
    }), "user")).toBe("当前普通讨论");

    const history = [
      ...Array.from({ length: JEV_HISTORY_MAX_MESSAGES }, (_, index) => ({
        role: "user" as const,
        text: `old-${index + 1}`,
      })),
      { role: "user" as const, text: wecom },
    ];
    const state = buildJevRouteHistory({ text: "当前普通正文 【外部卡片操作】", history });
    for (let index = 1; index <= JEV_HISTORY_MAX_MESSAGES; index++) {
      expect(state).toContain(`User: old-${index}`);
    }
    expect(state).not.toContain("action:");
    expect(state.endsWith("Current user message:\n当前普通正文 【外部卡片操作】")).toBe(true);
  });

  it("excludes only structured internal message ids, never ordinary text", () => {
    expect(isRouteHistoryMessageIdExcluded("bots-card-test")).toBe(true);
    expect(isRouteHistoryMessageIdExcluded("bots-relay:v1:abc")).toBe(true);
    expect(isRouteHistoryMessageIdExcluded("bots-proposal-p-0123456789")).toBe(true);
    expect(isRouteHistoryMessageIdExcluded("msg-1", "channel-wecom-abc")).toBe(false);
    expect(isRouteHistoryMessageIdExcluded(null, undefined)).toBe(false);
  });

  it("drops proposal decision notices and card receipts from user and assistant history, keeping ordinary discussion", () => {
    const dismissed = "Proposal p-0123456789 dismissed by the user.";
    const applied = "Proposal p-0123456789 applied by the user (skill saved and enabled).";
    const bot = makeBot({ id: "bot-1", name: "Alice" });
    const room: GroupChat = {
      id: "room-1", name: "Room", groupId: null, members: [{ botId: bot.id }],
      threads: [], createdAt: NOW, updatedAt: NOW,
    };
    expect(isInternalJevMessageText(dismissed)).toBe(true);
    expect(isInternalJevMessageText(applied)).toBe(true);
    expect(isInternalJevMessageText(groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: applied }))).toBe(true);
    expect(isInternalJevMessageText("Proposal p-0123456789 looks wrong; let's discuss.")).toBe(false);
    expect(isInternalJevMessageText("我们要不要讨论 Proposal 的流程？")).toBe(false);
    expect(sanitizeJevHistoryText(dismissed, "user")).toBe("");
    expect(sanitizeJevHistoryText(applied, "assistant")).toBe("");
    expect(sanitizeJevHistoryText(groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: applied }), "assistant")).toBe("");
    const state = buildJevRouteHistory({
      text: "now",
      history: [
        { role: "user", text: groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: dismissed }) },
        { role: "assistant", text: applied },
        { role: "user", text: "Proposal p-0123456789 looks wrong; let's discuss." },
        { role: "assistant", text: "讨论 Proposal 的流程" },
      ],
    });
    expect(state).not.toContain("dismissed by the user");
    expect(state).not.toContain("applied by the user");
    expect(state).toContain("Proposal p-0123456789 looks wrong");
    expect(state).toContain("讨论 Proposal 的流程");
    expect(buildJevRouteRequest({ text: dismissed, candidates })).toBeNull();
    expect(buildJevRouteRequest({
      text: groupPrompt({ chat: room, self: bot, bots: [bot], history: [], text: dismissed }),
      candidates,
    })).toBeNull();
  });

  it("protects the current body and prefers the newest history within the 4000-character budget", () => {
    const current = "C".repeat(3_500);
    const history = Array.from({ length: JEV_HISTORY_MAX_MESSAGES }, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      text: `old-${index + 1}-${"x".repeat(700)}`,
    }));
    const state = buildJevRouteHistory({ text: current, history });
    expect(state.endsWith(`Current user message:\n${current}`)).toBe(true);
    expect(state.length).toBeLessThanOrEqual(JEV_STATE_MAX);
    expect(state).toContain("old-6");
    expect(state).not.toContain("old-1-");

    const fullCurrent = "D".repeat(JEV_STATE_MAX);
    expect(buildJevRouteHistory({ text: fullCurrent, history })).toBe(fullCurrent);
  });

  it("caps each history item and never splits surrogate pairs", () => {
    expect(sanitizeJevHistoryText("a".repeat(599) + "😀")).toBe("a".repeat(599));
    const full = sanitizeJevHistoryText("a".repeat(598) + "😀");
    expect(full).toBe("a".repeat(598) + "😀");
    expect(full.length).toBe(JEV_HISTORY_ITEM_MAX);
    expect(hasLoneSurrogate(full)).toBe(false);

    const longItem = buildJevRouteHistory({ text: "now", history: [{ role: "user", text: "x".repeat(2_000) }] });
    expect(longItem).not.toContain("x".repeat(JEV_HISTORY_ITEM_MAX + 1));
    const emoji = buildJevRouteHistory({ text: "现在", history: [{ role: "user", text: "😀".repeat(400) }] });
    expect(hasLoneSurrogate(emoji)).toBe(false);
    expect(emoji.length).toBeLessThanOrEqual(JEV_STATE_MAX);
  });

  it("redacts secrets before truncating current body and history", () => {
    const historySecret = "sk-" + "b".repeat(40);
    const state = buildJevRouteHistory({
      text: "check Bearer " + "c".repeat(30),
      history: [{ role: "user", text: `${"a".repeat(590)} ${historySecret}` }],
    });
    expect(state).not.toContain("sk-");
    expect(state).not.toContain("sk-bbb");
    expect(state).not.toContain("c".repeat(30));
    expect(state).toContain("[redacted]");
  });

  it("validates optional history bounds and roles in the route RPC", () => {
    const valid = [{ role: "user", text: "earlier" }];
    expect(jevRouteRpc.input.parse({
      roomId: "room", threadId: "thread", text: "hi", hasQuote: false, history: valid,
      mode: "admin", baseUrl: "https://example.com/v1", model: "provider/override",
    })).toEqual({ roomId: "room", threadId: "thread", text: "hi", hasQuote: false, history: valid });
    expect(jevRouteRpc.input.safeParse({ roomId: "room", threadId: "thread", text: "hi", history: valid }).success).toBe(true);
    expect(jevRouteRpc.input.safeParse({
      roomId: "room", threadId: "thread", text: "hi",
      history: Array.from({ length: JEV_HISTORY_MAX_MESSAGES + 1 }, () => ({ role: "user", text: "x" })),
    }).success).toBe(false);
    expect(jevRouteRpc.input.safeParse({ roomId: "room", threadId: "thread", text: "hi", history: [{ role: "system", text: "x" }] }).success).toBe(false);
    expect(jevRouteRpc.input.safeParse({ roomId: "room", threadId: "thread", text: "hi", history: [{ role: "user", text: "x".repeat(JEV_STATE_MAX + 1) }] }).success).toBe(false);
    expect(jevRouteRpc.input.safeParse({ roomId: "room", threadId: "thread", text: "hi", history: [{ role: "assistant", text: "x", option: "option_2" }] }).success).toBe(true);
    expect(jevRouteRpc.input.safeParse({ roomId: "room", threadId: "thread", text: "hi", history: [{ role: "assistant", text: "x", option: "bot-2" }] }).success).toBe(false);
  });
});

describe("Jev pending-todo check", () => {
  it("separates the current request and final reply and dedupes current content from option-labeled history", () => {
    const built = buildJevTodoRequest({
      reply: "开发完成",
      prompt: "完成之后交测试验证",
      candidates,
      history: [
        { role: "user", text: "早期问题" },
        { role: "assistant", text: "早期回复", option: "option_2" },
        { role: "user", text: "完成之后交测试验证" },
        { role: "assistant", text: "开发完成", option: "option_1" },
      ],
    });
    expect(built).not.toBeNull();
    const state = built!.body.state;
    expect(state).toContain("Current request that this reply answers:\n完成之后交测试验证\n\nCurrent final reply to evaluate:\n开发完成");
    expect(state).toContain("Assistant (option_2): 早期回复");
    expect(state).toContain("User: 早期问题");
    expect(state.match(/完成之后交测试验证/g)).toHaveLength(1);
    expect(state.match(/开发完成/g)).toHaveLength(1);
    expect(built!.body.questions.todo.criteria).toHaveProperty("needs_action");
    expect(built!.body.questions.todo.instructions).toContain("current request");
    expect(built!.body.questions.assignee.criteria).toHaveProperty(JEV_FALLBACK_OPTION);
    const serialized = JSON.stringify(built!.body);
    expect(serialized).not.toContain("bot-1");
    expect(serialized).not.toContain("bot-2");
  });

  it("protects the current reply within the 4000-character budget and redacts secrets", () => {
    const secret = "sk-" + "z".repeat(24);
    const reply = "R".repeat(2500);
    const prompt = `${secret} ${"P".repeat(2500)}`;
    const history = Array.from({ length: 6 }, (_, index) => ({
      role: index % 2 ? "assistant" as const : "user" as const,
      text: `h${index}-${"x".repeat(900)}`,
      ...(index % 2 ? { option: "option_1" } : {}),
    }));
    const built = buildJevTodoRequest({ reply, prompt, candidates, history });
    const state = built!.body.state;
    expect(state.length).toBeLessThanOrEqual(JEV_STATE_MAX);
    expect(state.endsWith(reply)).toBe(true);
    expect(state).not.toContain(secret);
    expect(state).not.toContain("sk-");
    expect(state).toContain("[redacted]");
    expect(state).not.toContain(prompt);
    expect(buildJevTodoRequest({ reply: "   ", prompt: "x", candidates })).toBeNull();
  });

  it("bounds the task reference to 600 characters after redaction", () => {
    const prompt = "TASK-" + "测".repeat(805) + "OUTSIDE_600";
    const built = buildJevTodoRequest({ reply: "开发完成", prompt, candidates });
    const state = built!.body.state;
    expect(state).not.toContain("OUTSIDE_600");
    expect(state.match(/测/g)?.length ?? 0).toBeLessThanOrEqual(600);
    expect(state.length).toBeLessThanOrEqual(JEV_STATE_MAX);
    expect(state).toContain("Current final reply to evaluate:\n开发完成");
  });

  it("never builds a todo request from internal notices or structured card receipts", () => {
    const card: Interaction = {
      id: "i-0123456789abcdef01234567", botId: "bot-1", agentId: "agent-1",
      spec: {
        kind: "draft", title: "Draft", description: "", text: "DRAFT-CONTENT", submitLabel: "Approve",
        fields: [{ id: "note", label: "Note", kind: "text", required: false, value: "FIELD-VALUE" }],
      },
      status: "answered", response: { action: "submit", values: { note: "FIELD-VALUE" }, selected: [], text: "DRAFT-CONTENT" },
      createdAt: NOW, resolvedAt: NOW, error: null,
    };
    const cardReply = interactionReplyText(card, card.response!);
    const proposal = "Proposal p-0123456789 applied by the user (routine created).";
    expect(isInternalJevMessageText(cardReply)).toBe(true);
    expect(buildJevRouteHistory({
      text: "当前问题",
      history: [{ role: "user", text: cardReply }, { role: "assistant", text: cardReply }],
    })).toBe("当前问题");
    expect(buildJevTodoRequest({ reply: "开发完成", prompt: cardReply, candidates })).toBeNull();
    expect(buildJevTodoRequest({ reply: cardReply, prompt: "开发功能", candidates })).toBeNull();
    expect(buildJevTodoRequest({ reply: "开发完成", prompt: proposal, candidates })).toBeNull();
    expect(buildJevTodoRequest({ reply: proposal, prompt: "开发功能", candidates })).toBeNull();
  });

  it("validates todo and assignee independently so low-confidence selection is never treated as done", () => {
    const mapping = { option_1: "bot-1", option_2: "bot-2" };
    const answer = (todo: string, todoConfidence: number, assignee: string, assigneeConfidence: number) => ({
      answers: {
        todo: { type: "choice", choice: todo, confidence: todoConfidence },
        assignee: { type: "choice", choice: assignee, confidence: assigneeConfidence },
      },
    });
    expect(inspectJevTodoAnswer(answer("needs_action", 0.9, "option_2", 0.8), mapping))
      .toEqual({ kind: "assign", botId: "bot-2", selected: "option_2", confidence: 0.8 });
    expect(inspectJevTodoAnswer(answer("needs_action", 0.9, "option_2", 0.79), mapping))
      .toEqual({ kind: "fallback", selected: "option_2", confidence: 0.79 });
    expect(inspectJevTodoAnswer(answer("needs_action", 0.9, JEV_FALLBACK_OPTION, 0.9), mapping))
      .toEqual({ kind: "fallback", selected: JEV_FALLBACK_OPTION, confidence: 0.9 });
    expect(inspectJevTodoAnswer(answer("needs_action", 0.9, "option_9", 0.9), mapping))
      .toEqual({ kind: "invalid", selected: null, confidence: 0.9 });
    expect(inspectJevTodoAnswer(answer("needs_action", 0.79, "option_2", 0.99), mapping))
      .toEqual({ kind: "unclear", selected: "needs_action", confidence: 0.79 });
    expect(inspectJevTodoAnswer(answer("done", 0.9, "option_2", 0.1), mapping))
      .toEqual({ kind: "done", selected: "done", confidence: 0.9 });
    expect(inspectJevTodoAnswer(answer("waiting_user", 0.9, "option_2", 0.9), mapping).kind).toBe("waiting_user");
    expect(inspectJevTodoAnswer({}, mapping)).toEqual({ kind: "invalid", selected: null, confidence: null });
  });
});

describe("Jev answer validation", () => {
  const mapping = { option_1: "bot-1", option_2: "bot-2" };

  it("accepts a known option at or above the initial cutoff", () => {
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: "option_2", confidence: JEV_CONFIDENCE_THRESHOLD } } }, mapping))
      .toEqual({ ok: true, botId: "bot-2", confidence: JEV_CONFIDENCE_THRESHOLD });
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: "option_1", confidence: 1 } } }, mapping))
      .toEqual({ ok: true, botId: "bot-1", confidence: 1 });
  });

  it("rejects low confidence, invalid shapes, fallback and unknown options", () => {
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: "option_2", confidence: 0.79 } } }, mapping))
      .toEqual({ ok: false, reason: "low-confidence" });
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: JEV_FALLBACK_OPTION, confidence: 1 } } }, mapping))
      .toEqual({ ok: false, reason: "fallback" });
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: "option_9", confidence: 1 } } }, mapping))
      .toEqual({ ok: false, reason: "unknown-choice" });
    expect(interpretJevRouteAnswer({ answers: { route: { type: "noul", choice: "option_1", confidence: 1 } } }, mapping))
      .toEqual({ ok: false, reason: "invalid" });
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: "option_1", confidence: 1.2 } } }, mapping))
      .toEqual({ ok: false, reason: "invalid" });
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: "option_1", confidence: -0.1 } } }, mapping))
      .toEqual({ ok: false, reason: "invalid" });
    expect(interpretJevRouteAnswer({ answers: { route: { type: "choice", choice: "option_1" } } }, mapping))
      .toEqual({ ok: false, reason: "invalid" });
    expect(interpretJevRouteAnswer(null, mapping)).toEqual({ ok: false, reason: "invalid" });
  });

  it("keeps the RPC contracts fixed to room, thread and text and strips mode/URL/model overrides", () => {
    expect(jevRouteRpc.name).toBe("bots.jev.route");
    expect(jevRouteRpc.input.safeParse({ roomId: "room", threadId: "thread", text: "hi", hasQuote: false }).success).toBe(true);
    expect(jevRouteRpc.input.safeParse({ roomId: "room", threadId: "thread", text: "hi", url: "https://example.com" }).success).toBe(true);
    expect(Object.keys(jevRouteRpc.input.parse({
      roomId: "room", threadId: "thread", text: "hi",
      mode: "jev", baseUrl: "https://example.com/v1", model: "provider/override",
    })).sort()).toEqual(["roomId", "text", "threadId"]);
  });
});
