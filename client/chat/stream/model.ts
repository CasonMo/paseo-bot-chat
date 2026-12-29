// Pure stream model: timeline entries → display rows → layout (gaps, turn
// footers, assistant padding). Mirrors Paseo's agent-stream/layout.ts,
// agent-stream/spacing.ts, agent-stream/turn-membership.ts and
// timeline/turn-time.ts. No React or React Native here, so it's unit tested.

import {
  deriveTaskActivities,
  extractTaskEntriesFromToolCall,
  isHiddenTaskTool,
  isHiddenToolCall,
  taskStatus,
  type TaskActivity,
  type TaskEntry,
  type ToolCallDetail,
  type ToolCallStatus,
} from "../../../shared/tools";
import { ROUTINE_RUN_CARD, RoutineRunCardSchema, type RoutineRunCard } from "../../../shared/rpc";
import { FORMER_PLUGIN_ID, PLUGIN_ID } from "../../../shared/version";
import { botToolName } from "../../../shared/bot-tools";
import { INTERACTION_CARD, InteractionSchema, interactionIdOf, interactionReplySummary, interactionSearchText, type Interaction } from "../../../shared/interaction";
import { HANDOFF_CARD, HandoffCardSchema, handoffSearchText, type HandoffCard } from "../../../shared/handoff";
import { TASK_RUN_CARD, TaskRunCardSchema, type TaskRunCard } from "../../../shared/group-tasks";
import { GROUP_RELAY_STOP_CARD, GroupRelayStopSchema, type GroupRelayStopReason } from "../../../shared/group-chat";
import { appSignIns } from "../../../shared/apps";
import { proposalIdOf } from "../../../shared/proposals";
import { extractToolSources } from "../../../shared/tool-results";

/** The fields of a projected timeline entry the stream reads. */
export interface StreamEntry {
  provider: string;
  item: { type: string; [key: string]: unknown };
  turnId?: string;
  timestamp: string;
  seqStart: number;
  seqEnd: number;
}

interface RowBase {
  /** Stable across streaming: the entry's first seq, or the tool call id. */
  key: string;
  turnId?: string;
  timestamp: number;
}

export type ToolStreamRow = RowBase & {
  kind: "tool";
  name: string;
  status: ToolCallStatus;
  error: unknown;
  detail: ToolCallDetail;
  metadata?: Record<string, unknown>;
};

/** A reply's thinking and tool steps, folded into one expandable row. */
export type ProcessStreamRow = RowBase & { kind: "process"; rows: StreamRow[] };

export type StreamRow =
  | (RowBase & { kind: "user"; text: string; messageId?: string; clientMessageId?: string; cardReply?: string; internal?: boolean; hasImages?: boolean })
  | (RowBase & { kind: "assistant"; text: string; phase: "streaming" | "complete" })
  | (RowBase & { kind: "thought"; text: string; loading: boolean })
  | ToolStreamRow
  | (RowBase & { kind: "tool-group"; tools: ToolStreamRow[] })
  | ProcessStreamRow
  | (RowBase & { kind: "speak"; text: string })
  | (RowBase & { kind: "todo"; items: TaskEntry[]; activity: TaskActivity })
  | (RowBase & { kind: "notification"; level: "info" | "warning" | "error"; message: string })
  | (RowBase & { kind: "compaction"; status: "loading" | "completed"; trigger?: "auto" | "manual"; preTokens?: number })
  | (RowBase & { kind: "routine-run"; card: RoutineRunCard })
  | (RowBase & { kind: "interaction"; card: Interaction })
  | (RowBase & { kind: "handoff"; card: HandoffCard })
  | (RowBase & { kind: "task-run"; card: TaskRunCard })
  | (RowBase & { kind: "relay-stop"; reason: GroupRelayStopReason; targetName: string | null })
  | (RowBase & { kind: "foreign-plugin"; pluginId: string; itemKind: string; code?: string; language?: string; complete?: boolean });

export interface TurnFooterInfo {
  /** Key of the assistant row the footer belongs to. */
  key: string;
  /** The response's assistant text, for the copy button. */
  copy: string;
  completedAt: number | null;
  durationMs: number | null;
}

export interface StreamLayoutItem {
  row: StreamRow;
  gapBelow: number;
  /** Assistant rows drop their bottom padding when a footer follows. */
  compactBottom: boolean;
  footer: TurnFooterInfo | null;
}

export interface StreamLayout {
  items: StreamLayoutItem[];
  /** Footer of the latest response, rendered after the list when no turn is running. */
  auxiliaryFooter: TurnFooterInfo | null;
}

const EMPTY: never[] = [];

function toTime(timestamp: string): number {
  const value = Date.parse(timestamp);
  return Number.isFinite(value) ? value : 0;
}

function toolStatus(value: unknown): ToolCallStatus {
  return value === "running" || value === "failed" || value === "canceled" ? value : "completed";
}

// ---------------------------------------------------------------- rows

/**
 * One row per visible timeline item. Tool calls hidden by Paseo (plan approval,
 * Claude's task tools) are dropped; task lists become per-change rows.
 */
export function buildRows(entries: readonly StreamEntry[], running: boolean): StreamRow[] {
  const rows: StreamRow[] = [];
  let lastTodo: Extract<StreamRow, { kind: "todo" }> | null = null;
  // Only our validated native records can provide a readable rendering of a
  // card reply. A copied JSON message or a stale/missing card stays plain text.
  const interactions = new Map<string, Interaction>();
  for (const { item } of entries) {
    if (item.type !== "plugin" || (item.pluginId !== PLUGIN_ID && item.pluginId !== FORMER_PLUGIN_ID) || item.kind !== INTERACTION_CARD.kind || item.version !== INTERACTION_CARD.version) continue;
    const card = InteractionSchema.safeParse(item.data);
    if (card.success) interactions.set(`bots-card-${card.data.id}`, card.data);
  }

  const appendTodo = (entry: StreamEntry, items: TaskEntry[]) => {
    const timestamp = toTime(entry.timestamp);
    const activities = deriveTaskActivities(lastTodo?.items ?? EMPTY, items);
    if (activities.length === 0) {
      if (lastTodo) {
        lastTodo.items = items;
        lastTodo.timestamp = timestamp;
      }
      return;
    }
    const tail = rows[rows.length - 1];
    if (
      activities.length === 1 &&
      activities[0]!.type === "added" &&
      tail?.kind === "todo" &&
      tail.activity.type === "created" &&
      items.every((task) => taskStatus(task) === "pending")
    ) {
      tail.items = items;
      tail.activity = { type: "created", count: items.length };
      tail.timestamp = timestamp;
      lastTodo = tail;
      return;
    }
    activities.forEach((activity, index) => {
      const row: Extract<StreamRow, { kind: "todo" }> = { key: `${entry.seqStart}:todo:${index}`, kind: "todo", turnId: entry.turnId, timestamp, items, activity };
      rows.push(row);
      lastTodo = row;
    });
  };

  entries.forEach((entry, index) => {
    const item = entry.item;
    const base = { key: `e${entry.seqStart}`, turnId: entry.turnId, timestamp: toTime(entry.timestamp) };
    const isLast = index === entries.length - 1;
    switch (item.type) {
      case "user_message": {
        const text = String(item.text ?? "");
        const messageIds = [item.messageId, item.clientMessageId].filter((id): id is string => typeof id === "string");
        const card = messageIds[0] ? interactions.get(messageIds[0]) : undefined;
        const cardReply = card ? interactionReplySummary(card, text, messageIds) : null;
        rows.push({
          ...base,
          kind: "user",
          text,
          ...(cardReply === null ? {} : { cardReply }),
          ...(typeof item.messageId === "string" ? { messageId: item.messageId } : {}),
          ...(typeof item.clientMessageId === "string" ? { clientMessageId: item.clientMessageId } : {}),
          ...(Array.isArray(item.images) && item.images.length > 0 ? { hasImages: true } : {}),
        });
        break;
      }
      case "assistant_message":
        rows.push({ ...base, kind: "assistant", text: String(item.text ?? ""), phase: running && isLast ? "streaming" : "complete" });
        break;
      case "reasoning": {
        const text = String(item.text ?? "");
        rows.push({ ...base, kind: "thought", text, loading: running && isLast });
        break;
      }
      case "tool_call": {
        // Agent-sourced prompts (peer mentions, room ask_bot, completion updates)
        // are projected as agent_message tool calls; keep showing them as the
        // message bubble they represent.
        const agentMessage = (item as { agentMessage?: { text?: unknown } }).agentMessage;
        if (agentMessage && typeof agentMessage.text === "string") {
          rows.push({ ...base, kind: "user", text: agentMessage.text, internal: true });
          break;
        }
        const name = String(item.name ?? "");
        const status = toolStatus(item.status);
        // A rebuilt provider session can lose plugin rows. Keep the tool result
        // visible until its durable card has been restored.
        const cardId = interactionIdOf({ name, status, detail: item.detail, error: item.error });
        if (cardId && interactions.has(`bots-card-${cardId}`)) break;
        const detail = (item.detail ?? { type: "unknown", input: null, output: null }) as ToolCallDetail;
        if (isHiddenToolCall(name, status) || isHiddenTaskTool(name, entry.provider)) break;
        const tasks = extractTaskEntriesFromToolCall(name, detail.type === "unknown" ? detail.input : null);
        if (tasks) {
          appendTodo(entry, tasks);
          break;
        }
        const key = typeof item.callId === "string" && item.callId ? `tool:${item.callId}` : base.key;
        if (name === "speak" && detail.type === "unknown" && typeof detail.input === "string" && detail.input.trim()) {
          rows.push({ ...base, key, kind: "speak", text: detail.input });
          break;
        }
        rows.push({
          ...base,
          key,
          kind: "tool",
          name,
          status,
          error: item.error ?? null,
          detail,
          ...(item.metadata && typeof item.metadata === "object" ? { metadata: item.metadata as Record<string, unknown> } : {}),
        });
        break;
      }
      case "todo": {
        const items = Array.isArray(item.items) ? (item.items as TaskEntry[]) : [];
        appendTodo(entry, items);
        break;
      }
      case "error":
        rows.push({ ...base, kind: "notification", level: "error", message: String(item.message ?? "") });
        break;
      case "notification": {
        const level = item.level === "warning" || item.level === "error" ? item.level : "info";
        rows.push({ ...base, kind: "notification", level, message: String(item.message ?? "") });
        break;
      }
      case "compaction":
        rows.push({
          ...base,
          kind: "compaction",
          status: item.status === "loading" ? "loading" : "completed",
          ...(item.trigger === "auto" || item.trigger === "manual" ? { trigger: item.trigger } : {}),
          ...(typeof item.preTokens === "number" ? { preTokens: item.preTokens } : {}),
        });
        break;
      case "plugin": {
        if (item.pluginId !== PLUGIN_ID && item.pluginId !== FORMER_PLUGIN_ID) {
          const data = (item.data ?? {}) as Record<string, unknown>;
          if (item.pluginId === "genui" && item.kind === "genui-text" && typeof data.text === "string") {
            rows.push({ ...base, kind: "assistant", text: data.text, phase: data.phase === "streaming" ? "streaming" : "complete" });
          } else if (item.pluginId === "genui" && item.kind === "genui-block" && typeof data.code === "string") {
            rows.push({
              ...base,
              kind: "foreign-plugin",
              pluginId: item.pluginId,
              itemKind: item.kind,
              code: data.code,
              language: data.language === "app" ? "app" : "ui",
              complete: data.complete === true,
            });
          }
          break;
        }
        if (item.kind === TASK_RUN_CARD.kind) {
          if (item.version !== TASK_RUN_CARD.version) break;
          const card = TaskRunCardSchema.safeParse(item.data);
          if (card.success) rows.push({ ...base, key: `plugin:${String(item.id ?? entry.seqStart)}`, kind: "task-run", card: card.data });
          break;
        }
        if (item.kind === GROUP_RELAY_STOP_CARD.kind) {
          if (item.version !== GROUP_RELAY_STOP_CARD.version) break;
          const notice = GroupRelayStopSchema.safeParse(item.data);
          if (notice.success) rows.push({ ...base, key: `plugin:${String(item.id ?? entry.seqStart)}`, kind: "relay-stop", reason: notice.data.reason, targetName: notice.data.targetName });
          break;
        }
        if (item.kind === HANDOFF_CARD.kind) {
          if (item.version !== HANDOFF_CARD.version) break;
          const card = HandoffCardSchema.safeParse(item.data);
          if (card.success) rows.push({ ...base, key: `handoff:${card.data.targetAgentId}`, kind: "handoff", card: card.data });
          break;
        }
        if (item.kind === INTERACTION_CARD.kind) {
          if (item.version !== INTERACTION_CARD.version) break;
          const card = InteractionSchema.safeParse(item.data);
          if (card.success) rows.push({ ...base, key: `interaction:${card.data.id}`, kind: "interaction", card: card.data });
          break;
        }
        if (item.kind !== ROUTINE_RUN_CARD.kind) break;
        const card = RoutineRunCardSchema.safeParse(item.data);
        if (card.success) rows.push({ ...base, key: `plugin:${String(item.id ?? entry.seqStart)}`, kind: "routine-run", card: card.data });
        break;
      }
      default:
        break;
    }
  });
  // FlatList keys must be unique even if a provider reuses a call id.
  const seen = new Set<string>();
  for (const row of rows) {
    let key = row.key;
    for (let n = 1; seen.has(key); n++) key = `${row.key}#${n}`;
    row.key = key;
    seen.add(key);
  }
  return rows;
}

export interface PendingUserMessage {
  messageId: string;
  text: string;
  timestamp: number;
}

/**
 * A steered message can start or join a turn without the daemon writing a
 * user_message row. Keep the sent text visible until that row arrives.
 */
export function withPendingUserRows(rows: readonly StreamRow[], pending: readonly PendingUserMessage[]): StreamRow[] {
  if (pending.length === 0) return [...rows];
  const shown = new Set<string>();
  for (const row of rows) {
    if (row.kind !== "user") continue;
    if (row.messageId) shown.add(row.messageId);
    if (row.clientMessageId) shown.add(row.clientMessageId);
  }
  const merged = [...rows];
  for (const message of pending) {
    if (shown.has(message.messageId)) continue;
    const row: StreamRow = {
      key: `pending:${message.messageId}`,
      kind: "user",
      timestamp: message.timestamp,
      text: message.text,
      messageId: message.messageId,
      clientMessageId: message.messageId,
    };
    const index = merged.findIndex((existing) => existing.timestamp > message.timestamp);
    if (index === -1) merged.push(row);
    else merged.splice(index, 0, row);
    shown.add(message.messageId);
  }
  return merged;
}

/** Fold only successful, consecutive background steps. Requests, sources and errors stay visible. */
export function groupToolRows(rows: readonly StreamRow[]): StreamRow[] {
  const grouped: StreamRow[] = [];
  let pending: ToolStreamRow[] = [];
  const flush = () => {
    if (pending.length >= 3) grouped.push({ key: `steps:${pending[0]!.key}`, turnId: pending[0]!.turnId, timestamp: pending[pending.length - 1]!.timestamp, kind: "tool-group", tools: pending });
    else grouped.push(...pending);
    pending = [];
  };
  for (const row of rows) {
    const eligible = row.kind === "tool" && row.status === "completed" && !row.error && row.detail.type !== "plan" && !proposalIdOf(row) && !appSignIns(row).length && !extractToolSources(row.detail, row.name).length;
    if (!eligible) { flush(); grouped.push(row); continue; }
    if (pending.length && pending[0]!.turnId !== row.turnId) flush();
    pending.push(row);
  }
  flush();
  return grouped;
}

/** Folds consecutive thoughts, todos and tool steps between messages into one row per reply. */
export function foldProcessRows(rows: readonly StreamRow[]): StreamRow[] {
  const folded: StreamRow[] = [];
  let pending: StreamRow[] = [];
  const flush = () => {
    if (pending.length === 0) return;
    folded.push({ key: `process:${pending[0]!.key}`, turnId: pending[0]!.turnId, timestamp: pending[pending.length - 1]!.timestamp, kind: "process", rows: pending });
    pending = [];
  };
  for (const row of rows) {
    const foldable =
      row.kind === "thought" ||
      row.kind === "todo" ||
      row.kind === "tool-group" ||
      (row.kind === "tool" && !proposalIdOf(row) && !appSignIns(row).length && row.detail.type !== "plan" && !extractToolSources(row.detail, row.name).length);
    if (foldable) {
      pending.push(row);
    } else {
      flush();
      folded.push(row);
    }
  }
  flush();
  return folded;
}

// ---------------------------------------------------------------- turns

type Category = "user" | "assistant" | "tool" | "other";

function category(row: StreamRow | null | undefined): Category | null {
  if (!row) return null;
  switch (row.kind) {
    case "user":
      return "user";
    case "assistant":
      return "assistant";
    case "tool":
    case "tool-group":
    case "process":
    case "thought":
    case "todo":
    case "speak":
      return "tool";
    default:
      return "other";
  }
}

/** turn-membership.ts continuesTurn: canonical turn ids first, else a user message starts a turn. */
/** Routine result cards arrive between turns and belong to none. */
const standsAlone = (row: StreamRow) => row.kind === "routine-run" || row.kind === "interaction" || row.kind === "handoff" || row.kind === "task-run";

function continuesTurn(previous: StreamRow | null, next: StreamRow | null): boolean {
  if (!previous || !next || standsAlone(previous) || standsAlone(next)) return false;
  if (previous.turnId !== undefined && next.turnId !== undefined) return previous.turnId === next.turnId;
  return next.kind !== "user";
}

function continuesResponse(previous: StreamRow | null, next: StreamRow | null): boolean {
  if (!previous || !next || standsAlone(previous) || standsAlone(next)) return false;
  return continuesTurn(previous, next) || next.kind !== "user";
}

function isResponseBoundary(previous: StreamRow | null, next: StreamRow | null): boolean {
  return previous !== null && next !== null && !continuesResponse(previous, next);
}

/** spacing.ts getGapBetweenStreamItems. */
export function gapBetween(row: StreamRow | null, below: StreamRow | null): number {
  const a = category(row);
  const b = category(below);
  if (!a || !b) return 0;
  if (a === "user" && b === "user") return 4;
  if (a === "user" && b === "assistant") return 0;
  if (a === "tool" && b === "tool") return 0;
  if (a === "user" && b === "tool") return 16;
  if (a === "assistant" && b === "tool") return 4;
  if (a === "tool" && b === "assistant") return 4;
  return 16;
}

interface TurnTiming {
  completedAt: number;
  durationMs: number | null;
}

/** timeline/turn-time.ts deriveStreamTurnTiming, keyed by assistant row key. */
export function deriveTurnTiming(rows: readonly StreamRow[], running: boolean): Map<string, TurnTiming> {
  const timing = new Map<string, TurnTiming>();
  let userAt: number | null = null;
  let lastAt: number | null = null;
  let assistants: string[] = [];
  let previous: StreamRow | null = null;
  const flush = () => {
    if (lastAt === null || assistants.length === 0) return;
    const value = { completedAt: lastAt, durationMs: userAt !== null ? Math.max(0, lastAt - userAt) : null };
    for (const key of assistants) timing.set(key, value);
  };
  for (const row of rows) {
    if (previous === null || !continuesTurn(previous, row)) {
      flush();
      userAt = row.kind === "user" ? row.timestamp : null;
      lastAt = null;
      assistants = [];
    }
    lastAt = row.timestamp;
    if (row.kind === "assistant") assistants.push(row.key);
    previous = row;
  }
  if (!running) flush();
  return timing;
}

/** The newest assistant row of the response that ends at `index`, walking back to its prompt. */
function latestAssistantInResponse(rows: readonly StreamRow[], index: number): number | null {
  let later: StreamRow | null = null;
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (later && !continuesResponse(row, later)) return null;
    if (row.kind === "assistant") return i;
    later = row;
  }
  return null;
}

/** strategy.ts collectAssistantResponseContent. */
function responseText(rows: readonly StreamRow[], index: number): string {
  const messages: string[] = [];
  let later: StreamRow | null = null;
  for (let i = index; i >= 0; i--) {
    const row = rows[i]!;
    if (later && !continuesResponse(row, later)) break;
    if (row.kind === "assistant") messages.push(row.text);
    later = row;
  }
  return messages.reverse().join("\n\n");
}

function footerFor(rows: readonly StreamRow[], assistantIndex: number, timing: Map<string, TurnTiming>): TurnFooterInfo {
  const row = rows[assistantIndex]!;
  const time = timing.get(row.key);
  return { key: row.key, copy: responseText(rows, assistantIndex), completedAt: time?.completedAt ?? null, durationMs: time?.durationMs ?? null };
}

/** layout.ts layoutStream for a forward (oldest-first) list. */
export function layoutStream(rows: readonly StreamRow[], running: boolean): StreamLayout {
  const timing = deriveTurnTiming(rows, running);
  let auxiliaryFooter: TurnFooterInfo | null = null;
  if (!running && rows.length > 0) {
    const assistant = latestAssistantInResponse(rows, rows.length - 1);
    if (assistant !== null) auxiliaryFooter = footerFor(rows, assistant, timing);
  }
  const hasAuxiliaryFooter = running || auxiliaryFooter !== null;
  const items = rows.map((row, index): StreamLayoutItem => {
    const below = rows[index + 1] ?? null;
    let footer: TurnFooterInfo | null = null;
    if (row.kind !== "user" && isResponseBoundary(row, below)) {
      const assistant = latestAssistantInResponse(rows, index);
      if (assistant !== null && rows[assistant]!.key !== auxiliaryFooter?.key) footer = footerFor(rows, assistant, timing);
    }
    const compactBottom = row.kind === "assistant" && (footer !== null || (hasAuxiliaryFooter && below === null));
    return { row, gapBelow: footer ? 0 : gapBetween(row, below), compactBottom, footer };
  });
  return { items, auxiliaryFooter };
}

// ---------------------------------------------------------------- identity

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

function shallowEqual(a: object, b: object): boolean {
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => sameValue(left[key], right[key]));
}

function sameFooter(a: TurnFooterInfo | null, b: TurnFooterInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.key === b.key && a.copy === b.copy && a.completedAt === b.completedAt && a.durationMs === b.durationMs;
}

/**
 * Keeps the previous object for every row and layout item whose content didn't
 * change, so memoised rows skip rendering while another row streams.
 */
export function retainLayout(previous: StreamLayout | null, next: StreamLayout): StreamLayout {
  if (!previous) return next;
  const byKey = new Map(previous.items.map((item) => [item.row.key, item]));
  let changed = previous.items.length !== next.items.length;
  const items = next.items.map((item, index) => {
    const old = byKey.get(item.row.key);
    if (!old) {
      changed = true;
      return item;
    }
    const row = old.row === item.row || (old.row.kind === item.row.kind && shallowEqual(old.row, item.row)) ? old.row : item.row;
    const same = row === old.row && old.gapBelow === item.gapBelow && old.compactBottom === item.compactBottom && sameFooter(old.footer, item.footer);
    const kept = same ? old : { ...item, row };
    if (kept !== previous.items[index]) changed = true;
    return kept;
  });
  const auxiliaryFooter = sameFooter(previous.auxiliaryFooter, next.auxiliaryFooter) ? previous.auxiliaryFooter : next.auxiliaryFooter;
  if (!changed && auxiliaryFooter === previous.auxiliaryFooter) return previous;
  return { items: changed ? items : previous.items, auxiliaryFooter };
}

/** Web treats programmatic scrolling as a drag, so dismissing there blurs a composing input. */
export function chatKeyboardDismissMode(platform: "ios" | "android" | "web"): "none" | "on-drag" | "interactive" {
  if (platform === "web") return "none";
  return platform === "ios" ? "interactive" : "on-drag";
}

// ---------------------------------------------------------------- timeline merge

export interface MergeableEntry {
  seqStart: number;
  seqEnd: number;
  sourceSeqRanges?: readonly { startSeq: number; endSeq: number }[];
}

function sameEntry(a: MergeableEntry, b: MergeableEntry): boolean {
  if (a.seqStart !== b.seqStart || a.seqEnd !== b.seqEnd) return false;
  return JSON.stringify(a.sourceSeqRanges ?? null) === JSON.stringify(b.sourceSeqRanges ?? null);
}

/**
 * Merges a fetched page into the entries we hold, by the projected entry's
 * first seq: a re-sent entry (a message still streaming, a tool that finished)
 * replaces the old one, unchanged ones keep their identity.
 */
/** Rows whose text contains `needle` (lower-case), by index: what the user and the bot wrote. */
export function findRows(items: readonly StreamLayoutItem[], needle: string): number[] {
  if (!needle) return [];
  return items.flatMap((item, index) => {
    const row = item.row;
    const text = row.kind === "user" ? `${row.text}\n${row.cardReply ?? ""}` : row.kind === "assistant" || row.kind === "speak" ? row.text : row.kind === "interaction" ? interactionSearchText(row.card) : row.kind === "handoff" ? handoffSearchText(row.card) : row.kind === "task-run" ? [row.card.title, row.card.result, row.card.error, row.card.note].filter(Boolean).join("\n") : "";
    return text.toLowerCase().includes(needle) ? [index] : [];
  });
}

export function mergeEntries<T extends MergeableEntry>(current: readonly T[], incoming: readonly T[]): T[] {
  if (incoming.length === 0) return current as T[];
  const bySeq = new Map<number, T>();
  for (const entry of current) bySeq.set(entry.seqStart, entry);
  let changed = false;
  for (const entry of incoming) {
    const existing = bySeq.get(entry.seqStart);
    if (existing && sameEntry(existing, entry)) continue;
    bySeq.set(entry.seqStart, entry);
    changed = true;
  }
  if (!changed) return current as T[];
  return [...bySeq.values()].sort((a, b) => a.seqStart - b.seqStart);
}
