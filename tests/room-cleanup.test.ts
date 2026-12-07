import { describe, expect, it } from "vitest";
import type { BotSettingsValues, GroupChat } from "../shared/bot";
import type { Proposal } from "../shared/proposals";
import { flushRoomCleanups, readRoomCleanupJobs, roomCleanupJobs, ROOM_CLEANUPS_KEY, runRoomCleanup, type RoomCleanupDeps, type RoomCleanupStorage } from "../shared/room-cleanup";
import { makeBot, NOW } from "./helpers";

const room = (patch: Partial<GroupChat> = {}): GroupChat => ({
  id: "r1",
  name: "Room",
  groupId: null,
  members: [{ botId: "chief" }, { botId: "scout" }],
  threads: [
    { id: "th1", title: "Main topic", members: [{ botId: "chief", agentId: "a1" }, { botId: "scout", agentId: "a2" }], createdAt: NOW, updatedAt: NOW },
    { id: "th2", title: "Second topic", members: [{ botId: "chief", agentId: "a1" }], createdAt: NOW, updatedAt: NOW },
  ],
  createdAt: NOW,
  updatedAt: NOW,
  ...patch,
});

function setup(): BotSettingsValues {
  return { bots: [makeBot({ id: "chief", name: "Chief" }), makeBot({ id: "scout", name: "Scout" })], history: [], groupChats: [room()] };
}

function changes(proposalChanges: Extract<Proposal, { kind: "changes" }>["data"]["changes"]): Proposal {
  return { id: "p-abc1234567", botId: "chief", agentId: "chat", kind: "changes", status: "pending", createdAt: NOW, resolvedAt: null, data: { summary: "Room change", changes: proposalChanges, provider: "claude" } };
}

function storage(initial: string | null = null): RoomCleanupStorage & { raw(): string | null } {
  let raw = initial;
  return {
    readItem: async (key) => key === ROOM_CLEANUPS_KEY ? raw : null,
    writeItem: async (key, value) => { if (key === ROOM_CLEANUPS_KEY) raw = value; },
    raw: () => raw,
  };
}

describe("room cleanup jobs", () => {
  it("turns accepted room changes into deduplicated cleanup work", () => {
    const deleteProposal = changes([{ type: "delete_room", room: "Room" }]);
    expect(roomCleanupJobs(deleteProposal, setup())).toEqual([
      { id: "p-abc1234567:r1:delete", kind: "delete_room", roomId: "r1", agentIds: ["a1", "a2"], tasks: true },
    ]);

    const updateProposal = changes([{ type: "update_room", room: "Room", remove_members: ["Scout", "scout"] }]);
    expect(roomCleanupJobs(updateProposal, setup())).toEqual([
      { id: "p-abc1234567:r1:update", kind: "update_room", roomId: "r1", removedBotIds: ["scout"] },
    ]);
  });

  it("retries only the delete steps that failed", async () => {
    let clearFails = true;
    let archiveFails = true;
    const deps: RoomCleanupDeps = {
      clearRoomTasks: async () => {
        if (clearFails) throw new Error("ledger busy");
      },
      listTasks: async () => ({ tasks: [] }),
      updateTask: async () => {},
      archiveAgent: async (agentId) => {
        if (agentId === "a2" && archiveFails) throw new Error("host busy");
      },
    };
    const job = roomCleanupJobs(changes([{ type: "delete_room", room: "Room" }]), setup())[0]!;
    expect(await runRoomCleanup(job, deps)).toEqual({ ...job, tasks: true, agentIds: ["a2"] });
    clearFails = false;
    archiveFails = false;
    expect(await runRoomCleanup(job, deps)).toBeNull();
  });

  it("unassigns only removed members' tasks and retries a partial failure", async () => {
    const tasks = [
      { id: "task-1", assigneeBotId: "scout" as string | null },
      { id: "task-2", assigneeBotId: "chief" as string | null },
      { id: "task-3", assigneeBotId: "scout" as string | null },
    ];
    const updated: string[] = [];
    let failOnce = true;
    const deps: RoomCleanupDeps = {
      clearRoomTasks: async () => {},
      listTasks: async () => ({ tasks }),
      updateTask: async ({ id }) => {
        if (id === "task-3" && failOnce) {
          failOnce = false;
          throw new Error("ledger busy");
        }
        updated.push(id);
        const task = tasks.find((entry) => entry.id === id);
        if (task) task.assigneeBotId = null;
      },
      archiveAgent: async () => {},
    };
    const job = roomCleanupJobs(changes([{ type: "update_room", room: "Room", remove_members: ["Scout"] }]), setup())[0]!;
    expect(await runRoomCleanup(job, deps)).toEqual(job);
    expect(updated).toEqual(["task-1"]);
    expect(await runRoomCleanup(job, deps)).toBeNull();
    expect(updated).toEqual(["task-1", "task-3"]);
  });

  it("persists a failed job and clears it after a later retry", async () => {
    const store = storage();
    let fail = true;
    const deps: RoomCleanupDeps = {
      clearRoomTasks: async () => { if (fail) throw new Error("ledger busy"); },
      listTasks: async () => ({ tasks: [] }),
      updateTask: async () => {},
      archiveAgent: async () => { if (fail) throw new Error("host busy"); },
    };
    const job = roomCleanupJobs(changes([{ type: "delete_room", room: "Room" }]), setup())[0]!;
    expect(await flushRoomCleanups(store, deps, [job])).toBe(1);
    expect(await readRoomCleanupJobs(store)).toEqual([{ ...job, tasks: true, agentIds: ["a1", "a2"] }]);
    fail = false;
    expect(await flushRoomCleanups(store, deps)).toBe(0);
    expect(await readRoomCleanupJobs(store)).toEqual([]);
  });
});
