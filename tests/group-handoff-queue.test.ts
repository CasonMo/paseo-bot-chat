import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { GROUP_HANDOFF_METADATA, groupHandoffRequests, type GroupHandoffPending } from "../shared/handoff";
import { relayMessageId, type GroupRelayChain } from "../shared/group-chat";
import { appendGroupHandoffRequest, handoffDeliveryHash, MAX_PENDING_HANDOFFS, removeGroupHandoffRequests } from "../server/group-handoff";
import { HandoffNotifications } from "../server/handoff-notifications";
import { fakeHost, makeBot } from "./helpers";

let home: string;
const previousHome = process.env.PASEO_HOME;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "paseo-handoff-queue-")); process.env.PASEO_HOME = home; });
afterEach(async () => { if (previousHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = previousHome; await rm(home, { recursive: true, force: true }); });

const at = "2026-12-02T00:00:00.000Z";

function paseoStore() {
  const agents = new Map<string, { id: string; status: string; labels: Record<string, string>; metadata: Record<string, unknown>; archivedAt: string | null; pendingPermissions: unknown[]; title: string | null }>();
  const sent: Array<{ id: string; text: string; options: unknown }> = [];
  const paseo = {
    agents: {
      ref: (id: string) => ({
        refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
        setMetadata: async (patch: Record<string, unknown>) => {
          const agent = agents.get(id);
          if (!agent) return;
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete agent.metadata[key];
            else agent.metadata[key] = value;
          }
        },
        send: async (text: string, options: unknown) => { sent.push({ id, text, options }); },
      }),
    },
  } as never;
  return { agents, sent, paseo };
}

function entry(hash: string, atTime: string, requester = "agent-lead"): GroupHandoffPending {
  return {
    requesterBotId: "bot-lead", requesterAgentId: requester, groupId: "room-1", threadId: "thread-1",
    request: "please check", deliveryHash: hash, at: atTime,
  };
}

describe("room handoff queue", () => {
  it("keeps long-lived pending requests and completes a maximum-length chain token by fixed hash", async () => {
    const store = paseoStore();
    const lead = makeBot({ id: "bot-lead", name: "Lead" });
    const worker = makeBot({ id: "bot-worker", name: "Worker" });
    const host = fakeHost([lead, worker]);
    const values = (await host.values())!;
    values.groupChats = [{
      id: "room-1", name: "Room", groupId: null,
      members: [{ botId: lead.id }, { botId: worker.id }],
      threads: [{ id: "thread-1", title: "Main", members: [{ botId: lead.id, agentId: "agent-lead" }, { botId: worker.id, agentId: "agent-worker" }], createdAt: at, updatedAt: at }],
      createdAt: at, updatedAt: at,
    }];
    store.agents.set("agent-lead", { id: "agent-lead", status: "idle", labels: { [BOT_LABEL]: lead.id, [GROUP_CHAT_LABEL]: "room-1" }, metadata: {}, archivedAt: null, pendingPermissions: [], title: "Lead" });
    store.agents.set("agent-worker", { id: "agent-worker", status: "idle", labels: { [BOT_LABEL]: worker.id, [GROUP_CHAT_LABEL]: "room-1", [GROUP_THREAD_LABEL]: "thread-1" }, metadata: {}, archivedAt: null, pendingPermissions: [], title: "Worker" });
    host.attach(store.paseo);

    const long = "x".repeat(200);
    const chain: GroupRelayChain = {
      chain: long, room: "room-1", source: "agent-lead", turn: "y".repeat(200), target: "bot-worker",
      depth: 4, returns: 1,
      visits: { [long]: 2, ["a".repeat(200)]: 2, ["b".repeat(200)]: 1 },
      last: "bot-lead",
    };
    const token = relayMessageId(chain);
    expect(token.length).toBeGreaterThan(400);
    const pendingEntry = entry(handoffDeliveryHash(token), new Date(Date.now() - 25 * 60 * 60_000).toISOString());
    await appendGroupHandoffRequest(store.paseo, { agentId: "agent-worker", roomId: "room-1", entry: pendingEntry });
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata)).toHaveLength(1);
    const stored = String(store.agents.get("agent-worker")!.metadata[GROUP_HANDOFF_METADATA]);
    expect(stored).not.toContain(token);
    expect(stored.length).toBeLessThan(2000);

    const timelines = new Map<string, Array<{ turnId: string; item: Record<string, unknown> }>>();
    timelines.set("agent-worker", [
      {
        turnId: "worker-long",
        item: {
          type: "tool_call", callId: "paseo-agent-message:" + token, name: "agent_message", status: "completed",
          agentMessage: { event: "message", sender: { id: "agent-lead" }, text: "long prompt" },
          detail: { type: "plain_text", text: "long prompt" },
        },
      },
      { turnId: "worker-long", item: { type: "assistant_message", text: "long completed" } },
    ]);
    const fullPaseo = {
      agents: {
        ref: (id: string) => ({
          refresh: async () => store.agents.has(id) ? { agent: store.agents.get(id) } : null,
          setMetadata: async (patch: Record<string, unknown>) => {
            const agent = store.agents.get(id);
            if (!agent) return;
            for (const [key, value] of Object.entries(patch)) {
              if (value === null) delete agent.metadata[key];
              else agent.metadata[key] = value;
            }
          },
          send: async (text: string, options: unknown) => { store.sent.push({ id, text, options }); },
          timeline: {
            refetch: async () => ({ entries: timelines.get(id) ?? [], hasOlder: false, hasNewer: false, error: null }),
          },
        }),
      },
    } as never;
    host.attach(fullPaseo);
    const notifications = new HandoffNotifications(host, join(home, "notices"));
    await notifications.finished({
      agent: { id: "agent-worker", metadata: store.agents.get("agent-worker")!.metadata },
      turnId: "worker-long", outcome: { kind: "completed" },
    }, fullPaseo);
    expect(store.sent).toHaveLength(1);
    expect(store.sent[0]!.id).toBe("agent-lead");
    expect(store.sent[0]!.text).toContain("long completed");
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata)).toHaveLength(0);
    await notifications.stop();
  });

  it("rejects a new request at capacity while preserving every pending record", async () => {
    const store = paseoStore();
    store.agents.set("agent-worker", { id: "agent-worker", status: "idle", labels: {}, metadata: {}, archivedAt: null, pendingPermissions: [], title: "Worker" });
    for (let index = 0; index < MAX_PENDING_HANDOFFS; index++) {
      await appendGroupHandoffRequest(store.paseo, { agentId: "agent-worker", roomId: "room-1", entry: entry(handoffDeliveryHash(`delivery-${index}`), new Date().toISOString()) });
    }
    const before = String(store.agents.get("agent-worker")!.metadata[GROUP_HANDOFF_METADATA]);
    const records = groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata);
    expect(records).toHaveLength(MAX_PENDING_HANDOFFS);
    await expect(appendGroupHandoffRequest(store.paseo, {
      agentId: "agent-worker", roomId: "room-1", entry: entry(handoffDeliveryHash("one-too-many"), new Date().toISOString()),
    })).rejects.toThrow(/maximum number of pending room handoff/);
    expect(String(store.agents.get("agent-worker")!.metadata[GROUP_HANDOFF_METADATA])).toBe(before);
    // A duplicate retry of an already pending delivery still succeeds without growing the queue.
    await expect(appendGroupHandoffRequest(store.paseo, {
      agentId: "agent-worker", roomId: "room-1", entry: entry(handoffDeliveryHash("delivery-0"), new Date().toISOString()),
    })).resolves.toBeUndefined();
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata)).toHaveLength(MAX_PENDING_HANDOFFS);
    await removeGroupHandoffRequests(store.paseo, {
      agentId: "agent-worker", roomId: "room-1",
      matches: (item) => item.deliveryHash === handoffDeliveryHash("delivery-0"),
    });
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata)).toHaveLength(MAX_PENDING_HANDOFFS - 1);
    await appendGroupHandoffRequest(store.paseo, {
      agentId: "agent-worker", roomId: "room-1", entry: entry(handoffDeliveryHash("one-too-many"), new Date().toISOString()),
    });
    expect(groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata)).toHaveLength(MAX_PENDING_HANDOFFS);
  });

  it("serializes concurrent appends and removals without losing requests and dedupes the same delivery", async () => {
    const store = paseoStore();
    store.agents.set("agent-worker", { id: "agent-worker", status: "idle", labels: {}, metadata: {}, archivedAt: null, pendingPermissions: [], title: "Worker" });
    const first = entry(handoffDeliveryHash("delivery-a"), new Date().toISOString());
    const second = entry(handoffDeliveryHash("delivery-b"), new Date().toISOString(), "agent-review");
    const third = entry(handoffDeliveryHash("delivery-c"), new Date().toISOString(), "agent-review");
    await Promise.all([
      appendGroupHandoffRequest(store.paseo, { agentId: "agent-worker", roomId: "room-1", entry: first }),
      appendGroupHandoffRequest(store.paseo, { agentId: "agent-worker", roomId: "room-1", entry: second }),
      appendGroupHandoffRequest(store.paseo, { agentId: "agent-worker", roomId: "room-1", entry: first }),
    ]);
    let pending = groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata);
    expect(pending.map((item) => item.deliveryHash).sort()).toEqual([first.deliveryHash!, second.deliveryHash!].sort());
    await Promise.all([
      removeGroupHandoffRequests(store.paseo, { agentId: "agent-worker", roomId: "room-1", matches: (item) => item.deliveryHash === first.deliveryHash }),
      appendGroupHandoffRequest(store.paseo, { agentId: "agent-worker", roomId: "room-1", entry: third }),
    ]);
    pending = groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, store.agents.get("agent-worker")!.metadata);
    expect(pending.map((item) => item.deliveryHash).sort()).toEqual([second.deliveryHash!, third.deliveryHash!].sort());
  });

  it("reads legacy single-object metadata as one pending request", () => {
    const legacy = { requesterBotId: "bot-lead", requesterAgentId: "agent-lead", groupId: "room-1", threadId: "thread-1", request: "old" };
    const parsed = groupHandoffRequests({ [GROUP_CHAT_LABEL]: "room-1" }, { [GROUP_HANDOFF_METADATA]: JSON.stringify(legacy) });
    expect(parsed).toEqual([legacy]);
  });
});
