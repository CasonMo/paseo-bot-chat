import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { toWire } from "../../shared/attachments";
import { GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, TEAM_CONTEXT_METADATA, type Bot, type GroupChat, type Library } from "../../shared/bot";
import { startBotChat } from "../../shared/chat";
import { addressedBotIds, groupPrompt, groupSystemPrompt, mentionedBotIds, type GroupHistoryMessage } from "../../shared/group-chat";
import type { GroupTask } from "../../shared/group-tasks";
import { queuedDelivery, steerDelivery } from "../../shared/message-delivery";
import { ensureBotHomeRpc, mountRpc, systemPromptRpc } from "../../shared/rpc";
import { newUuid } from "../../shared/uuid";
import { t } from "../i18n";
import { errorText } from "../native";
import type { PaseoApi } from "../paseo";
import { newMessageId, rememberSent } from "../sent-attachments";
import { readGroupQueuedMessages, type GroupQueuedMessage } from "./group-queue";
import type { MemberEntry } from "./group-timeline";
import { quotePrefix } from "./quote";

interface DeliveryContext {
  api: PaseoApi | null;
  groupChat: GroupChat;
  threadId: string;
  threadTitle: string;
  bots: readonly Bot[];
  entries: MemberEntry[];
  library: Library;
  roomLeadId: string | null;
  currentTask: GroupTask | null;
  history: GroupHistoryMessage[];
  threads: { current: Record<string, string> };
  onThreads(ids: Record<string, string>): Promise<boolean>;
  cannotSend(botId: string, retry: boolean): boolean;
}

export function useRoomDelivery({
  api, groupChat, threadId, threadTitle, bots, entries, library, roomLeadId, currentTask,
  history, threads, onThreads, cannotSend,
}: DeliveryContext) {
  const ensureHome = useRpc(ensureBotHomeRpc);
  const compose = useRpc(systemPromptRpc);
  const mountServers = useRpc(mountRpc);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const submittingTargetsRef = useRef(new Set<string>());
  const queueKey = groupChat.id + ":" + threadId;

  const startMember = async (entry: MemberEntry, prompt: string, text: string, messageId: string, wire: ReturnType<typeof toWire>) => {
    const home = await ensureHome({ botId: entry.bot.id });
    const placement = entry.bot.cwd ? { path: entry.bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root };
    const composed = await compose({ bot: entry.bot, local: true, message: text });
    const agentId = newUuid();
    const plugin = await mountServers({ botId: entry.bot.id, agentId, room: { roomId: groupChat.id, threadId } });
    return startBotChat(api!, {
      bot: entry.bot,
      library,
      agentId,
      plugin,
      placement,
      prompt,
      title: `${groupChat.name} · ${threadTitle}`.slice(0, 200),
      systemPrompt: `${composed.systemPrompt}\n\n${groupSystemPrompt(groupChat, entry.bot, bots)}`,
      ...(entry.bot.isAdmin && groupChat.groupId ? { metadata: { [TEAM_CONTEXT_METADATA]: groupChat.groupId } } : {}),
      clientMessageId: messageId,
      labels: { [GROUP_CHAT_LABEL]: groupChat.id, [GROUP_THREAD_LABEL]: threadId },
      ...(wire.images.length ? { images: wire.images } : {}),
      ...(wire.attachments.length ? { attachments: wire.attachments } : {}),
    });
  };

  const send = async (payload: Omit<GroupQueuedMessage, "id">, retry: boolean, behavior: "queue" | "steer" = "queue") => {
    const { attachments: files, quote } = payload;
    const text = payload.text.trim();
    const steering = behavior === "steer";
    const empty = {
      ok: false, failed: [], deferred: [], delivered: 0, deliveredIds: [],
      messageId: payload.messageId ?? "", prompts: payload.prompts ?? {}, targets: [],
    };
    if (!api || (!steering && busy) || (!text && files.length === 0)) return empty;
    const typed = text || t("See the attached files.");
    const outgoing = `${quote ? quotePrefix(quote) : ""}${typed}`;
    const members = entries.map((entry) => ({ botId: entry.bot.id, name: entry.bot.name }));
    const mentioned = mentionedBotIds(typed, members);
    const addressed = new Set(payload.targets ?? addressedBotIds(typed, members, roomLeadId ? [roomLeadId] : []));
    if (!addressed.size) return empty;
    const audience = entries.filter((entry) => addressed.has(entry.bot.id));
    const audienceIds = audience.map((entry) => entry.bot.id);
    const missingTargets = [...addressed].filter((id) => !audienceIds.includes(id));
    if (!retry && !steering) for (const botId of audienceIds) submittingTargetsRef.current.add(botId);
    if (!steering) setBusy(true);
    try {
      const messageId = payload.messageId ?? newMessageId();
      const wire = toWire(files);
      rememberSent(messageId, outgoing, files);
      const created: Record<string, string> = {};
      const failures: string[] = [];
      const failedIds: string[] = [];
      const deliveredIds: string[] = [];
      const prompts = { ...payload.prompts };
      // A new message joins the tail of each member's existing backlog instead of jumping ahead.
      const backlogTargets = retry || steering ? null : new Set(readGroupQueuedMessages(queueKey).flatMap((item) => item.targets ?? entries.map((entry) => entry.bot.id)));
      const deferred = steering
        ? missingTargets
        : [
            ...missingTargets,
            ...audience
              .filter((entry) => cannotSend(entry.bot.id, retry) || backlogTargets?.has(entry.bot.id))
              .map((entry) => entry.bot.id),
          ];
      const deferredSet = new Set(deferred);
      const sending = audience.filter((entry) => !deferredSet.has(entry.bot.id));
      const recipients = mentioned.length ? audience.map((entry) => entry.bot.name) : undefined;
      for (const entry of audience) {
        prompts[entry.bot.id] ??= groupPrompt({
          chat: groupChat, self: entry.bot, bots, history, text: outgoing, recipients,
          router: !mentioned.length && entry.bot.id === roomLeadId,
          task: currentTask && history.length === 0 ? { title: currentTask.title, brief: currentTask.brief } : null,
        });
      }
      await Promise.all(
        sending.map(async (entry) => {
          try {
            const prompt = prompts[entry.bot.id]!;
            const agentId = threads.current[entry.bot.id] ?? entry.member.agentId;
            if (agentId) {
              await api.agents.ref(agentId).send(prompt, steering ? steerDelivery(messageId, wire) : queuedDelivery(messageId, wire));
            } else created[entry.bot.id] = await startMember(entry, prompt, outgoing, messageId, wire);
            deliveredIds.push(entry.bot.id);
          } catch (error) {
            failures.push(`${entry.bot.name}: ${errorText(error)}`);
            failedIds.push(entry.bot.id);
          }
        }),
      );
      for (const [botId, agentId] of Object.entries(created)) threads.current[botId] = agentId;
      if (Object.keys(created).length) {
        try {
          if (!(await onThreads(created))) toast.error(t("Room chat was created, but saving members failed. Send another message to retry."));
        } catch (error) {
          toast.error(t("Room chat was created, but saving members failed: {{error}}", { error: errorText(error) }));
        }
      }
      if (failures.length) toast.error(t("Failed to send — {{failures}}", { failures: failures.join(t("list separator semicolon")) }));
      return {
        ok: deliveredIds.length > 0 || deferred.length > 0,
        failed: failedIds, deferred, delivered: deliveredIds.length, deliveredIds, messageId, prompts, targets: audienceIds,
      };
    } finally {
      if (!retry && !steering) for (const botId of audienceIds) submittingTargetsRef.current.delete(botId);
      if (!steering) setBusy(false);
    }
  };
  return { send, busy, submittingTargetsRef };
}
