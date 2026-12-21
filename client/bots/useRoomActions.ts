import type { LayoutRectangle } from "react-native";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import type { useToast } from "@getpaseo/plugin/client/ui";
import { newGroupThread } from "../../shared/group-chat";
import type { BotSettingsValues, GroupChat, GroupChatThread } from "../../shared/bot";
import type { RoomCleanupJob } from "../../shared/room-cleanup";
import { groupTaskUpdateRpc } from "../../shared/rpc";
import { newUuid } from "../../shared/uuid";
import { confirmDialog, errorText } from "../native";
import { t } from "../i18n";
import type { useMenu } from "../ui/Menu";
import type { MenuSource } from "../sidebar/types";

type Commit = (mutate: (values: BotSettingsValues) => BotSettingsValues) => Promise<boolean>;

interface RoomActionsInput {
  groupChats: readonly GroupChat[];
  commit: Commit;
  cleanup(jobs: RoomCleanupJob[]): Promise<void>;
  toast: ReturnType<typeof useToast>;
  menu: ReturnType<typeof useMenu>;
  openGroupChatId: string | null;
  openThreadId: string | null;
  setSelection(selection: null): void;
  setTeamMap(open: boolean): void;
  setOpenGroupChatId(id: string | null): void;
  setOpenThreadId(id: string | null): void;
  openRoom(id: string, threadId: string | null, title: string): void;
  setRenamingRoom(room: GroupChat | null): void;
  setEditingRoom(room: GroupChat | null): void;
  setRenamingTopic(value: { chat: GroupChat; thread: GroupChatThread } | null): void;
}

/** Create, rename and delete rooms and their topics. */
export function useRoomActions({ groupChats, commit, cleanup, toast, menu, openGroupChatId, openThreadId, setOpenGroupChatId, setOpenThreadId, openRoom, setRenamingRoom, setEditingRoom, setRenamingTopic }: RoomActionsInput) {
  const api = usePaseo();
  const updateTask = useRpc(groupTaskUpdateRpc);
  const archiveAgents = async (members: readonly { agentId: string | null }[]) => {
    if (!api) return;
    const results = await Promise.allSettled(members.flatMap((member) => (member.agentId ? [api.agents.ref(member.agentId).archive()] : [])));
    const failed = results.filter((result) => result.status === "rejected").length;
    if (failed) toast.error(t("{{count}} chats couldn't be archived.", { count: failed }));
  };
  const addGroupThread = (chatId: string) => {
    const chat = groupChats.find((entry) => entry.id === chatId);
    if (!chat) return;
    const now = new Date().toISOString();
    const thread = newGroupThread(chat, newUuid(), t("Topic {{number}}", { number: chat.threads.length + 1 }), now);
    void commit((values) => ({
      ...values,
      groupChats: (values.groupChats ?? []).map((entry) => (entry.id === chat.id ? { ...entry, threads: [...entry.threads, thread], updatedAt: now } : entry)),
    })).then((saved) => {
      if (!saved) return;
      openRoom(chat.id, thread.id, chat.name);
    });
  };

  const deleteRoom = async (chat: GroupChat) => {
    const confirmed = await confirmDialog({ title: t("Delete room?"), message: t("Delete \"{{name}}\" and its {{count}} topics? Member chats are archived.", { name: chat.name, count: chat.threads.length }), confirmLabel: t("Delete"), cancelLabel: t("Cancel"), destructive: true });
    if (!confirmed) return;
    const saved = await commit((values) => ({ ...values, groupChats: (values.groupChats ?? []).filter((entry) => entry.id !== chat.id) }));
    if (!saved) return;
    const agentIds = new Set(chat.threads.flatMap((thread) =>
      thread.members.flatMap((member) => member.agentId ? [member.agentId] : []),
    ));
    await cleanup([{ id: newUuid(), kind: "delete_room", roomId: chat.id, tasks: true, agentIds: [...agentIds] }]);
    if (openGroupChatId === chat.id) {
      setOpenGroupChatId(null);
      setOpenThreadId(null);
    }
  };

  const deleteTopic = async (chat: GroupChat, thread: GroupChatThread) => {
    const remaining = chat.threads.filter((entry) => entry.id !== thread.id);
    if (remaining.length === 0) {
      toast.error(t("Keep at least one topic in a room."));
      return;
    }
    const confirmed = await confirmDialog({ title: t("Delete topic?"), message: t("Delete \"{{name}}\"? Member chats are archived.", { name: thread.title || t("Untitled topic") }), confirmLabel: t("Delete"), cancelLabel: t("Cancel"), destructive: true });
    if (!confirmed) return;
    const saved = await commit((values) => ({
      ...values,
      groupChats: (values.groupChats ?? []).map((entry) => (entry.id === chat.id ? { ...entry, threads: entry.threads.filter((item) => item.id !== thread.id), updatedAt: new Date().toISOString() } : entry)),
    }));
    if (saved && thread.taskId) {
      try {
        await updateTask({ id: thread.taskId, hideThreadId: thread.id });
      } catch (error) {
        // A topic preserved after its task was deleted, or already saved with a
        // dangling taskId, is a normal topic now: still archive and switch.
        if (!/no longer exists/i.test(errorText(error))) {
          // Restore the exact topic (title, members, timestamps) so a failed
          // ledger write leaves neither a half-deleted room nor a projection
          // rebuilt with default attributes.
          const position = chat.threads.findIndex((item) => item.id === thread.id);
          await commit((values) => ({
            ...values,
            groupChats: (values.groupChats ?? []).map((entry) => {
              if (entry.id !== chat.id || entry.threads.some((item) => item.id === thread.id)) return entry;
              const threads = [...entry.threads];
              threads.splice(Math.min(Math.max(position, 0), threads.length), 0, thread);
              return { ...entry, threads, updatedAt: new Date().toISOString() };
            }),
          }));
          toast.error(t("Couldn't delete: {{error}}", { error: errorText(error) }));
          return;
        }
      }
    }
    if (saved) await archiveAgents(thread.members);
    if (saved && openGroupChatId === chat.id && openThreadId === thread.id) {
      setOpenThreadId(remaining[remaining.length - 1]!.id);
    }
  };

  const openRoomMenu = (chat: GroupChat, anchor: LayoutRectangle, source: MenuSource) =>
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 210,
      title: t("Room actions"),
      entries: [
        { label: t("New topic"), icon: "Plus", onSelect: () => addGroupThread(chat.id) },
        { label: t("Rename room"), icon: "PencilLine", onSelect: () => setRenamingRoom(chat) },
        { label: t("Edit members"), icon: "Users", onSelect: () => setEditingRoom(chat) },
        { kind: "separator" },
        { label: t("Delete room"), icon: "Trash2", destructive: true, onSelect: () => void deleteRoom(chat) },
      ],
    });

  const openTopicMenu = (chat: GroupChat, thread: GroupChatThread, anchor: LayoutRectangle, source: MenuSource) =>
    menu.open({
      anchor,
      align: source === "kebab" ? "end" : "start",
      width: 210,
      title: t("Topic actions"),
      entries: [
        { label: t("New topic"), icon: "Plus", onSelect: () => addGroupThread(chat.id) },
        { label: t("Rename topic"), icon: "PencilLine", onSelect: () => setRenamingTopic({ chat, thread }) },
        { kind: "separator" },
        { label: t("Delete topic"), icon: "Trash2", destructive: true, onSelect: () => void deleteTopic(chat, thread) },
      ],
    });

  return { addGroupThread, deleteRoom, deleteTopic, openRoomMenu, openTopicMenu };
}
