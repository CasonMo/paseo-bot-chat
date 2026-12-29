import type { ChatQueueItem } from "../../shared/rpc";
import type { ChatState } from "../useChat";

export interface RecommendationTurn {
  agentId: string;
  turnId: string;
}

/** Identifies one member's turn; turn ids alone can repeat across members. */
export function recommendationTurnKey(turn: RecommendationTurn | null | undefined): string | null {
  return turn ? JSON.stringify([turn.agentId, turn.turnId]) : null;
}

export function isQueuedSuggestion(item: Pick<ChatQueueItem, "recommendationTurnKey" | "suggestion">, turnKey: string | null): boolean {
  return !!turnKey && item.recommendationTurnKey === turnKey && item.suggestion !== false;
}

export type RecommendationSelectResult = void | boolean | Promise<boolean>;

/** Keeps composer-local visibility and the latest click handler out of ChatPane state. */
export interface RecommendationSlotStore {
  setVisible(visible: boolean): void;
  setDisabled(disabled: boolean): void;
  getDisabled(): boolean;
  registerSelect(select: (text: string) => RecommendationSelectResult): () => void;
  select(text: string): RecommendationSelectResult;
  subscribe(listener: () => void): () => void;
  getVisible(): boolean;
}

export function createRecommendationSlotStore(): RecommendationSlotStore {
  let visible = false;
  let disabled = false;
  let selected: ((text: string) => RecommendationSelectResult) | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    setVisible(next) {
      if (visible === next) return;
      visible = next;
      notify();
    },
    setDisabled(next) {
      if (disabled === next) return;
      disabled = next;
      notify();
    },
    getDisabled: () => disabled,
    registerSelect(select) {
      selected = select;
      return () => {
        if (selected === select) selected = null;
      };
    },
    select(text) {
      return selected && !disabled ? selected(text) : false;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getVisible: () => visible,
  };
}

/** Reads back from the newest entry: a newer user message or missing turn id hides older suggestions. */
export function latestAssistantReplyTurn(entries: ChatState["entries"], agentId: string): RecommendationTurn | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as unknown as { item?: { type?: unknown; text?: unknown }; turnId?: unknown } | undefined;
    const item = entry?.item;
    const type = item?.type;
    if (type !== "user_message" && type !== "assistant_message") continue;
    if (type === "user_message") return null;
    if (typeof entry?.turnId !== "string" || !entry.turnId) return null;
    if (typeof item?.text !== "string" || !item.text.trim()) return null;
    return { agentId, turnId: entry.turnId };
  }
  return null;
}
