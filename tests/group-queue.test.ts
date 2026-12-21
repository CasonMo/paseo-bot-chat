import { describe, expect, it } from "vitest";
import { enqueueGroupMessage, enqueueGroupMessageOnce, pauseGroupQueuedTarget, prioritizeGroupQueuedMessage, readGroupQueuedMessages, removeGroupQueuedMessage, requeueGroupMessage, resumeGroupQueuedTarget, takeGroupQueuedMessage, updateGroupQueuedMessage } from "../client/chat/group-queue";

describe("room queue", () => {
  it("keeps queued messages across pane mounts and removes them when sent", () => {
    const key = "room-1:thread-1";
    enqueueGroupMessage(key, { id: "m1", text: "first", attachments: [] });
    enqueueGroupMessage(key, { id: "m2", text: "second", attachments: [] });
    expect(takeGroupQueuedMessage(key, "m1")?.text).toBe("first");
    expect(takeGroupQueuedMessage(key, "m1")).toBeNull();
    removeGroupQueuedMessage(key, "m2");
    expect(takeGroupQueuedMessage(key, "m2")).toBeNull();
  });

  it("puts a failed send back at the front without duplicating it", () => {
    const key = "room-2:thread-1";
    enqueueGroupMessage(key, { id: "a", text: "first", attachments: [] });
    enqueueGroupMessage(key, { id: "b", text: "second", attachments: [] });
    requeueGroupMessage(key, { id: "b", text: "second", attachments: [] });
    expect(takeGroupQueuedMessage(key, "b")?.text).toBe("second");
    expect(takeGroupQueuedMessage(key, "a")?.text).toBe("first");
  });

  it("updates a queued message in place while it is being edited", () => {
    const key = "room-3:thread-1";
    enqueueGroupMessage(key, { id: "a", text: "first", attachments: [] });
    enqueueGroupMessage(key, { id: "b", text: "second", attachments: [] });
    updateGroupQueuedMessage(key, { id: "a", text: "edited", attachments: [] });
    expect(takeGroupQueuedMessage(key, "a")?.text).toBe("edited");
    expect(takeGroupQueuedMessage(key, "b")?.text).toBe("second");
  });

  it("keeps a seed with the same stable id from being queued twice", () => {
    const key = "room-4:thread-1";
    expect(enqueueGroupMessageOnce(key, { id: "seed", messageId: "seed", text: "context", attachments: [] })).toBe(true);
    expect(enqueueGroupMessageOnce(key, { id: "seed", messageId: "seed", text: "context", attachments: [] })).toBe(false);
    expect(takeGroupQueuedMessage(key, "seed")?.text).toBe("context");
  });

  it("prioritizes a queued message while keeping its id, prompts and targets", () => {
    const key = "room-5:thread-1";
    enqueueGroupMessage(key, { id: "a", messageId: "ma", text: "first", attachments: [], targets: ["alice"], prompts: { alice: "prompt-a" } });
    enqueueGroupMessage(key, { id: "b", messageId: "mb", text: "second", attachments: [], targets: ["bob"], prompts: { bob: "prompt-b" } });
    prioritizeGroupQueuedMessage(key, "b");
    expect(readGroupQueuedMessages(key)).toEqual([
      { id: "b", messageId: "mb", text: "second", attachments: [], targets: ["bob"], prompts: { bob: "prompt-b" } },
      { id: "a", messageId: "ma", text: "first", attachments: [], targets: ["alice"], prompts: { alice: "prompt-a" } },
    ]);
  });

  it("pauses and resumes one member without touching other targets", () => {
    const key = "room-6:thread-1";
    enqueueGroupMessage(key, { id: "both", messageId: "mboth", text: "both", attachments: [], targets: ["alice", "bob"], prompts: { alice: "pa", bob: "pb" } });
    enqueueGroupMessage(key, { id: "bob-only", text: "bob only", attachments: [], targets: ["bob"] });
    pauseGroupQueuedTarget(key, "alice");
    let items = readGroupQueuedMessages(key);
    expect(items[0]?.pausedTargets).toEqual(["alice"]);
    expect(items[1]?.pausedTargets).toBeUndefined();
    expect(items[0]?.prompts).toEqual({ alice: "pa", bob: "pb" });
    expect(items[0]?.messageId).toBe("mboth");

    resumeGroupQueuedTarget(key, "alice");
    items = readGroupQueuedMessages(key);
    expect(items[0]?.pausedTargets).toBeUndefined();
    expect(items[0]?.prompts).toEqual({ alice: "pa", bob: "pb" });
  });
});
