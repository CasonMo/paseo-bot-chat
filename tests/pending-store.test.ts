import { describe, expect, it } from "vitest";
import { isChatEmpty } from "../client/chat/empty";
import { clearPending, movePendingMessages, PENDING_MAX_AGE_MS, pendingFor, prunePending, setPendingMessage } from "../client/chat/pending-store";
import type { ChatState } from "../client/useChat";

const chat = (patch: Partial<ChatState> = {}): ChatState => ({
  entries: [],
  agent: null,
  loading: false,
  error: null,
  hasOlder: false,
  loadingOlder: false,
  retrying: false,
  loadOlder() {},
  retry() {},
  ...patch,
});

describe("pending message store", () => {
  it("moves a new chat's pending row to the chat it starts", () => {
    const from = "host:bot:new";
    const to = "host:bot:chat-1";
    setPendingMessage(from, { messageId: "m1", text: "hello" }, "pending");
    expect(pendingFor(from)).toHaveLength(1);
    movePendingMessages(from, to);
    expect(pendingFor(from)).toHaveLength(0);
    expect(pendingFor(to)[0]?.text).toBe("hello");
    setPendingMessage(from, { messageId: "m1", text: "hello" }, "sent");
    expect(pendingFor(from)).toHaveLength(0);
    clearPending(to);
  });

  it("drops a failed row and prunes stale rows", () => {
    const key = "host:bot:chat-2";
    setPendingMessage(key, { messageId: "m1", text: "hello" }, "pending");
    setPendingMessage(key, { messageId: "m1", text: "hello" }, "failed");
    expect(pendingFor(key)).toHaveLength(0);
    setPendingMessage(key, { messageId: "m2", text: "old" }, "sent");
    prunePending(key, Date.now() + PENDING_MAX_AGE_MS + 1);
    expect(pendingFor(key)).toHaveLength(0);
  });

  it("never creates or resurrects a row on sent", () => {
    const key = "host:bot:chat-3";
    setPendingMessage(key, { messageId: "m1", text: "hello" }, "sent");
    expect(pendingFor(key)).toHaveLength(0);
    setPendingMessage(key, { messageId: "m2", text: "old" }, "pending");
    prunePending(key, Date.now() + PENDING_MAX_AGE_MS + 1);
    setPendingMessage(key, { messageId: "m2", text: "old" }, "sent");
    expect(pendingFor(key)).toHaveLength(0);
  });
});

describe("empty chat", () => {
  it("shows a pending row instead of the welcome card", () => {
    expect(isChatEmpty(chat(), [])).toBe(true);
    expect(isChatEmpty(chat(), [{ messageId: "m1", text: "hello", timestamp: Date.now() }])).toBe(false);
    expect(isChatEmpty(chat({ loading: true }), [])).toBe(false);
    expect(isChatEmpty(chat({ agent: { status: "running", pendingPermissions: [] } as never }), [])).toBe(false);
  });
});
