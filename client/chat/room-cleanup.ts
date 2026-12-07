import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useEffect, useRef } from "react";
import { groupTaskClearRoomRpc, groupTaskUpdateRpc, groupTasksRpc } from "../../shared/rpc";
import { flushRoomCleanups, type RoomCleanupDeps } from "../../shared/room-cleanup";
import { useDeviceStorage } from "./composer/storage";

interface RoomCleanupRpc {
  clearRoomTasks(input: { roomId: string }): Promise<unknown>;
  listTasks(input: { roomId: string }): Promise<{ tasks: readonly { id: string; assigneeBotId: string | null }[] }>;
  updateTask(input: { id: string; assigneeBotId: null; threadId: null }): Promise<unknown>;
}

export function roomCleanupDeps(input: RoomCleanupRpc & { archiveAgent(agentId: string): Promise<unknown> }): RoomCleanupDeps {
  return input;
}

/** Retries room task/agent cleanup left behind by an accepted proposal. */
export function useRoomCleanupRetry(visible: boolean): void {
  const storage = useDeviceStorage();
  const api = usePaseo();
  const clearRoomTasks = useRpc(groupTaskClearRoomRpc);
  const listTasks = useRpc(groupTasksRpc);
  const updateTask = useRpc(groupTaskUpdateRpc);
  const ranWhileVisible = useRef(false);

  useEffect(() => {
    if (!api || !visible || ranWhileVisible.current) return;
    ranWhileVisible.current = true;
    const deps = roomCleanupDeps({
      clearRoomTasks,
      listTasks,
      updateTask,
      archiveAgent: (agentId) => api.agents.ref(agentId).archive(),
    });
    void flushRoomCleanups(storage, deps).then((failed) => {
      if (failed) console.warn("paseo-bot-chat: room cleanup still pending", failed);
    }).catch((error: unknown) => {
      console.warn("paseo-bot-chat: couldn't retry room cleanup", error);
    });
  }, [api, clearRoomTasks, listTasks, storage, updateTask, visible]);
  useEffect(() => {
    if (!visible) ranWhileVisible.current = false;
  }, [visible]);
}
