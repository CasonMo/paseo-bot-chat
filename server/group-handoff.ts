import { createHash } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { BOT_LABEL, GROUP_CHAT_LABEL, GROUP_THREAD_LABEL } from "../shared/bot";
import { GROUP_HANDOFF_METADATA, groupHandoffRequests, type GroupHandoffPending } from "../shared/handoff";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, readRegularText } from "./files";
import type { BotsHost } from "./host";
import type { PaseoApi } from "./paseo";
import { withRelayLock } from "./relay-chain";

/** Capacity of the per-member pending handoff queue. Reaching it rejects new requests; existing ones stay. */
export const MAX_PENDING_HANDOFFS = 20;

const GroupHandoffIntentSchema = z.object({
  deliveryHash: z.string().regex(/^[a-f0-9]{64}$/),
  agentId: z.string().min(1).max(200),
  roomId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  targetBotId: z.string().min(1).max(200).optional(),
  messageId: z.string().min(1).max(200_000),
  prompt: z.string().min(1).max(200_000),
  sourceAgentId: z.string().min(1).max(200),
  createdAt: z.number().finite(),
});
export type GroupHandoffIntent = z.infer<typeof GroupHandoffIntentSchema>;

function intentsDirectory(): string {
  return join(pluginDataPath(), "handoff-intents");
}
function intentPath(deliveryHash: string): string {
  return join(intentsDirectory(), `${deliveryHash}.json`);
}

/**
 * Persists the exact send request before appending its pending handoff. On
 * supported Paseo (0.19.0+) agent-sourced sends are admitted through
 * `accept` into a persistent queue keyed by agent + messageId + fingerprint;
 * `accepted` means durably queued (not dispatched) and the completed receipt
 * is written when the queue dispatches the item. Replaying this intent is
 * idempotent: a queued or completed identity is not duplicated, an ambiguous
 * pending receipt reports `agent_request_outcome_unknown`, and a request that
 * never reached the daemon can safely be sent now.
 */
export async function saveGroupHandoffIntent(intent: GroupHandoffIntent): Promise<void> {
  const parsed = GroupHandoffIntentSchema.parse(intent);
  await mkdir(intentsDirectory(), { recursive: true, mode: 0o700 });
  await ensureRealDirectory(intentsDirectory());
  await atomicWrite(intentPath(parsed.deliveryHash), JSON.stringify(parsed));
}

export async function clearGroupHandoffIntent(deliveryHash: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(deliveryHash)) return;
  await rm(intentPath(deliveryHash), { force: true });
}

export async function clearGroupHandoffIntents(entries: readonly GroupHandoffPending[]): Promise<void> {
  for (const entry of entries) {
    if (entry.deliveryHash) await clearGroupHandoffIntent(entry.deliveryHash).catch(() => {});
  }
}

export async function listGroupHandoffIntents(): Promise<GroupHandoffIntent[]> {
  let names: string[];
  try {
    names = await readdir(intentsDirectory());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const intents: GroupHandoffIntent[] = [];
  for (const name of names) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const text = await readRegularText(join(intentsDirectory(), name), 256 * 1024).catch(() => null);
    if (text === null) continue;
    try {
      intents.push(GroupHandoffIntentSchema.parse(JSON.parse(text)));
    } catch (error) {
      console.warn("[paseo-bot-chat] ignoring a malformed handoff send intent", name, error);
    }
  }
  return intents;
}

export async function retryGroupHandoffIntent(
  paseo: PaseoApi,
  intent: GroupHandoffIntent,
): Promise<"accepted" | "unknown" | "conflict" | "failed"> {
  try {
    await paseo.agents.ref(intent.agentId).send(intent.prompt, {
      messageId: intent.messageId,
      activeTurnBehavior: "steer",
      sourceAgentId: intent.sourceAgentId,
    });
    return "accepted";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("agent_request_outcome_unknown")) return "unknown";
    if (message.includes("agent_request_key_conflict")) return "conflict";
    return "failed";
  }
}

/**
 * Re-checks whether a pending request actually landed after an uncertain
 * append response. Returns null when the target could not be refreshed, which
 * callers must treat as unknown and keep both the intent and pending state.
 */
export async function hasGroupHandoffPending(
  paseo: PaseoApi,
  input: { agentId: string; roomId: string; deliveryHash: string },
): Promise<boolean | null> {
  try {
    const snapshot = await paseo.agents.ref(input.agentId).refresh();
    // A null fetch can mean the agent is filtered out by provider visibility,
    // not that it was deleted; report unknown so callers keep the intent.
    if (!snapshot) return null;
    const labels = snapshot.agent.labels;
    if (!labels || !labels[GROUP_CHAT_LABEL]) return null;
    if (labels[GROUP_CHAT_LABEL] !== input.roomId) return false;
    return groupHandoffRequests(labels, snapshot.agent.metadata)
      .some((entry) => entry.deliveryHash === input.deliveryHash);
  } catch {
    return null;
  }
}

function metaLock(agentId: string): string {
  return `handoff-meta:${agentId}`;
}

/** Fixed-size identity for a relayed message id (which grows with the number of participating bots). */
export function handoffDeliveryHash(deliveryId: string): string {
  return createHash("sha256").update(deliveryId).digest("hex");
}

async function readMetadata(paseo: PaseoApi, agentId: string): Promise<Record<string, unknown>> {
  const ref = paseo.agents.ref(agentId) as { refresh?: () => Promise<{ agent: { metadata?: Record<string, unknown> } } | null> };
  if (typeof ref.refresh !== "function") return {};
  const snapshot = await ref.refresh();
  return snapshot?.agent.metadata ?? {};
}

/**
 * Paseo's send RPC throws the same plain Error for a server rejection and for
 * an uncertain transport failure, so error text is never proof that a request
 * was not accepted. Confirm the target agent and room independently: only a
 * confirmed deleted/archived/closed agent or missing room/thread clears the
 * pending entry. Everything else stays queued for timeline reconciliation.
 */
export async function reconcileFailedGroupHandoff(
  paseo: PaseoApi,
  host: BotsHost,
  input: { agentId: string; roomId: string; threadId: string; deliveryHash: string },
): Promise<"unavailable" | "uncertain"> {
  let snapshot: Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>;
  try {
    snapshot = await paseo.agents.ref(input.agentId).refresh();
  } catch (error) {
    console.warn("[paseo-bot-chat] couldn't confirm a failed room handoff delivery; keeping it queued", error);
    return "uncertain";
  }
  if (!snapshot) return "uncertain";
  if (!snapshot.agent.labels || !snapshot.agent.labels[BOT_LABEL] || !snapshot.agent.labels[GROUP_CHAT_LABEL]) return "uncertain";
  let unavailable = false;
  if (snapshot) {
    const agent = snapshot.agent;
    const labels = agent.labels ?? {};
    if (agent.archivedAt || agent.status === "closed") {
      unavailable = true;
    } else if (labels[GROUP_CHAT_LABEL] !== input.roomId
      || (labels[GROUP_THREAD_LABEL] && labels[GROUP_THREAD_LABEL] !== input.threadId)) {
      unavailable = true;
    } else {
      const values = await host.values().catch(() => null);
      if (values) {
        const room = values.groupChats?.find((entry) => entry.id === input.roomId);
        const thread = room?.threads.find((entry) => entry.id === input.threadId);
        const botId = labels[BOT_LABEL];
        if (!room || !thread || !botId
          || !room.members.some((member) => member.botId === botId)
          || !thread.members.some((member) => member.botId === botId)) {
          unavailable = true;
        }
      }
    }
  }
  if (!unavailable) return "uncertain";
  await removeGroupHandoffRequests(paseo, {
    agentId: input.agentId, roomId: input.roomId,
    matches: (entry) => entry.deliveryHash === input.deliveryHash,
  }).catch((error) => console.warn("[paseo-bot-chat] couldn't clear a failed room handoff", error));
  await clearGroupHandoffIntent(input.deliveryHash).catch(() => {});
  return "unavailable";
}

/**
 * Adds one room handoff request without overwriting concurrent requests for the
 * same member. Pending entries never expire silently: a full queue rejects the
 * new submission with a visible error while keeping every existing request.
 */
export async function appendGroupHandoffRequest(
  paseo: PaseoApi,
  input: { agentId: string; roomId: string; entry: GroupHandoffPending },
): Promise<void> {
  await withRelayLock(metaLock(input.agentId), async () => {
    const metadata = await readMetadata(paseo, input.agentId);
    const pending = groupHandoffRequests({ [GROUP_CHAT_LABEL]: input.roomId }, metadata);
    if (input.entry.deliveryHash && pending.some((entry) => entry.deliveryHash === input.entry.deliveryHash)) return;
    if (pending.length >= MAX_PENDING_HANDOFFS) {
      throw new Error("This member already has the maximum number of pending room handoff requests. Wait for one to finish before asking again.");
    }
    const next = [...pending, input.entry];
    await paseo.agents.ref(input.agentId).setMetadata({ [GROUP_HANDOFF_METADATA]: JSON.stringify(next) });
  });
}

/** Removes only the handoffs a finished/canceled turn delivered; other pending requests stay queued. */
export async function removeGroupHandoffRequests(
  paseo: PaseoApi,
  input: { agentId: string; roomId: string; matches: (entry: GroupHandoffPending) => boolean },
): Promise<void> {
  await withRelayLock(metaLock(input.agentId), async () => {
    const metadata = await readMetadata(paseo, input.agentId);
    const pending = groupHandoffRequests({ [GROUP_CHAT_LABEL]: input.roomId }, metadata);
    if (!pending.some(input.matches)) return;
    const remaining = pending.filter((entry) => !input.matches(entry));
    await paseo.agents.ref(input.agentId).setMetadata({
      [GROUP_HANDOFF_METADATA]: remaining.length > 0 ? JSON.stringify(remaining) : null,
    });
  });
}
