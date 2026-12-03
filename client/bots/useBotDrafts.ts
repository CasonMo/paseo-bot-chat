import { useEffect, useRef, useState } from "react";
import { pushHistory, type Bot, type BotSettingsValues } from "../../shared/bot";
import { mergeBotEdit, type BotEdit } from "../../shared/bot-edits";
import type { BotSettingsState } from "../useBotSettings";

/** Autosave delay after the last edit in the settings panel. */
const SAVE_DELAY_MS = 600;

type Commit = (mutate: (values: BotSettingsValues) => BotSettingsValues) => Promise<boolean>;

/** The unsaved settings edits, merged over the saved bots and flushed on a short delay. */
export function useBotDrafts({ latest, commit }: { latest: { current: BotSettingsState }; commit: Commit }) {
  const [drafts, setDrafts] = useState<Record<string, BotEdit>>({});
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
    const pending = draftsRef.current;
    if (Object.keys(pending).length === 0) return;
    const ok = await commit((values) => {
      let history = values.history;
      const bots = values.bots.map((bot) => {
        const draft = pending[bot.id];
        if (!draft) return bot;
        history = pushHistory(history, bot);
        return { ...mergeBotEdit(bot, draft), updatedAt: new Date().toISOString() };
      });
      return { ...values, bots, history };
    });
    if (ok) {
      const next = { ...draftsRef.current };
      for (const [id, edit] of Object.entries(pending)) if (next[id] === edit) delete next[id];
      draftsRef.current = next;
      setDrafts(next);
    }
  };

  const patchBot = (botId: string, patch: Partial<Bot>) => {
    const current = draftsRef.current;
    const base = current[botId]?.base ?? (latest.current.status === "ready" ? latest.current.values.bots.find((bot) => bot.id === botId) : undefined);
    if (!base) return;
    const next = { ...current, [botId]: { base, patch: { ...current[botId]?.patch, ...patch, updatedAt: new Date().toISOString() } } };
    draftsRef.current = next;
    setDrafts(next);
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => void flush(), SAVE_DELAY_MS);
  };

  // Save pending edits when the surface closes.
  useEffect(() => () => void flush(), []);

  /** Applies a patch to the saved bot and to any unsaved draft of it, so autosave can't undo it. */
  const updateBot = (botId: string, patch: Partial<Bot>, recordHistory = false) => {
    const current = draftsRef.current;
    if (current[botId]) {
      const next = { ...current, [botId]: { ...current[botId], patch: { ...current[botId].patch, ...patch } } };
      draftsRef.current = next;
      setDrafts(next);
    }
    return commit((values) => {
      const previous = values.bots.find((entry) => entry.id === botId);
      if (!previous) return values;
      return {
        ...values,
        bots: values.bots.map((entry) => (entry.id === botId ? { ...entry, ...patch, updatedAt: new Date().toISOString() } : entry)),
        history: recordHistory ? pushHistory(values.history, previous) : values.history,
      };
    });
  };

  return { drafts, flush, patchBot, updateBot };
}
