import type { ChatState } from "../useChat";
import type { PendingUserMessage } from "./stream/model";

/** The welcome card must give way to a pending row, even before the timeline catches up. */
export function isChatEmpty(chat: ChatState, pending: readonly PendingUserMessage[]): boolean {
  return chat.entries.length === 0 && pending.length === 0 && !chat.loading && !chat.error && chat.agent?.status !== "running" && chat.agent?.status !== "initializing" && (chat.agent?.pendingPermissions.length ?? 0) === 0;
}
