import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import type { Bot } from "../../shared/bot";
import { memoryJournalRpc, memoryLogDeleteRpc, memoryLogRpc, memoryUndoRpc, type JournalRow } from "../../shared/rpc";
import { ToolCallDetailsContent } from "../chat/stream/details";
import { confirmDialog, errorText, MONO_FONT, MONO_PROPS } from "../native";
import { code, codeLine, ui } from "../typography";
import type { PanelProps } from "./BotPanel";
import { Button, CardNote, DrillRow, SheetActions } from "./controls";
import { relativeTimeText, t } from "../i18n";

type Colors = PanelProps["colors"];

const SHOWN = 20;

/** The journal's one-line summary in the app language. */
function journalSummaryText(row: JournalRow, botName: string): string {
  const who = row.actor === "bot" ? botName : t("You");
  const target = row.file === "MEMORY.md" ? "MEMORY.md" : t("the {{name}} topic", { name: row.file.replace(/\.md$/, "") });
  const lines = (count: number) => t(count === 1 ? "1 line" : "{{count}} lines", { count });
  if (row.kind === "created") return t(row.added ? "{{who}} created {{target}} with {{lines}}" : "{{who}} created {{target}}", { who, target, lines: lines(row.added) });
  if (row.kind === "deleted") return t("{{who}} deleted {{target}}", { who, target });
  if (row.added && !row.removed) return t("{{who}} added {{lines}} to {{target}}", { who, target, lines: lines(row.added) });
  if (row.removed && !row.added) return t("{{who}} removed {{lines}} from {{target}}", { who, target, lines: lines(row.removed) });
  return t("{{who}} rewrote {{lines}} in {{target}}", { who, target, lines: lines(Math.max(row.added, row.removed)) });
}

function journalSourceText(row: JournalRow): string {
  if (row.via === "undo") return t("undo");
  if (row.via === "disk") return t("changed outside the app");
  if (row.chat) return t("from chat \"{{title}}\"", { title: row.chat.title });
  return t("in the bot's settings");
}

function dayText(day: string, now: Date): string {
  const [year, month, date] = day.split("-").map(Number);
  const at = new Date(year!, month! - 1, date!);
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (at.getTime() === today.getTime()) return t("Today");
  if (at.getTime() === yesterday.getTime()) return t("Yesterday");
  return at.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(at.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}) });
}
const DAYS = 14;
const journalKey = (botId: string) => ["paseo-bot-chat", "memory-journal", botId];
const logKey = (botId: string) => ["paseo-bot-chat", "memory-log", botId];

// The memory "Changes" card and daily log, each browsed in a modal from the bot's Memory section.

export function useMemoryJournal(botId: string) {
  const journal = useRpc(memoryJournalRpc);
  return useQuery({ queryKey: journalKey(botId), queryFn: () => journal({ botId }), refetchInterval: 20_000 });
}

export function useDailyLog(botId: string) {
  const log = useRpc(memoryLogRpc);
  return useQuery({ queryKey: logKey(botId), queryFn: () => log({ botId }), refetchInterval: 30_000 });
}

/** Every change to the memory files, by the bot or by you; one opens with its diff and Undo. */
export function ChangesSheet({ colors, bot, onUndone, onClose }: { colors: Colors; bot: Bot; onUndone(): void; onClose(): void }) {
  const query = useMemoryJournal(bot.id);
  const undo = useRpc(memoryUndoRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<JournalRow | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = (query.data?.entries ?? []).slice(0, SHOWN);

  const revert = async (row: JournalRow) => {
    setBusy(true);
    try {
      await undo({ botId: bot.id, id: row.id });
      await queryClient.invalidateQueries({ queryKey: journalKey(bot.id) });
      onUndone();
      setOpen(null);
    } catch (error) {
      toast.error(t("Couldn't undo: {{error}}", { error: errorText(error) }));
    } finally {
      setBusy(false);
    }
  };

  if (open) {
    const file = open.file === "MEMORY.md" ? open.file : `memory/${open.file}`;
    return (
      <Modal title={journalSummaryText(open, bot.name)} open onOpenChange={(value) => !value && !busy && onClose()}>
        <Modal.Content>
          <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{`${file} · ${relativeTimeText(open.at)} · ${journalSourceText(open)}`}</Text>
          {open.diff ? (
            <ToolCallDetailsContent colors={colors} detail={{ type: "edit", filePath: file, unifiedDiff: open.diff }} maxHeight={420} />
          ) : (
            <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{open.kind === "deleted" ? t("The file was deleted.") : t("Too large to show.")}</Text>
          )}
          {!open.canUndo ? <Text style={{ fontSize: ui(13), color: colors.foregroundMuted }}>{t("The earlier version was too large to keep, so this can't be undone.")}</Text> : null}
          <SheetActions>
            <Button colors={colors} variant="ghost" label={t("Back")} disabled={busy} onPress={() => setOpen(null)} />
            <Button colors={colors} variant="default" label={busy ? t("Undoing...") : t("Undo")} disabled={!open.canUndo || busy} onPress={() => void revert(open)} />
          </SheetActions>
        </Modal.Content>
      </Modal>
    );
  }

  return (
    <Modal title={t("Memory changes")} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>{t("Every change to the memory files, by the bot or by you. Undo puts a file back the way it was before that change.")}</Text>
        <SettingsCard>
          {rows.length === 0 ? <CardNote colors={colors} text={query.isLoading ? t("Loading...") : t("No changes yet")} loading={query.isLoading} /> : null}
          {rows.map((row) => (
            <DrillRow key={row.id} colors={colors} label={journalSummaryText(row, bot.name)} hint={`${relativeTimeText(row.at)} · ${journalSourceText(row)}`} onPress={() => setOpen(row)} />
          ))}
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

/** The bot's daily log, a day at a time; a day can be deleted. */
export function LogSheet({ colors, bot, onClose }: { colors: Colors; bot: Bot; onClose(): void }) {
  const query = useDailyLog(bot.id);
  const [open, setOpen] = useState<string | null>(null);
  const days = (query.data?.days ?? []).slice(0, DAYS);
  const now = new Date();

  if (open) return <LogDay colors={colors} bot={bot} day={open} onBack={() => setOpen(null)} onClose={onClose} />;
  return (
    <Modal title={t("Daily log")} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>
          {t("After each finished turn the app adds a line: what the bot said and which tools it used. It isn't loaded into chats; the bot looks things up in it with search_chats.")}
        </Text>
        <SettingsCard>
          {days.length === 0 ? <CardNote colors={colors} text={query.isLoading ? t("Loading...") : t("No entries yet")} loading={query.isLoading} /> : null}
          {days.map((entry) => (
            <DrillRow key={entry.day} colors={colors} label={dayText(entry.day, now)} hint={t(entry.lines === 1 ? "1 entry" : "{{count}} entries", { count: entry.lines })} onPress={() => setOpen(entry.day)} />
          ))}
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

function LogDay({ colors, bot, day, onBack, onClose }: { colors: Colors; bot: Bot; day: string; onBack(): void; onClose(): void }) {
  const log = useRpc(memoryLogRpc);
  const remove = useRpc(memoryLogDeleteRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const text = useQuery({ queryKey: [...logKey(bot.id), day], queryFn: () => log({ botId: bot.id, day }) });

  const destroy = async () => {
    const label = dayText(day, new Date());
    if (!(await confirmDialog({ title: t("Delete log"), message: t("Delete the log for {{name}}? This cannot be undone.", { name: label }), confirmLabel: t("Delete"), destructive: true }))) return;
    try {
      await remove({ botId: bot.id, day });
      await queryClient.invalidateQueries({ queryKey: logKey(bot.id) });
      onBack();
    } catch (error) {
      toast.error(t("Couldn't delete: {{error}}", { error: errorText(error) }));
    }
  };

  return (
    <Modal title={`memory/log/${day}.md`} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <View style={{ padding: 16, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, minHeight: 120 }}>
          {text.data ? (
            <Text selectable {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), lineHeight: codeLine(), color: colors.foreground }}>
              {text.data.text?.trim() || t("This day's log is empty.")}
            </Text>
          ) : text.isError ? (
            <View style={{ gap: 10 }}>
              <Text accessibilityRole="alert" style={{ fontSize: ui(13), color: colors.statusDanger }}>
                {t("Couldn't read this log: {{error}}", { error: errorText(text.error) })}
              </Text>
              <View style={{ alignItems: "flex-start" }}>
                <Button colors={colors} label={t("Retry")} onPress={() => void text.refetch()} />
              </View>
            </View>
          ) : (
            <ActivityIndicator size="small" color={colors.foregroundMuted} />
          )}
        </View>
        <SheetActions leading={<Button colors={colors} variant="ghost" label={t("Delete")} icon="Trash2" onPress={() => void destroy()} />}>
          <Button colors={colors} variant="default" label={t("Back")} onPress={onBack} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}
