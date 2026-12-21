import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { groupTasksRpc } from "../shared/rpc";

export const taskQueryRoot = ["paseo-bot-chat", "group-tasks"] as const;
export const taskQueryKey = (roomId: string | null) => [...taskQueryRoot, roomId] as const;

export function useAllTasks(enabled: boolean) {
  const list = useRpc(groupTasksRpc);
  return useQuery({ queryKey: taskQueryKey("all"), queryFn: () => list({}), enabled, refetchInterval: 4000 });
}

/** The room's task ledger, polled while the room is open so bot updates appear. */
export function useGroupTasks(roomId: string | null) {
  const list = useRpc(groupTasksRpc);
  return useQuery({
    queryKey: taskQueryKey(roomId),
    queryFn: () => list(roomId ? { roomId } : {}),
    enabled: roomId !== null,
    refetchInterval: roomId ? 4000 : false,
  });
}
