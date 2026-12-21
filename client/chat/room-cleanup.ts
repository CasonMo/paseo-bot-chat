import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef } from "react";
import { groupTaskClearRoomRpc, groupTaskUpdateRpc, groupTasksRpc } from "../../shared/rpc";
import { flushRoomCleanups, type RoomCleanupJob } from "../../shared/room-cleanup";
import { t } from "../i18n";
import { errorText } from "../native";
import { useDeviceStorage } from "./composer/storage";

/** Room settings are committed first. Keep the remaining cleanup on the
 * device, whether the change came from the editor, menu or a proposal. */
export function useRoomCleanup(visible = false) {
  const storage = useDeviceStorage();
  const api = usePaseo();
  const toast = useToast();
  const clearRoomTasks = useRpc(groupTaskClearRoomRpc);
  const listTasks = useRpc(groupTasksRpc);
  const updateTask = useRpc(groupTaskUpdateRpc);
  const ranWhileVisible = useRef(false);

  const cleanup = async (jobs: RoomCleanupJob[]) => {
    try {
      const failed = await flushRoomCleanups(storage, {
        clearRoomTasks, listTasks, updateTask,
        archiveAgent: async (id) => {
          if (!api) throw new Error("Host offline");
          await api.agents.ref(id).archive();
        },
      }, jobs);
      if (failed) toast.error(t("Room cleanup didn't finish. Bot Chat will retry it next time it opens."));
    } catch (error) {
      toast.error(t("Couldn't save room cleanup: {{error}}", { error: errorText(error) }));
    }
  };

  useEffect(() => {
    if (!visible) ranWhileVisible.current = false;
    if (!api || !visible || ranWhileVisible.current) return;
    ranWhileVisible.current = true;
    void cleanup([]);
  }, [api, visible]);
  return cleanup;
}
