import { usePaseo, useRpc, useSettings } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { botSettings } from "../shared/bot";
import { countUnread, EMPTY_UNREAD, type UnreadCounts } from "../shared/unread";
import { listBotChats, listRoomAgents } from "./chat-directory";
import { useChatActivity, type LocalHost } from "./data";
import { groupTasksRpc } from "../shared/rpc";
import { withTaskThreads } from "../shared/group-tasks";

/** Unread conversations for the bots and group topics on this host. */
export function useUnreadCounts(host: LocalHost): UnreadCounts {
  const api = usePaseo();
  const settings = useSettings(botSettings);
  useChatActivity();
  const values = settings.status === "ready" ? settings.values : null;
  const listTasks = useRpc(groupTasksRpc);
  const tasks = useQuery({ queryKey: ["paseo-bot-chat", "group-tasks", "all"], queryFn: () => listTasks({}), enabled: !!values?.groupChats?.length, refetchInterval: 4000 });
  const bots = values?.bots.filter((bot) => !bot.archived && (!bot.hostId || bot.hostId === host.id)) ?? [];
  const botKey = bots.map((bot) => bot.id).sort().join(",");
  const roomKey = (values?.groupChats ?? []).map((room) => room.id).sort().join(",");
  const unread = useQuery({
    queryKey: ["paseo-bot-chat", "chats", host.id, "__unread__", botKey, roomKey],
    enabled: !!api && !!values,
    refetchInterval: 30_000,
    queryFn: async () => {
      const chats = await Promise.all(bots.map(async (bot) => ({ botId: bot.id, chats: await listBotChats(api!, bot.id, undefined, host.id) })));
      const agents = await listRoomAgents(api!, (values?.groupChats ?? []).map((room) => room.id), undefined, host.id);
      return { chats, agents };
    },
  });
  return useMemo(() => {
    if (!values || !unread.data) return EMPTY_UNREAD;
    const rooms = withTaskThreads(values.groupChats ?? [], tasks.data?.tasks ?? []);
    return countUnread({
      hostId: host.id,
      reads: values.reads,
      chats: unread.data.chats.flatMap((group) => group.chats.map((chat) => ({ ...chat, botId: group.botId }))),
      threads: rooms.flatMap((room) => room.threads.map((thread) => ({
        id: thread.id,
        roomId: room.id,
        agents: thread.members.flatMap((member) => (member.agentId ? [unread.data!.agents[member.agentId]].filter((agent) => !!agent) : [])),
      }))),
    });
  }, [values, unread.data, host.id, tasks.data?.tasks]);
}
