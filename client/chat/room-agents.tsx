import { useCallback, useEffect, useRef, type ReactNode } from "react";
import { BOT_LABEL } from "../../shared/bot";
import { listThreadAgents } from "../chat-directory";
import type { PaseoApi } from "../paseo";
import { useChat, type ChatState } from "../useChat";
import type { MemberEntry } from "./group-timeline";

interface Subscriptions {
  api: PaseoApi | null;
  members: readonly MemberEntry[];
  children(chats: ChatState[]): ReactNode;
}

/** A separate keyed component owns each subscription. Updating one agent
 * keeps the composer mounted and never changes the hook order in the pane. */
export function RoomSubscriptions({ api, members, children }: Subscriptions) {
  const [first, ...rest] = members;
  if (!first) return children([]);
  return (
    <MemberSubscription key={first.bot.id} api={api} agentId={first.member.agentId}>
      {(current) => (
        <RoomSubscriptions api={api} members={rest}>
          {(others) => children([current, ...others])}
        </RoomSubscriptions>
      )}
    </MemberSubscription>
  );
}

function MemberSubscription({ api, agentId, children }: {
  api: PaseoApi | null;
  agentId: string | null;
  children(chat: ChatState): ReactNode;
}) {
  return children(useChat(api, agentId, true));
}

export function useRoomAgents(
  api: PaseoApi | null, threadId: string, members: readonly MemberEntry[],
  save: (ids: Record<string, string>) => Promise<boolean>,
) {
  const threads = useRef<Record<string, string>>({});
  const saveRef = useRef(save);
  saveRef.current = save;
  const adopted = useRef(new Set<string>());
  const missingKey = JSON.stringify(members.filter(({ member }) => !member.agentId).map(({ bot }) => bot.id));
  const previousBindings = useRef(new Map<string, string>());

  useEffect(() => {
    const saved = new Map<string, string>();
    for (const { member } of members) {
      if (!member.agentId) continue;
      saved.set(member.botId, member.agentId);
      threads.current[member.botId] = member.agentId;
    }
    for (const [botId, oldId] of previousBindings.current) {
      if (!saved.has(botId) && threads.current[botId] === oldId) {
        delete threads.current[botId];
        adopted.current.delete(botId);
      }
    }
    previousBindings.current = saved;
  }, [members]);

  useEffect(() => {
    if (!api || missingKey === "[]") return;
    const controller = new AbortController();
    const wanted = new Set<string>(JSON.parse(missingKey));
    void listThreadAgents(api, threadId, controller.signal).then(async (agents) => {
      if (controller.signal.aborted) return;
      const found: Record<string, string> = {};
      for (const agent of agents) {
        const id = agent.labels?.[BOT_LABEL];
        if (id && wanted.has(id) && !threads.current[id] && !found[id]) found[id] = agent.id;
      }
      if (Object.keys(found).length) await saveRef.current(found);
    }).catch(() => {
      if (!controller.signal.aborted) console.warn("Bot Chat could not refresh the room members.");
    });
    return () => controller.abort();
  }, [api, threadId, missingKey]);

  const adoptRoomAgent = useCallback((botId: string, agentId: string) => {
    if (!members.some(({ member }) => member.botId === botId && !member.agentId)) return;
    if (threads.current[botId] || adopted.current.has(botId)) return;
    adopted.current.add(botId);
    void saveRef.current({ [botId]: agentId }).catch(() => false).then((ok) => {
      if (!ok) adopted.current.delete(botId);
    });
  }, [members]);
  return { threads, adoptRoomAgent };
}
