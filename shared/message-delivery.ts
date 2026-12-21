import type { WireAttachment } from "./attachments";

interface DeliveryPayload {
  images?: { data: string; mimeType: string }[];
  attachments?: WireAttachment[];
}

/** User requests and unattended prompts must wait for the current turn.
 * Agent-to-agent handoffs carry sourceAgentId and have their own protocol. */
export function queuedDelivery(messageId?: string, payload?: DeliveryPayload) {
  return delivery("queue", messageId, payload);
}

/** An explicitly confirmed human steer. It joins the running turn when the
 * provider supports steering and may replace that turn otherwise. */
export function steerDelivery(messageId?: string, payload?: DeliveryPayload) {
  return delivery("steer", messageId, payload);
}

function delivery<T extends "queue" | "steer">(activeTurnBehavior: T, messageId?: string, payload?: DeliveryPayload) {
  return {
    activeTurnBehavior,
    ...(messageId ? { messageId } : {}),
    ...(payload?.images?.length ? { images: payload.images } : {}),
    ...(payload?.attachments?.length ? { attachments: payload.attachments } : {}),
  };
}
