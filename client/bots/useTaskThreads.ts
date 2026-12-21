import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { BotSettingsValues, GroupChatThread } from "../../shared/bot";
import { latestThread, threadOf } from "../../shared/group-chat";
import { withTaskThreads, type GroupTask } from "../../shared/group-tasks";
import { groupTaskUpdateRpc } from "../../shared/rpc";
import { newUuid } from "../../shared/uuid";
import { t } from "../i18n";
import type { useBotSettings } from "../useBotSettings";
import { taskQueryKey, useAllTasks, useGroupTasks } from "../task-queries";

type Selection = Pick<ReturnType<typeof useBotSettings>, "latest" | "commit"> & {
  settingsValues: BotSettingsValues | null | undefined;
  openGroupChatId: string | null;
  openThreadId: string | null;
};

export function useTaskThreads({ settingsValues, latest, commit, openGroupChatId, openThreadId }: Selection) {
  const allTasks = useAllTasks(!!settingsValues?.groupChats?.length);
  const queryClient = useQueryClient();
  const toast = useToast();
  const updateTask = useRpc(groupTaskUpdateRpc);
  const taskThreadsInFlight = useRef(new Map<string, Promise<string | null>>());
  // The open room's own task query can land before the all-rooms list; prefer
  // whichever snapshot is fresher so projections never use stale task data.
  const openRoomTasks = useGroupTasks(openGroupChatId);
  const projectedTasks = useMemo(() => {
    const all = allTasks.data?.tasks ?? [];
    const roomTasks = openRoomTasks.data && Array.isArray(openRoomTasks.data.tasks) ? openRoomTasks.data.tasks : null;
    if (!openGroupChatId || !roomTasks) return all;
    if (openRoomTasks.dataUpdatedAt < allTasks.dataUpdatedAt) return all;
    return [...all.filter((task) => task.roomId !== openGroupChatId), ...roomTasks];
  }, [allTasks.data, allTasks.dataUpdatedAt, openRoomTasks.data, openRoomTasks.dataUpdatedAt, openGroupChatId]);
  const groupChats = useMemo(() => withTaskThreads(settingsValues?.groupChats ?? [], projectedTasks), [settingsValues?.groupChats, projectedTasks]);
  const openGroupChat = openGroupChatId ? groupChats.find((chat) => chat.id === openGroupChatId) ?? null : null;
  // An explicitly requested topic must never silently fall back to another one.
  const openThread = openGroupChat ? (openThreadId ? threadOf(openGroupChat, openThreadId) : latestThread(openGroupChat)) : null;
  // A task topic can be projected from the ledger after its room query lands;
  // wait for that query before declaring an explicitly opened topic missing.
  const missingTopicKey = openGroupChat && openThreadId && !openThread ? `${openGroupChat.id}:${openThreadId}` : null;
  const [, setTopicSettleRevision] = useState(0);
  useEffect(() => {
    if (!missingTopicKey) return;
    let cancelled = false;
    const keys = [
      taskQueryKey("all"),
      ...(openGroupChatId ? [taskQueryKey(openGroupChatId)] : []),
    ];
    const pending = keys
      .map((queryKey) => queryClient.getQueryCache().find({ queryKey })?.promise)
      .filter((promise): promise is Promise<unknown> => promise !== undefined);
    if (pending.length === 0) return;
    void Promise.allSettled(pending).then(() => {
      if (!cancelled) setTopicSettleRevision((value) => value + 1);
    });
    return () => { cancelled = true; };
  }, [missingTopicKey, openGroupChatId, queryClient]);
  const missingTopicLoading = missingTopicKey !== null
    && (allTasks.isLoading || allTasks.isFetching || openRoomTasks.isLoading || openRoomTasks.isFetching);
  const missingTopicError = missingTopicKey !== null && !missingTopicLoading && (allTasks.isError || openRoomTasks.isError);
  const retryMissingTopic = () => {
    void allTasks.refetch();
    void openRoomTasks.refetch();
  };

  const ensureTaskThread = (task: GroupTask): Promise<string | null> => {
    // The ledger's threadId is authoritative: never create a second topic for it.
    if (task.threadId) return Promise.resolve(task.threadId);
    const running = taskThreadsInFlight.current.get(task.id);
    if (running) return running;
    const work = (async (): Promise<string | null> => {
      const state = latest.current;
      const values = state.status === "ready" ? state.values : null;
      const room = values?.groupChats?.find((entry) => entry.id === task.roomId) ?? null;
      const assigneeId = task.assigneeBotId;
      const assignee = assigneeId ? values?.bots.find((bot) => bot.id === assigneeId && !bot.archived) : null;
      if (!values || !room || !assignee || !room.members.some((member) => member.botId === assignee.id)) {
        toast.error(t("Assign the task to an active member of this room first."));
        return null;
      }
      const owned = room.threads.find((thread) => thread.taskId === task.id && thread.members.length === 1 && thread.members[0]?.botId === assignee.id);
      if (owned) {
        const linked = await updateTask({ id: task.id, threadId: owned.id }).catch(() => null);
        // The ledger is authoritative: if another writer already linked this
        // task to a different topic, open that one instead of the stale topic.
        return linked?.task?.threadId ?? owned.id;
      }
      // Let the ledger arbitrate the single authoritative topic before writing
      // it to settings; a failed or losing update therefore never leaves an
      // orphan topic behind.
      const proposed = newUuid();
      const linked = await updateTask({ id: task.id, threadId: proposed }).catch(() => null);
      if (!linked) return null;
      const resolved = linked.task?.threadId ?? proposed;
      const effective: GroupTask = linked.task && linked.task.threadId === resolved ? linked.task : { ...task, threadId: resolved };
      const now = new Date().toISOString();
      const projected = withTaskThreads([room], [effective])[0]?.threads.find((thread) => thread.id === resolved);
      const thread: GroupChatThread = projected ?? {
        id: resolved, taskId: task.id, title: t("Task · {{title}}", { title: task.title }).slice(0, 200),
        members: [{ botId: assignee.id, agentId: null }], createdAt: now, updatedAt: now,
      };
      await commit((current) => {
        const target = current.groupChats?.find((entry) => entry.id === task.roomId);
        if (!target || target.threads.some((entry) => entry.id === thread.id)) return current;
        return {
          ...current,
          groupChats: (current.groupChats ?? []).map((chat) => (chat.id === task.roomId ? { ...chat, threads: [...chat.threads, thread], updatedAt: now } : chat)),
        };
      });
      return resolved;
    })();
    taskThreadsInFlight.current.set(task.id, work);
    const done = () => {
      if (taskThreadsInFlight.current.get(task.id) === work) taskThreadsInFlight.current.delete(task.id);
    };
    void work.then(done, done);
    return work;
  };

  const preserveTaskThreads = async (task: GroupTask) => {
    const room = groupChats.find((entry) => entry.id === task.roomId);
    if (!room) return false;
    const topics = withTaskThreads([room], [task])[0]!.threads.filter((thread) => thread.taskId === task.id);
    return commit((values) => ({
      ...values,
      groupChats: (values.groupChats ?? []).map((entry) => entry.id === room.id ? { ...entry, threads: [...entry.threads, ...topics.filter((topic) => !entry.threads.some((thread) => thread.id === topic.id))] } : entry),
    }));
  };
  return {
    groupChats, openGroupChat, openThread, missingTopicLoading, missingTopicError,
    retryMissingTopic, ensureTaskThread, preserveTaskThreads,
  };
}
