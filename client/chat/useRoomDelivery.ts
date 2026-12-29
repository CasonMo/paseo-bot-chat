import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { toWire } from "../../shared/attachments";
import { GROUP_CHAT_LABEL, GROUP_THREAD_LABEL, TEAM_CONTEXT_METADATA, type Bot, type GroupChat, type Library } from "../../shared/bot";
import { startBotChat } from "../../shared/chat";
import { addressedBotIds, groupPrompt, groupSystemPrompt, mentionedBotIds, mentionsEveryone, type GroupHistoryMessage } from "../../shared/group-chat";
import type { GroupTask } from "../../shared/group-tasks";
import { queuedDelivery, steerDelivery } from "../../shared/message-delivery";
import { ensureBotHomeRpc, mountRpc, systemPromptRpc } from "../../shared/rpc";
import { isRoomRouteEligible, jevDebugConfirmRpc, jevRouteRpc, jevStatusRpc, planRoomRoute, type RoomRoutingMode } from "../../shared/room-routing";
import { selectJevRouteHistory, type JevRouteHistoryCandidate } from "../../shared/route-history";
import { newUuid } from "../../shared/uuid";
import { t } from "../i18n";
import { errorText } from "../native";
import type { PaseoApi } from "../paseo";
import { newMessageId, rememberSent } from "../sent-attachments";
import { readGroupQueuedMessages, type GroupQueuedMessage } from "./group-queue";
import type { MemberEntry } from "./group-timeline";
import type { PendingJevDecision } from "./pending-dispatch";
import { quotePrefix } from "./quote";

interface DeliveryContext {
  api: PaseoApi | null;
  groupChat: GroupChat;
  threadId: string;
  threadTitle: string;
  localHostId?: string;
  bots: readonly Bot[];
  entries: MemberEntry[];
  library: Library;
  roomLeadId: string | null;
  /** The member the latest user message in this topic was delivered to. */
  lastDeliveryBotId: string | null;
  /** The valid member who most recently replied in this topic. */
  lastReplyBotId?: string | null;
  /** A single member the latest user message was delivered to without a reply yet. */
  pendingDeliveryBotId?: string | null;
  /** Known state of each member's existing topic agent for invalid-target fallback. */
  agentStates?: ReadonlyMap<string, RoomAgentAvailability>;
  currentTask: GroupTask | null;
  history: GroupHistoryMessage[];
  /** Raw validated same-topic messages; sanitized and capped only when Jev actually routes. */
  routeCandidates?: readonly JevRouteHistoryCandidate[];
  threads: { current: Record<string, string> };
  onThreads(ids: Record<string, string>): Promise<boolean>;
  cannotSend(botId: string, retry: boolean): boolean;
  /** False once the owning pane unmounted, so a stale mount never sends or confirms with old state. */
  stillActive?(): boolean;
}

export interface RoomDeliveryPayload extends Omit<GroupQueuedMessage, "id"> {
  presetJev?: PendingJevDecision;
}

export interface RoomDeliveryResult {
  ok: boolean;
  failed: string[];
  deferred: string[];
  delivered: number;
  deliveredIds: string[];
  messageId: string;
  prompts: Record<string, string>;
  targets: string[];
  routingCandidates: string[];
  aborted?: boolean;
  jevDecision?: PendingJevDecision;
}

export type RoomAgentAvailability = "available" | "invalid" | "unknown";

function resolveAfterJev(
  chosenId: string | null,
  context: { entries: readonly MemberEntry[]; ownerId: string | null; agentStates?: ReadonlyMap<string, RoomAgentAvailability> },
): { botId: string; fallback: boolean } | null {
  const hasMember = (botId: string) => context.entries.some((entry) => entry.bot.id === botId);
  const stateOf = (botId: string) => context.agentStates?.get(botId);
  if (chosenId && hasMember(chosenId) && stateOf(chosenId) !== "invalid") {
    return { botId: chosenId, fallback: false };
  }
  if (!context.ownerId || !hasMember(context.ownerId) || chosenId === context.ownerId) return null;
  const ownerState = stateOf(context.ownerId);
  if (!chosenId) return ownerState === "invalid" ? null : { botId: context.ownerId, fallback: true };
  return ownerState === "invalid" || ownerState === "unknown" ? null : { botId: context.ownerId, fallback: true };
}

/** Mirrors the server's active room/thread member order for anonymous option_N history labels. */
function routeHistoryCandidates(
  groupChat: GroupChat,
  threadId: string,
  entries: readonly MemberEntry[],
  localHostId?: string,
): { botId: string }[] {
  const thread = groupChat.threads.find((entry) => entry.id === threadId);
  const roomMemberIds = new Set(groupChat.members.map((member) => member.botId));
  const memberIds = thread && thread.members.length > 0
    ? thread.members.flatMap((member) => roomMemberIds.has(member.botId) ? [member.botId] : [])
    : groupChat.members.map((member) => member.botId);
  return memberIds.flatMap((botId) => {
    const entry = entries.find((candidate) => candidate.bot.id === botId);
    if (!entry || entry.bot.archived || (entry.bot.hostId && localHostId && entry.bot.hostId !== localHostId)) return [];
    return [{ botId }];
  });
}

export function useRoomDelivery({
  api, groupChat, threadId, threadTitle, localHostId, bots, entries, library, roomLeadId, lastDeliveryBotId, lastReplyBotId, pendingDeliveryBotId, agentStates, currentTask,
  history, routeCandidates, threads, onThreads, cannotSend, stillActive,
}: DeliveryContext) {
  const ensureHome = useRpc(ensureBotHomeRpc);
  const compose = useRpc(systemPromptRpc);
  const mountServers = useRpc(mountRpc);
  const routeJev = useRpc(jevRouteRpc);
  const readRouting = useRpc(jevStatusRpc);
  const confirmDebug = useRpc(jevDebugConfirmRpc);
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const submittingTargetsRef = useRef(new Set<string>());
  const deliveringRef = useRef(false);
  const queueKey = groupChat.id + ":" + threadId;
  const latest = useRef({ groupChat, threadId, threadTitle, localHostId, bots, entries, library, roomLeadId, lastDeliveryBotId, lastReplyBotId: lastReplyBotId ?? null, pendingDeliveryBotId: pendingDeliveryBotId ?? null, agentStates, currentTask, history, routeCandidates: routeCandidates ?? [], cannotSend });
  latest.current = { groupChat, threadId, threadTitle, localHostId, bots, entries, library, roomLeadId, lastDeliveryBotId, lastReplyBotId: lastReplyBotId ?? null, pendingDeliveryBotId: pendingDeliveryBotId ?? null, agentStates, currentTask, history, routeCandidates: routeCandidates ?? [], cannotSend };

  const startMember = async (entry: MemberEntry, prompt: string, text: string, messageId: string, wire: ReturnType<typeof toWire>) => {
    const current = latest.current;
    const home = await ensureHome({ botId: entry.bot.id });
    const placement = entry.bot.cwd ? { path: entry.bot.cwd, projectRoot: null } : { path: home.path, projectRoot: home.root };
    const composed = await compose({ bot: entry.bot, local: true, message: text });
    const agentId = newUuid();
    const plugin = await mountServers({ botId: entry.bot.id, agentId, room: { roomId: current.groupChat.id, threadId: current.threadId } });
    return startBotChat(api!, {
      bot: entry.bot,
      library: current.library,
      agentId,
      plugin,
      placement,
      prompt,
      title: `${current.groupChat.name} · ${current.threadTitle}`.slice(0, 200),
      systemPrompt: `${composed.systemPrompt}\n\n${groupSystemPrompt(current.groupChat, entry.bot, current.bots)}`,
      ...(entry.bot.isAdmin && current.groupChat.groupId ? { metadata: { [TEAM_CONTEXT_METADATA]: current.groupChat.groupId } } : {}),
      clientMessageId: messageId,
      labels: { [GROUP_CHAT_LABEL]: current.groupChat.id, [GROUP_THREAD_LABEL]: current.threadId },
      ...(wire.images.length ? { images: wire.images } : {}),
      ...(wire.attachments.length ? { attachments: wire.attachments } : {}),
    });
  };

  const send = async (payload: RoomDeliveryPayload, retry: boolean, behavior: "queue" | "steer" = "queue"): Promise<RoomDeliveryResult> => {
    const { attachments: files, quote } = payload;
    const text = payload.text.trim();
    const steering = behavior === "steer";
    const empty: RoomDeliveryResult = {
      ok: false, failed: [], deferred: [], delivered: 0, deliveredIds: [],
      messageId: payload.messageId ?? "", prompts: payload.prompts ?? {}, targets: [], routingCandidates: [] as string[],
    };
    if (!api || (!steering && (busy || deliveringRef.current)) || (!text && files.length === 0)) return empty;
    const active = () => (stillActive ? stillActive() : true);
    if (!active()) return { ...empty, aborted: true };
    const typed = text || t("See the attached files.");
    const outgoing = `${quote ? quotePrefix(quote) : ""}${typed}`;
    const members = entries.map((entry) => ({ botId: entry.bot.id, name: entry.bot.name }));
    const mentioned = mentionedBotIds(typed, members);
    const everyone = mentionsEveryone(typed);
    const thread = groupChat.threads.find((entry) => entry.id === threadId);
    const eligible = isRoomRouteEligible({
      hasContent: text.length > 0 || files.length > 0,
      mentioned: mentioned.length > 0,
      everyone,
      taskTopic: !!thread?.taskId || !!currentTask,
      retry,
      fixedTargets: !!payload.targets || !!payload.prompts || steering,
      peerOrInternal: false,
    });
    const defaultAddressed = new Set(payload.targets ?? addressedBotIds(typed, members, roomLeadId ? [roomLeadId] : []));
    if (!eligible && !defaultAddressed.size) return empty;
    if (!steering) {
      deliveringRef.current = true;
      setBusy(true);
    }
    let audienceIds: string[] = [];
    let routingCandidates: string[] = [];
    let jevDebug: { traceId: string; clientMessageId: string } | null = null;
    let jevClientMessageId: string | null = null;
    let jevDecision: PendingJevDecision | null = null;
    const presetTraceId = payload.presetJev?.traceId;
    try {
      let addressed = defaultAddressed;
      let routedName: string | null = null;
      if (eligible) {
        routingCandidates = entries.map((entry) => entry.bot.id);
        for (const botId of routingCandidates) submittingTargetsRef.current.add(botId);
        let mode: RoomRoutingMode = "admin";
        try {
          const routing = await readRouting({});
          mode = routing.mode === "jev" && routing.configured ? "jev" : "admin";
        } catch {
          mode = "admin";
        }
        const afterRead = latest.current;
        if (afterRead.groupChat.id !== groupChat.id || afterRead.threadId !== threadId) return { ...empty, routingCandidates };
        if (!active()) return { ...empty, routingCandidates, aborted: true };
        for (const entry of afterRead.entries) {
          if (!routingCandidates.includes(entry.bot.id)) routingCandidates.push(entry.bot.id);
          submittingTargetsRef.current.add(entry.bot.id);
        }
        const hasQuote = !!quote;
        const quotedBotId = quote?.botId && afterRead.entries.some((entry) => entry.bot.id === quote.botId) ? quote.botId : null;
        const plan = planRoomRoute({
          mode,
          candidates: afterRead.entries.map((entry) => ({ botId: entry.bot.id, role: entry.bot.title, duty: entry.bot.description })),
          ownerId: afterRead.roomLeadId,
          eligible,
          text,
          hasQuote,
          lastHandlerId: hasQuote ? quotedBotId : afterRead.lastDeliveryBotId,
          quotedBotId: hasQuote ? quotedBotId : undefined,
          pendingDeliveryBotId: afterRead.pendingDeliveryBotId,
          lastReplyBotId: afterRead.lastReplyBotId,
        });
        const usableTarget = (botId: string | null): string | null => {
          if (!botId) return null;
          if (botId === afterRead.roomLeadId) return afterRead.entries.some((entry) => entry.bot.id === botId) ? botId : null;
          if (afterRead.agentStates?.get(botId) !== "invalid") return botId;
          if (!afterRead.roomLeadId || !afterRead.entries.some((entry) => entry.bot.id === afterRead.roomLeadId)) return null;
          return afterRead.agentStates?.get(afterRead.roomLeadId) === "available" ? afterRead.roomLeadId : null;
        };
        if (plan?.kind === "direct") {
          const target = usableTarget(plan.botId);
          if (!target) return { ...empty, routingCandidates };
          addressed = new Set([target]);
          if (plan.source === "follow-up" && target === plan.botId) routedName = afterRead.entries.find((entry) => entry.bot.id === target)?.bot.name ?? null;
        } else if (plan?.kind === "jev") {
          let chosenId: string | null = null;
          jevClientMessageId = payload.messageId ?? newMessageId();
          const context = latest.current;
          if (context.groupChat.id !== groupChat.id || context.threadId !== threadId) return { ...empty, routingCandidates };
          const history = selectJevRouteHistory(
            context.routeCandidates,
            routeHistoryCandidates(context.groupChat, context.threadId, context.entries, context.localHostId),
          );
          if (payload.presetJev) {
            jevDecision = payload.presetJev;
            chosenId = payload.presetJev.chosenId;
            if (payload.presetJev.traceId) jevDebug = { traceId: payload.presetJev.traceId, clientMessageId: jevClientMessageId };
          } else {
            try {
              const result = await routeJev({
                roomId: groupChat.id,
                threadId,
                text,
                hasQuote,
                ...(history.length ? { history } : {}),
              });
              chosenId = result.ok ? result.botId : null;
              jevDecision = { chosenId, ...(result.traceId ? { traceId: result.traceId } : {}) };
              if (result.traceId) jevDebug = { traceId: result.traceId, clientMessageId: jevClientMessageId };
            } catch {
              chosenId = null;
              jevDecision = { chosenId: null };
            }
          }
          if (!active()) return { ...empty, routingCandidates, aborted: true, ...(jevDecision ? { jevDecision } : {}) };
          if (chosenId) {
            let stillEnabled = false;
            try {
              const routing = await readRouting({});
              stillEnabled = routing.mode === "jev" && routing.configured;
            } catch {
              stillEnabled = false;
            }
            if (!active()) return { ...empty, routingCandidates, aborted: true, ...(jevDecision ? { jevDecision } : {}) };
            if (!stillEnabled) chosenId = null;
          }
          const current = latest.current;
          if (current.groupChat.id !== groupChat.id || current.threadId !== threadId) return { ...empty, routingCandidates };
          if (!active()) return { ...empty, routingCandidates, aborted: true, ...(jevDecision ? { jevDecision } : {}) };
          const resolved = resolveAfterJev(chosenId, { entries: current.entries, ownerId: current.roomLeadId, agentStates: current.agentStates });
          if (!resolved) return { ...empty, routingCandidates };
          addressed = new Set([resolved.botId]);
          if (chosenId && !resolved.fallback && resolved.botId === chosenId) {
            routedName = current.entries.find((entry) => entry.bot.id === resolved.botId)?.bot.name ?? null;
          }
        }
      }
      if (!addressed.size) return { ...empty, routingCandidates };
      const current = latest.current;
      if (current.groupChat.id !== groupChat.id || current.threadId !== threadId) return { ...empty, routingCandidates };
      if (!active()) return { ...empty, routingCandidates, aborted: true, ...(jevDecision ? { jevDecision } : {}) };
      const audience = current.entries.filter((entry) => addressed.has(entry.bot.id));
      audienceIds = audience.map((entry) => entry.bot.id);
      const missingTargets = [...addressed].filter((id) => !audienceIds.includes(id));
      if (!retry && !steering) for (const botId of audienceIds) submittingTargetsRef.current.add(botId);
      const messageId = payload.messageId ?? jevClientMessageId ?? newMessageId();
      if (!jevDebug && presetTraceId) jevDebug = { traceId: presetTraceId, clientMessageId: messageId };
      const wire = toWire(files);
      rememberSent(messageId, outgoing, files);
      const created: Record<string, string> = {};
      const failures: string[] = [];
      const failedIds: string[] = [];
      const deliveredIds: string[] = [];
      const prompts = { ...payload.prompts };
      // A new message joins the tail of each member's existing backlog instead of jumping ahead.
      const backlogTargets = retry || steering ? null : new Set(readGroupQueuedMessages(queueKey).flatMap((item) => item.targets ?? current.entries.map((entry) => entry.bot.id)));
      const deferred = steering
        ? missingTargets
        : [
            ...missingTargets,
            ...audience
              .filter((entry) => current.cannotSend(entry.bot.id, retry) || backlogTargets?.has(entry.bot.id))
              .map((entry) => entry.bot.id),
          ];
      const deferredSet = new Set(deferred);
      const sending = audience.filter((entry) => !deferredSet.has(entry.bot.id));
      const recipients = mentioned.length ? audience.map((entry) => entry.bot.name) : undefined;
      for (const entry of audience) {
        prompts[entry.bot.id] ??= groupPrompt({
          chat: current.groupChat, self: entry.bot, bots: current.bots, history: current.history, text: outgoing, recipients,
          router: !mentioned.length && entry.bot.id === current.roomLeadId,
          task: current.currentTask && current.history.length === 0 ? { title: current.currentTask.title, brief: current.currentTask.brief } : null,
        });
      }
      if (routedName) toast.show(t("Routed to {{name}}", { name: routedName }));
      await Promise.all(
        sending.map(async (entry) => {
          try {
            const prompt = prompts[entry.bot.id]!;
            const agentId = entry.member.agentId ?? threads.current[entry.bot.id];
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
      if (jevDebug) {
        const acceptedId = audienceIds.find((id) => deliveredIds.includes(id) || deferred.includes(id));
        if (acceptedId) {
          const { traceId, clientMessageId } = jevDebug;
          void Promise.resolve()
            .then(() => confirmDebug({ traceId, roomId: groupChat.id, threadId, clientMessageId, recipientBotId: acceptedId }))
            .catch(() => {});
        }
      }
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
        routingCandidates,
        ...(jevDecision ? { jevDecision } : {}),
      };
    } finally {
      if (!retry && !steering) {
        for (const botId of audienceIds) submittingTargetsRef.current.delete(botId);
        for (const botId of routingCandidates) submittingTargetsRef.current.delete(botId);
      }
      if (!steering) {
        deliveringRef.current = false;
        setBusy(false);
      }
    }
  };
  return { send, busy, submittingTargetsRef, deliveringRef };
}
