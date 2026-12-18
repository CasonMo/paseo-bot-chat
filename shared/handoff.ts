import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { BOT_LABEL, GROUP_CHAT_LABEL } from "./bot";

export const ASKED_BY_LABEL = "paseo-bot-team.asked-by";
export const ASKED_IN_LABEL = "paseo-bot-team.asked-in";
export const ASK_NOTIFY_LABEL = "paseo-bot-team.notify";
export const HANDOFF_REQUEST_METADATA = "paseo-bot-team.handoff-request";
export const HandoffRequestSchema = z.object({
  requesterBotId: z.string().min(1).max(200),
  requesterAgentId: z.string().min(1).max(200),
  notify: z.boolean(),
});

/** Labels identify the delegating bot permanently; metadata routes a later request. */
export function handoffRequest(labels: Record<string, string> | undefined, metadata?: Readonly<Record<string, unknown>>) {
  if (!labels?.[BOT_LABEL] || !labels[ASKED_BY_LABEL]) return null;
  if (metadata?.[HANDOFF_REQUEST_METADATA] !== undefined) {
    const parsed = HandoffRequestSchema.safeParse(metadata[HANDOFF_REQUEST_METADATA]);
    return parsed.success && parsed.data.requesterBotId === labels[ASKED_BY_LABEL] ? parsed.data : null;
  }
  return labels[ASKED_IN_LABEL] ? { requesterBotId: labels[ASKED_BY_LABEL]!, requesterAgentId: labels[ASKED_IN_LABEL]!, notify: labels[ASK_NOTIFY_LABEL] === "true" } : null;
}

/** Marks a room member's turn as work requested by another member in the same topic. */
export const GROUP_HANDOFF_METADATA = "paseo-bot-team.group-handoff";
export const GroupHandoffRequestSchema = z.object({
  requesterBotId: z.string().min(1).max(200),
  requesterAgentId: z.string().min(1).max(200),
  groupId: z.string().min(1).max(200),
  threadId: z.string().min(1).max(200),
  request: z.string().max(600),
});
export type GroupHandoffRequest = z.infer<typeof GroupHandoffRequestSchema>;

/**
 * A queued room handoff. `deliveryHash` is a fixed-size SHA-256 of the relay
 * message id; storing the hash instead of the full token keeps metadata bounded
 * even for maximum-depth chains whose base64url token is several KB long.
 */
export const GroupHandoffPendingSchema = GroupHandoffRequestSchema.extend({
  deliveryHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  at: z.string().max(100).optional(),
});
export type GroupHandoffPending = z.infer<typeof GroupHandoffPendingSchema>;

export function groupHandoffMetadataJson(entries: readonly GroupHandoffPending[]): string {
  return JSON.stringify(entries);
}

/** All pending room handoffs for this room; supports both the legacy single object and the queued array form. */
export function groupHandoffRequests(labels: Record<string, string> | undefined, metadata?: Readonly<Record<string, unknown>>): GroupHandoffPending[] {
  const groupId = labels?.[GROUP_CHAT_LABEL];
  if (!groupId) return [];
  const raw = metadata?.[GROUP_HANDOFF_METADATA];
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw) as unknown; } catch { return []; }
  }
  if (Array.isArray(value)) {
    const pending: GroupHandoffPending[] = [];
    for (const entry of value) {
      const parsed = GroupHandoffPendingSchema.safeParse(entry);
      if (parsed.success && parsed.data.groupId === groupId) pending.push(parsed.data);
    }
    return pending;
  }
  const single = GroupHandoffRequestSchema.safeParse(value);
  return single.success && single.data.groupId === groupId ? [single.data] : [];
}

export function groupHandoffRequest(labels: Record<string, string> | undefined, metadata?: Readonly<Record<string, unknown>>): GroupHandoffRequest | null {
  const pending = groupHandoffRequests(labels, metadata);
  return pending.length > 0 ? pending[pending.length - 1]! : null;
}

export const HandoffStatusSchema = z.object({
  state: z.enum(["running", "permission", "error", "finished", "archived"]),
  reply: z.string().max(6000),
  error: z.string().max(1000).nullable(),
});
export type HandoffStatus = z.infer<typeof HandoffStatusSchema>;
export const HandoffCardSchema = z.object({
  requesterBotId: z.string().min(1).max(200),
  requesterAgentId: z.string().min(1).max(200),
  targetBotId: z.string().min(1).max(200),
  targetAgentId: z.string().min(1).max(200),
  targetName: z.string().min(1).max(200),
  /** Set when the work runs in a room topic instead of a private bot chat. */
  groupId: z.string().min(1).max(200).optional(),
  threadId: z.string().min(1).max(200).optional(),
  request: z.string().max(600),
  createdAt: z.string(),
  status: HandoffStatusSchema,
});
export type HandoffCard = z.infer<typeof HandoffCardSchema>;
export const HANDOFF_CARD = { kind: "bot-handoff", version: 1 } as const;

export const handoffStatusRpc = defineRpc({
  name: "bots.handoffs.status",
  input: z.object({ requesterAgentId: z.string().min(1).max(200), targetAgentId: z.string().min(1).max(200) }).strict(),
  output: z.object({ status: HandoffStatusSchema.nullable() }),
});

export function handoffSearchText(card: HandoffCard): string {
  return [card.targetName, card.request, card.status.reply, card.status.error ?? ""].join("\n");
}
