import { useMemo, useRef } from "react";
import type { Bot, GroupChatThreadMember } from "../../shared/bot";
import { GROUP_PEER_MARKER, groupDisplayText, type GroupHistoryMessage } from "../../shared/group-chat";
import { proposalIdOf } from "../../shared/proposals";
import type { ChatState } from "../useChat";
import { buildRows, type StreamEntry, type StreamRow } from "./stream/model";

export interface MemberEntry {
  member: GroupChatThreadMember;
  bot: Bot;
}

interface GroupRow {
  key: string;
  /** The original Paseo row key, for bookmarks; merged user rows display a synthetic key. */
  bookmarkKey: string;
  row: StreamRow;
  member: MemberEntry | null;
  /** The member whose chat produced the row, even when it renders as a full-width user message. */
  owner: MemberEntry;
  chat: ChatState;
  /** Tool calls and tool groups: folded by default in the room. */
  process: boolean;
}

export type DisplayRow = { kind: "row"; item: GroupRow } | { kind: "process"; turnKey: string; name: string; count: number; key: string };
export const displayRowKey = (row: DisplayRow) => (row.kind === "process" ? row.key : row.item.key);

const SHOWN: ReadonlySet<StreamRow["kind"]> = new Set(["assistant", "thought", "todo", "tool", "tool-group", "notification", "relay-stop", "interaction", "handoff", "task-run"]);

export function useGroupTimeline(entries: readonly MemberEntry[], chats: readonly ChatState[], expandedProcess: ReadonlySet<string>) {
  // Draft typing re-renders this pane; only rebuild the merged timeline when a member
  // chat actually changed, not on every keystroke.
  const entryVersions = useRef(new WeakMap<object, number>());
  const nextEntryVersion = useRef(0);
  const chatSignature = chats.map((chat, index) => {
    let version = entryVersions.current.get(chat.entries);
    if (version === undefined) {
      version = ++nextEntryVersion.current;
      entryVersions.current.set(chat.entries, version);
    }
    return `${entries[index]?.member.agentId ?? ""}:${version}:${chat.agent?.status ?? ""}`;
  }).join("|");
  const rows = useMemo(() => {
    const merged: GroupRow[] = [];
    const shownUserMessages = new Set<string>();
    chats.forEach((chat, index) => {
      const entry = entries[index];
      if (!entry?.member.agentId) return;
      const running = chat.agent?.status === "running" || chat.agent?.status === "initializing";
      for (const row of buildRows(chat.entries as unknown as StreamEntry[], running)) {
        if (row.kind === "user") {
          // A relayed peer message is already shown as that bot's reply.
          if (row.text.includes(GROUP_PEER_MARKER)) continue;
          // All recipients share one message id; show one copy with the prompt wrapper removed.
          const text = groupDisplayText(row.text);
          const messageKey = row.clientMessageId ?? `${text}|${Math.round(row.timestamp / 5000)}`;
          if (shownUserMessages.has(messageKey)) continue;
          shownUserMessages.add(messageKey);
          merged.push({ key: `user:${messageKey}`, bookmarkKey: row.key, row: { ...row, text }, member: null, owner: entry, chat, process: false });
        } else if (SHOWN.has(row.kind)) {
          // A proposal card is the answer, not process: keep it visible.
          const proposal = row.kind === "tool" && !!proposalIdOf(row);
          const process = !proposal && (row.kind === "thought" || row.kind === "todo" || row.kind === "tool" || row.kind === "tool-group");
          merged.push({ key: `${index}:${row.key}`, bookmarkKey: row.key, row, member: entry, owner: entry, chat, process });
        }
      }
    });
    merged.sort((a, b) => a.row.timestamp - b.row.timestamp || a.key.localeCompare(b.key));
    return merged;
  }, [entries, chatSignature]);

  const turnKeyOf = (item: GroupRow) => (item.member ? `${item.member.bot.id}:${item.row.turnId ?? "turn"}` : item.key);
  const displayRows = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of rows) {
      if (!item.process) continue;
      const key = turnKeyOf(item);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const next: DisplayRow[] = [];
    const seenProcess = new Set<string>();
    for (const item of rows) {
      if (!item.process || !item.member) {
        next.push({ kind: "row", item });
        continue;
      }
      const turnKey = turnKeyOf(item);
      if (!seenProcess.has(turnKey)) {
        seenProcess.add(turnKey);
        next.push({ kind: "process", turnKey, name: item.member.bot.name, count: counts.get(turnKey) ?? 1, key: `process:${turnKey}` });
      }
      if (expandedProcess.has(turnKey)) next.push({ kind: "row", item });
    }
    return next;
  }, [rows, expandedProcess]);
  const history: GroupHistoryMessage[] = useMemo(
    () => rows
      .filter((item): item is GroupRow & { row: Extract<StreamRow, { kind: "user" | "assistant" }> } => item.row.kind === "user" || item.row.kind === "assistant")
      .map((item) => ({ speaker: item.member?.bot.name ?? null, text: item.row.text })),
    [rows],
  );
  return { rows, displayRows, history };
}
