import { describe, expect, it } from "vitest";
import { createMemoryQueue } from "../client/chat/memory-queue";

type Item = { id: string; text: string; attachments: { id: string }[] };
const item = (id: string, text = id): Item => ({ id, text, attachments: [] });

describe("shared memory queue", () => {
  it("enqueues, takes, removes, updates and requeues per key", () => {
    const queue = createMemoryQueue<Item>();
    queue.enqueue("a", item("1", "first"));
    queue.enqueue("a", item("2", "second"));
    queue.enqueue("b", item("3", "other"));

    expect(queue.read("a").map((entry) => entry.id)).toEqual(["1", "2"]);
    expect(queue.take("a", "1")?.text).toBe("first");
    expect(queue.take("a", "1")).toBeNull();

    queue.update("a", item("2", "edited"));
    expect(queue.read("a")[0]?.text).toBe("edited");
    queue.update("a", item("missing", "ignored"));
    expect(queue.read("a")).toHaveLength(1);

    queue.requeueFront("a", item("2", "edited"));
    queue.requeueFront("a", item("4", "front"));
    expect(queue.read("a").map((entry) => entry.id)).toEqual(["4", "2"]);

    queue.remove("a", "4");
    expect(queue.read("a").map((entry) => entry.id)).toEqual(["2"]);
    expect(queue.read("b").map((entry) => entry.id)).toEqual(["3"]);
  });

  it("drops empty messages and notifies subscribers only on writes", () => {
    const queue = createMemoryQueue<Item>();
    let changes = 0;
    const unsubscribe = queue.subscribe(() => { changes += 1; });
    queue.enqueue("a", item("empty", "   "));
    expect(queue.read("a")).toHaveLength(0);
    expect(changes).toBe(1);
    queue.enqueue("a", item("kept"));
    expect(changes).toBe(2);
    unsubscribe();
    queue.enqueue("a", item("silent"));
    expect(changes).toBe(2);
  });

  it("replaces a key with the host's copy", () => {
    const queue = createMemoryQueue<Item>();
    queue.enqueue("a", item("old"));
    queue.hydrate("a", [item("host")]);
    expect(queue.read("a").map((entry) => entry.id)).toEqual(["host"]);
    queue.hydrate("a", []);
    expect(queue.read("a")).toEqual([]);
  });

  it("maps in place and moves one item to the front without dropping other items", () => {
    const queue = createMemoryQueue<Item>();
    queue.enqueue("a", item("1"));
    queue.enqueue("a", item("2"));
    queue.enqueue("a", item("3"));
    queue.map("a", (items) => items.map((entry) => ({ ...entry, text: `${entry.text}!` })));
    expect(queue.read("a").map((entry) => entry.text)).toEqual(["1!", "2!", "3!"]);
    queue.prioritize("a", "3");
    expect(queue.read("a").map((entry) => entry.id)).toEqual(["3", "1", "2"]);
    queue.prioritize("a", "missing");
    expect(queue.read("a").map((entry) => entry.id)).toEqual(["3", "1", "2"]);
  });
});
