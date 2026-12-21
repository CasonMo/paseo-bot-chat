import type { WireAttachment } from "./attachments";

/** User requests and unattended prompts must wait for the current turn.
 * Agent-to-agent handoffs carry sourceAgentId and have their own protocol. */
export function queuedDelivery(messageId?: string, payload?: {
  images?: { data: string; mimeType: string }[];
  attachments?: WireAttachment[];
}) {
  return {
    activeTurnBehavior: "queue" as const,
    ...(messageId ? { messageId } : {}),
    ...(payload?.images?.length ? { images: payload.images } : {}),
    ...(payload?.attachments?.length ? { attachments: payload.attachments } : {}),
  };
}
