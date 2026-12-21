import { NOW } from "./helpers";
import { expect, it } from "vitest";
import { readFullTimeline } from "../shared/timeline";
import { fullTimeline } from "../client/useChat";
import { fullAgentTimeline } from "../server/agent-timeline";

it.each(["export", "read"] as const)("long timeline should not be silently truncated on %s", async (mode) => {
  const total = 20201;
  let calls = 0;
  const api = {
    agents: {
      ref: () => ({
        timeline: {
          refetch: async (req: { cursor?: { seq: number }; limit: number }) => {
            calls++;
            const end = (req.cursor?.seq ?? total + 1) - 1;
            const first = Math.max(1, end - req.limit + 1);
            const entries = Array.from({ length: end - first + 1 }, (_, i) => ({
              seqStart: first + i,
              seqEnd: first + i,
              provider: "demo",
              timestamp: NOW,
              item: { type: "user_message", text: "hello" },
            }));
            return { entries, hasOlder: first > 1, startCursor: { epoch: "one", seq: first }, error: null };
          },
        },
      }),
    },
  };
  const load = mode === "export" ? fullTimeline : fullAgentTimeline;
  const entries = await load(api as never, "demo-agent");
  expect(calls).toBeGreaterThan(101);
  expect(entries.at(0)?.seqStart).toBe(1);
  expect(entries.length).toBe(total);
});

it.each(["reset", "gap", "staleCursor", "loop", "epoch"])(
  "reports %s during export instead of silently truncating it",
  async (reason) => {
    const first = { entries: [{ seqStart: 3 }], startCursor: { epoch: "a", seq: 3 }, hasOlder: true };
    const last =
      reason === "loop" ? first : { entries: [{ seqStart: 2 }], hasOlder: false, [reason]: reason === "epoch" ? "b" : true };
    await expect(readFullTimeline(async (req) => (req.direction === "tail" ? first : last))).rejects.toThrow();
  },
);
