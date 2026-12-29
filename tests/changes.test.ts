import { describe, expect, it } from "vitest";
import { GroupChatSchema, type BotGroup, type BotSettingsValues, type GroupChat } from "../shared/bot";
import { applyChanges, botDetails, changeWarnings, ChangesSchema, describeChange, proposalChangesText, providerInfo, readyProvider, resolveChanges, setupOverview, withDefaultTeam, type ApplyContext, type Change, type ProviderInfo } from "../shared/changes";
import { makeBot, NOW } from "./helpers";

const PROVIDERS: ProviderInfo[] = [
  { id: "claude", models: [{ id: "opus", label: "Opus", isDefault: true, thinking: ["low", "high"] }, { id: "haiku", label: "Haiku", isDefault: false, thinking: [] }], modes: [{ id: "default", label: "Default" }, { id: "plan", label: "Plan" }], defaultModeId: "default" },
  { id: "codex", models: [{ id: "gpt", label: "GPT", isDefault: true, thinking: [] }], modes: [{ id: "auto", label: "Auto" }], defaultModeId: "auto" },
];
const context: ApplyContext = { now: NOW, provider: "claude", providers: PROVIDERS };
const team = (patch: Partial<BotGroup> = {}): BotGroup => ({ id: "t1", name: "Ops", logo: null, leadId: "chief", memberIds: ["chief", "scout"], instructions: "", createdAt: NOW, updatedAt: NOW, ...patch });
const room = (patch: Partial<GroupChat> = {}): GroupChat => ({
  id: "r1",
  name: "Room",
  groupId: null,
  members: [{ botId: "chief" }, { botId: "scout" }],
  threads: [{ id: "th1", title: "Main topic", members: [{ botId: "chief", agentId: null }, { botId: "scout", agentId: null }], createdAt: NOW, updatedAt: NOW }],
  createdAt: NOW,
  updatedAt: NOW,
  ...patch,
});

function setup(patch: Partial<BotSettingsValues> = {}): BotSettingsValues {
  return {
    bots: [makeBot({ id: "chief", name: "Chief" }), makeBot({ id: "scout", name: "Scout", model: "haiku" }), makeBot({ id: "solo", name: "Solo" })],
    history: [],
    library: {
      skills: [
        { id: "weekly-report", description: "Weekly report", source: "", enabled: true, reviewedSha: "abc", createdAt: NOW, updatedAt: NOW },
        { id: "fetched", description: "From GitHub", source: "github.com/x/y", enabled: false, reviewedSha: null, createdAt: NOW, updatedAt: NOW },
      ],
      mcpServers: [{ id: "mcp-1", name: "github", description: "", enabled: false, config: { type: "http", url: "https://example.com/mcp", headers: {} }, tools: null, checkedAt: null, checkError: null, createdAt: NOW, updatedAt: NOW }],
    },
    groups: [team()],
    groupChats: [room()],
    ...patch,
  };
}

const apply = (changes: Change[], values = setup()) => applyChanges(values, ChangesSchema.parse(changes), context);

describe("setup changes", () => {
  it("creates bots and a team that refers to them by name", () => {
    const next = apply([
      { type: "create_bot", name: "Juno", role: "ops", title: "Producer", skills: ["weekly-report"], apps: [{ app: "Gmail", tools: "read" }], playbooks: [{ name: "Standup", triggers: ["standup"], instructions: "Collect updates." }] },
      { type: "create_bot", name: "Mika", instructions: "Draw sprites." },
      { type: "create_team", name: "Studio", lead: "Juno", members: ["Mika", "solo"], instructions: "Ship on Fridays." },
    ]);
    const juno = next.bots.find((bot) => bot.name === "Juno")!;
    expect(juno).toMatchObject({ title: "Producer", provider: "claude", skillIds: ["weekly-report"], apps: ["gmail"], appRules: { gmail: { tools: "read", account: null } }, contactBots: "ask" });
    expect(juno.soul).toMatch(/keep the user's week on track/i);
    expect(juno.playbooks.map((playbook) => playbook.name)).toEqual(["Standup"]);
    expect(next.bots.find((bot) => bot.name === "Mika")!.soul).toBe("Draw sprites.");
    const studio = next.groups!.find((group) => group.name === "Studio")!;
    expect(studio.leadId).toBe(juno.id);
    expect(studio.memberIds).toEqual([juno.id, next.bots.find((bot) => bot.name === "Mika")!.id, "solo"]);
    expect(studio.logo?.seed).toBeTruthy();
    expect(studio.instructions).toBe("Ship on Fridays.");
  });

  it("edits a bot, resets what belonged to its old provider and keeps the edit undoable", () => {
    const next = apply([{ type: "update_bot", bot: "scout", provider: "codex", contact_bots: "off", add_skills: ["weekly-report"], allow_tools: ["github/search"], archived: true }]);
    const scout = next.bots.find((bot) => bot.id === "scout")!;
    expect(scout).toMatchObject({ provider: "codex", model: null, modeId: "auto", thinkingOptionId: null, contactBots: "off", skillIds: ["weekly-report"], alwaysAllow: ["github/search"], archived: true, updatedAt: NOW });
    expect(next.history.map((entry) => [entry.botId, entry.snapshot.model])).toEqual([["scout", "haiku"]]);
  });

  it("checks providers, models, modes and thinking", () => {
    expect(() => apply([{ type: "update_bot", bot: "Scout", provider: "gemini" }])).toThrow('Change 1 (update_bot): There\'s no provider "gemini". Use one of: claude, codex.');
    expect(() => apply([{ type: "update_bot", bot: "Scout", model: "opus-9" }])).toThrow("claude has no model");
    expect(() => apply([{ type: "update_bot", bot: "Scout", mode: "yolo" }])).toThrow("Use one of: default, plan");
    expect(() => apply([{ type: "update_bot", bot: "Scout", model: "opus", thinking: "max" }])).toThrow("Use one of: low, high");
    expect(apply([{ type: "update_bot", bot: "Scout", model: "opus", thinking: "high", mode: "plan" }]).bots[1]).toMatchObject({ model: "opus", thinkingOptionId: "high", modeId: "plan" });
  });

  it("names the change that doesn't fit and what exists", () => {
    expect(() => apply([{ type: "create_bot", name: "A" }, { type: "update_bot", bot: "Ghost", title: "x" }])).toThrow('Change 2 (update_bot): There\'s no bot called "Ghost". There are: Chief, Scout, Solo, A.');
    expect(() => apply([{ type: "create_bot", name: "scout" }])).toThrow('There\'s already a bot called "scout".');
    expect(() => apply([{ type: "update_bot", bot: "Chief", add_skills: ["nope"] }])).toThrow('no skill called "nope"');
  });

  it("keeps the review and connection-test gates", () => {
    expect(() => apply([{ type: "set_skill", skill: "fetched", enabled: true }])).toThrow("needs a review");
    expect(apply([{ type: "set_skill", skill: "weekly-report", enabled: false }]).library!.skills[0]!.enabled).toBe(false);
    expect(() => apply([{ type: "set_mcp_server", server: "github", enabled: true }])).toThrow("hasn't passed a connection test");
    const added = apply([{ type: "add_mcp_server", name: "files", command: "npx", args: ["-y", "files-mcp"] }]).library!.mcpServers.find((server) => server.name === "files")!;
    expect(added).toMatchObject({ enabled: false, tools: null, config: { type: "stdio", command: "npx", args: ["-y", "files-mcp"], env: {} } });
    expect(() => apply([{ type: "add_mcp_server", name: "paseo", url: "https://x.dev" }])).toThrow("is taken");
    expect(() => apply([{ type: "add_mcp_server", name: "both", url: "https://x.dev", command: "x" }])).toThrow("either a command");
  });

  it("updates and deletes teams, routines and bots", () => {
    const next = apply([
      { type: "update_team", team: "Ops", lead: "Scout", add_members: ["Solo"], remove_members: ["Chief"], logo: { colour: 3 } },
      { type: "add_routine", bot: "Solo", name: "Digest", instructions: "Sum up the day.", schedule: { type: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] } },
      { type: "update_routine", bot: "Solo", routine: "digest", enabled: false },
      { type: "delete_bot", bot: "Chief" },
    ]);
    expect(next.groups![0]).toMatchObject({ leadId: "scout", memberIds: ["scout", "solo"], logo: { seed: "t1", palette: 3, imageUrl: null } });
    expect(next.bots.map((bot) => bot.id)).toEqual(["scout", "solo"]);
    expect(next.bots[1]!.routines[0]).toMatchObject({ name: "Digest", enabled: false, schedule: { kind: "daily", time: "18:00", weekdays: [1, 2, 3, 4, 5] } });
    expect(apply([{ type: "delete_team", team: "t1" }]).groups).toEqual([]);
  });

  it("creates, updates and deletes rooms", () => {
    const created = apply([{ type: "create_room", name: "Studio room", team: "Ops" }]);
    const studio = created.groupChats!.find((entry) => entry.name === "Studio room")!;
    expect(studio).toMatchObject({ groupId: "t1", name: "Studio room" });
    expect(studio.members.map((member) => member.botId)).toEqual(["chief", "scout"]);
    expect(studio.threads).toHaveLength(1);
    expect(studio.threads[0]!.members.map((member) => member.botId)).toEqual(["chief", "scout"]);

    const updated = apply([{ type: "update_room", room: "Studio room", name: "Studio", add_members: ["Solo"], remove_members: ["Chief"] }], created);
    const studioNext = updated.groupChats!.find((entry) => entry.name === "Studio")!;
    expect(studioNext.members.map((member) => member.botId)).toEqual(["scout", "solo"]);
    expect(studioNext.threads[0]!.members.map((member) => member.botId)).toEqual(["scout", "solo"]);

    const deleted = apply([{ type: "delete_room", room: "Studio" }], updated);
    expect(deleted.groupChats!.some((entry) => entry.name === "Studio")).toBe(false);
    expect(() => apply([{ type: "create_room", name: "Empty" }])).toThrow("Give a team with active members or at least one active bot");
  });

  it("ignores legacy per-room routing fields and never writes them back on update", () => {
    for (const routing of [{ mode: "owner" }, { mode: "bot", botId: "scout" }, { mode: "jev" }]) {
      const legacy = GroupChatSchema.parse({ ...room(), routing });
      expect(legacy).not.toHaveProperty("routing");
      const values = setup({ groupChats: [legacy] });
      const removed = apply([{ type: "update_room", room: "Room", remove_members: ["Scout"] }], values);
      expect(removed.groupChats![0]).not.toHaveProperty("routing");
      expect(removed.groupChats![0]!.members.map((member) => member.botId)).toEqual(["chief"]);
      const readded = apply([{ type: "update_room", room: "Room", add_members: ["Scout"] }], removed);
      expect(readded.groupChats![0]).not.toHaveProperty("routing");
      expect(readded.groupChats![0]!.members.map((member) => member.botId)).toEqual(["chief", "scout"]);
    }
  });

  it("puts a new bot on the request's team unless the change names one", () => {
    const values = setup({ groups: [team({ instructions: "Keep it short." })] });
    const next = apply(withDefaultTeam([{ type: "create_bot", name: "Helper" }], "t1"), values);
    const helper = next.bots.find((bot) => bot.name === "Helper")!;
    expect(next.groups![0]!.memberIds).toContain(helper.id);
    expect(next.groups![0]).toMatchObject({ leadId: "chief", instructions: "Keep it short." });
    expect(describeChange({ type: "create_bot", name: "Helper", team: "Ops" })).toContain("joins team Ops");
    expect(withDefaultTeam([{ type: "create_bot", name: "Helper", team: "t1" }], "Ops")[0]).toMatchObject({ team: "t1" });
    expect(withDefaultTeam([{ type: "create_bot", name: "Helper" }], null)[0]).not.toHaveProperty("team");
    const room = withDefaultTeam([{ type: "create_room", name: "Auto room" }], "t1");
    expect(room[0]).toMatchObject({ type: "create_room", team: "t1" });
    expect(apply(room, values).groupChats!.find((entry) => entry.name === "Auto room")?.groupId).toBe("t1");
    const duplicateNames = setup({ groups: [team(), team({ id: "t2", name: "ops", leadId: "solo", memberIds: ["solo"] })], groupChats: [] });
    const byId = apply([{ type: "create_bot", name: "Exact", team: "t1" }], duplicateNames);
    expect(byId.groups!.find((group) => group.id === "t1")!.memberIds).toContain(byId.bots.find((bot) => bot.name === "Exact")!.id);
  });

  it("keeps admin-only rooms, rejects archived/duplicate/blank names, and drops removed task threads", () => {
    const adminSetup = setup({
      bots: [makeBot({ id: "chief", name: "Chief", isAdmin: true }), makeBot({ id: "scout", name: "Scout", archived: true })],
      groups: [],
      groupChats: [],
    });
    const created = apply([{ type: "create_room", name: "Solo room" }], adminSetup);
    const solo = created.groupChats![0]!;
    expect(solo.members).toEqual([{ botId: "chief" }]);
    expect(solo.threads[0]!.members).toEqual([{ botId: "chief", agentId: null }]);
    expect(() => apply([{ type: "create_room", name: "Solo room" }], created)).toThrow("already a room");
    expect(() => apply([{ type: "create_room", name: "  ", team: "Ops" }], adminSetup)).toThrow();
    expect(() => apply([{ type: "create_room", name: "Archived", members: ["Scout"] }], adminSetup)).toThrow("archived");

    const adminKept = apply([{ type: "update_room", room: "Solo room", remove_members: ["Chief"] }], created);
    expect(adminKept.groupChats![0]!.members).toEqual([{ botId: "chief" }]);

    const withTask = setup({
      groupChats: [room({
        members: [{ botId: "chief" }, { botId: "scout" }],
        threads: [
          { id: "task-thread", taskId: "task-1", title: "Task", members: [{ botId: "chief", agentId: "a-chief" }], createdAt: NOW, updatedAt: NOW },
        ],
      })],
    });
    const cleaned = apply([{ type: "update_room", room: "Room", remove_members: ["Chief"] }], withTask);
    expect(cleaned.groupChats![0]!.threads).toEqual([]);
  });

  it("sets defaults and presets", () => {
    const next = apply([{ type: "set_defaults", provider: "codex", contact_bots: "off" }, { type: "save_preset", bot: "Scout" }]);
    expect(next.defaults).toEqual({ provider: "codex", model: null, modeId: null, thinkingOptionId: null, contactBots: "off" });
    expect(next.presets!.map((preset) => preset.name)).toEqual(["Scout"]);
    expect(apply([{ type: "delete_preset", preset: "scout" }], next).presets).toEqual([]);
  });

  it("resolves app accounts by name on the host", () => {
    const accounts = [{ id: "ca_1", slug: "gmail", names: ["work"] }];
    const changes = resolveChanges(ChangesSchema.parse([{ type: "update_bot", bot: "Solo", add_apps: [{ app: "gmail", account: "Work" }] }]), { ...context, accounts });
    expect(changes[0]).toMatchObject({ add_apps: [{ app: "gmail", account: "ca_1" }] });
    expect(applyChanges(setup(), changes, { now: NOW, provider: "" }).bots[2]!.appRules).toEqual({ gmail: { tools: "all", account: "ca_1" } });
    expect(() => resolveChanges(ChangesSchema.parse([{ type: "update_bot", bot: "Solo", add_apps: [{ app: "slack", account: "x" }] }]), { ...context, accounts })).toThrow("slack isn't connected yet");
  });

  it("gives new bots the defaults' provider, else the host's pick", () => {
    expect(apply([{ type: "create_bot", name: "Juno" }]).bots[3]!.provider).toBe("claude");
    const withDefaults = setup({ defaults: { provider: "codex", model: "gpt", modeId: null, thinkingOptionId: null, contactBots: "off" } });
    expect(apply([{ type: "create_bot", name: "Juno" }], withDefaults).bots[3]).toMatchObject({ provider: "codex", model: "gpt", contactBots: "off" });
  });

  it("describes changes plainly and flags more access", () => {
    const changes = ChangesSchema.parse([
      { type: "create_team", name: "Studio", lead: "Juno", members: ["Juno", "Mika"] },
      { type: "update_bot", bot: "Scout", mode: "plan", allow_tools: ["github/search"], add_apps: [{ app: "gmail", tools: "read" }] },
      { type: "add_mcp_server", name: "files", command: "npx", args: ["files-mcp"] },
      { type: "delete_bot", bot: "Chief" },
    ]);
    expect(changes.map(describeChange)).toEqual([
      "**New team Studio**: led by Juno; with Mika",
      "**Scout**: approval mode plan; may use gmail (read-only tools); uses github/search without asking",
      "**New MCP server files**: runs `npx files-mcp`; off until it passes a test in Skills & Tools",
      "**Delete bot Chief**; its chats stay in Paseo's history",
    ]);
    expect(changeWarnings(changes)).toEqual([
      'Scout runs in approval mode "plan".',
      "Scout may use github/search without asking you.",
      "Scout may use gmail with your connected accounts.",
      "The files MCP server runs a program on this computer once it's on.",
      "Deletes the bot Chief.",
    ]);
  });

  it("gives an overview and a bot's details", () => {
    const text = setupOverview(setup(), PROVIDERS, null);
    expect(text).toContain("- Chief (id chief). claude · default model; team Ops (Chief of Staff); contact other bots: ask.");
    expect(text).toContain("- fetched: From GitHub [needs review]");
    expect(text).toContain("- github [off, untested]");
    expect(text).toContain("- Room (id r1): members Chief, Scout.");
    expect(text).toContain("How this installation works:");
    expect(text).toContain("create_team");
    expect(text).toContain("update_room add_members");
    expect(text).toContain("propose_soul");
    expect(text).toContain("- claude: models opus (default) [thinking: low, high], haiku; modes default (default), plan");
    expect(text).toContain("Connected apps: not set up.");
    const details = botDetails(setup(), "scout");
    expect(details).toContain("Instructions (Soul):\n(none)");
    expect(details).toContain("How this installation works:");
    expect(describeChange({ type: "update_bot", bot: "Scout", instructions: "Be concise and never use tables." })).toContain("Be concise and never use tables.");
    const longSoul = "规则".repeat(5000);
    const card = proposalChangesText([{ type: "update_bot", bot: "Scout", instructions: longSoul }]);
    expect(card).toContain(longSoul);
    expect(card).toContain("~~~text");
    expect(() => apply([{ type: "update_bot", bot: "Scout", instructions: "汉".repeat(9000) }])).toThrow("over 24 KB");
  });
});

describe("provider snapshot", () => {
  it("keeps enabled providers and selectable models, and picks a ready default", () => {
    const entries = [
      { provider: "codex", enabled: true, status: "ready", models: [{ id: "gpt", label: "GPT", isDefault: true, thinkingOptions: [{ id: "low" }] }, { id: "old", label: "Old", isSelectable: false }], modes: [{ id: "auto", label: "Auto" }], defaultModeId: "auto" },
      { provider: "claude", enabled: true, status: "loading" },
      { provider: "gemini", enabled: false, status: "ready" },
    ];
    expect(providerInfo(entries)).toEqual([
      { id: "codex", models: [{ id: "gpt", label: "GPT", isDefault: true, thinking: ["low"] }], modes: [{ id: "auto", label: "Auto" }], defaultModeId: "auto" },
      { id: "claude", models: [], modes: [], defaultModeId: null },
    ]);
    expect(readyProvider(entries)).toBe("codex");
    expect(readyProvider([...entries, { provider: "claude", enabled: true, status: "ready" }])).toBe("claude");
  });
});
