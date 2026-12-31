import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Modal, SettingsAction, SettingsCard, SettingsRow, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { newPlaybookId, SOUL_MAX_BYTES, utf8Bytes, type Playbook } from "../../shared/bot";
import { parseTriggers } from "../../shared/playbooks";
import { memoryDeleteRpc, memoryListRpc, memoryReadRpc, memoryWriteRpc } from "../../shared/rpc";
import { useBotHost } from "../data";
import { confirmDialog, errorText } from "../native";
import { ui } from "../typography";
import { t } from "../i18n";
import type { PanelProps } from "./BotPanel";
import { LibraryPicker } from "./LibraryPicker";
import { Alert, Button, CardNote, DrillRow, FormTextArea, InputField, SectionLink, SectionMeta, SheetActions, TextAreaField } from "./controls";
import { ChangesSheet, LogSheet, useDailyLog, useMemoryJournal } from "./MemoryActivity";

type Colors = PanelProps["colors"];

const kb = (bytes: number) => (bytes / 1000).toFixed(1);


function LocalOnly({ colors, what }: { colors: Colors; what: string }) {
  return (
    <View style={{ marginBottom: 24 }}>
      <Alert colors={colors} description={`${what} live on the host that stores this bot, so they only apply while the bot runs there.`} />
    </View>
  );
}

// ---------------------------------------------------------------- soul

const SOUL_TEMPLATES = [
  { id: "focused", label: "Focused", text: "Be concise and concrete. Ask one clarifying question only when a request is genuinely ambiguous. Prefer doing the work over describing how you would do it." },
  { id: "operator", label: "Operator", text: "You run recurring operations. Keep a short plan, execute it end to end, report evidence and blockers, and never claim something is done without checking it." },
  { id: "researcher", label: "Researcher", text: "Separate facts from assumptions. Cite the source for every claim, note uncertainty, and finish with the smallest actionable recommendation." },
  { id: "reviewer", label: "Reviewer", text: "Review for correctness, security and data loss first. Point to file and line, explain why it matters, and give the smallest fix. Do not rewrite code unless asked." },
];

/** Bot Studio's inline soul editor with starter patterns instead of a modal. */
export function SoulSection({ colors, bot, onPatch }: PanelProps) {
  const [draft, setDraft] = useState(bot.soul);
  useEffect(() => setDraft(bot.soul), [bot.soul]);
  const bytes = utf8Bytes(draft);
  const changed = draft !== bot.soul;
  const over = bytes > SOUL_MAX_BYTES;
  return (
    <View style={{ gap: 14 }}>
      <View style={{ gap: 4 }}>
        <View style={{ paddingHorizontal: 2, gap: 4 }}>
          <Text style={{ fontSize: ui(20), fontWeight: "600", letterSpacing: -0.3, color: colors.foreground }}>{t("Soul")}</Text>
          <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("The standing instructions every chat starts with. They sit right after identity and outrank memory and skills.")}</Text>
        </View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {SOUL_TEMPLATES.map((template) => (
          <Pressable
            key={template.id}
            accessibilityRole="button"
            accessibilityLabel={`Use ${template.label} soul template`}
            onPress={() => setDraft((current) => (current.trim() ? `${current.trim()}\n\n${template.text}` : template.text))}
            style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}
          >
            <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{template.label}</Text>
          </Pressable>
        ))}
      </View>
      <TextAreaField
        colors={colors}
        label={t("Standing instructions")}
        value={draft}
        onChangeText={setDraft}
        minHeight={360}
        placeholder={t("You manage my inbox. Draft in my voice, never send without asking, and put anything with an account number in a sticky note first.")}
      />
      <SheetActions leading={<SectionMeta colors={colors} text={bytes ? `${kb(bytes)} / ${SOUL_MAX_BYTES / 1000} KB` : t("Empty")} tone={over ? "danger" : bytes > SOUL_MAX_BYTES * 0.8 ? "warning" : undefined} />}>
        <Button colors={colors} variant="ghost" label={t("Reset")} disabled={!changed} onPress={() => setDraft(bot.soul)} />
        <Button colors={colors} variant="default" label={t("Save soul")} disabled={!changed || over} onPress={() => onPatch({ soul: draft })} />
      </SheetActions>
    </View>
  );
}

// ---------------------------------------------------------------- skills

export function SkillsSection(props: PanelProps) {
  const host = useBotHost(props.bot.hostId, props.localHost);
  return (
    <>
      {!host.isLocal ? <LocalOnly colors={props.colors} what={t("Skills")} /> : null}
      <LibraryPicker {...props} kind="skill" title={t("Skills")} info={t("Switched-on skills are listed in the bot's prompt and read when a task needs them. Add and edit skills in Skills & Tools.")} />
    </>
  );
}

// ---------------------------------------------------------------- memory

const TOPIC_NAME = /^[A-Za-z0-9 ._-]+$/;
const MEMORY_LINES = 200;
const MEMORY_BYTES = 24_000;

export function MemorySection({ colors, bot, localHost }: PanelProps) {
  const host = useBotHost(bot.hostId, localHost);
  const list = useRpc(memoryListRpc);
  const queryClient = useQueryClient();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [sheet, setSheet] = useState<"topic" | "changes" | "log" | null>(null);
  const files = useQuery({ queryKey: ["paseo-bot-chat", "memory", bot.id], queryFn: () => list({ botId: bot.id }), refetchInterval: 20_000 });
  const journal = useMemoryJournal(bot.id);
  const log = useDailyLog(bot.id);
  const refresh = () =>
    Promise.all([queryClient.invalidateQueries({ queryKey: ["paseo-bot-chat", "memory", bot.id] }), queryClient.invalidateQueries({ queryKey: ["paseo-bot-chat", "memory-journal", bot.id] })]);

  const data = files.data;
  const mainMemory = data?.files.find((file) => !file.topic);
  const over = !!mainMemory && (mainMemory.lines > MEMORY_LINES || mainMemory.bytes > MEMORY_BYTES);
  const changes = journal.data?.entries.length ?? 0;
  const days = log.data?.days.length ?? 0;

  return (
    <>
      {!host.isLocal ? <LocalOnly colors={colors} what={t("Memory files")} /> : null}
      {files.error ? <Alert colors={colors} variant="error" title={t("Could not load memory")} description={errorText(files.error)} actionLabel={t("Retry")} onAction={() => void files.refetch()} /> : null}
      <SettingsSection
        title={t("Files")}
        info={t("The bot updates these itself as it learns; edit them to correct or add facts. MEMORY.md is loaded into every chat, topic files are read on demand.")}
        trailing={<SectionLink colors={colors} label={t("New topic file")} onPress={() => setSheet("topic")} />}
      >
        <SettingsCard>
          {(data?.files ?? [{ name: "MEMORY.md", bytes: 0, lines: 0, topic: false }]).map((file) => (
            <DrillRow
              key={file.name}
              colors={colors}
              label={file.topic ? `memory/${file.name}` : file.name}
              hint={!data ? t("Loading...") : file.topic ? t("{{lines}} lines · {{size}} KB", { lines: file.lines, size: kb(file.bytes) }) : t("{{lines}} of {{max}} lines · {{size}} of {{budget}} KB loaded into every chat", { lines: data.injectedLines, max: MEMORY_LINES, size: kb(data.injectedBytes), budget: MEMORY_BYTES / 1000 })}
              error={!file.topic && over ? t("Over the budget, so the end is left out") : null}
              hintLines={2}
              onPress={() => setOpen(file.name)}
            />
          ))}
          {data ? (
            <SettingsAction
              label={t("Folder")}
              hint={data.folder.replace(/^\/(?:Users|home)\/[^/]+/, "~")}
              actionLabel={t("Copy")}
              onPress={() => void copyText(data.folder).then(() => toast.show(t("Path copied"), { variant: "success" }))}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t("Activity")}>
        <SettingsCard>
          <DrillRow colors={colors} label={t("Changes")} hint={journal.isLoading ? t("Loading...") : changes ? t(changes === 1 ? "1 change, with undo" : "{{count}} changes, with undo", { count: changes }) : t("No changes yet")} onPress={() => setSheet("changes")} />
          <DrillRow colors={colors} label={t("Daily log")} hint={log.isLoading ? t("Loading...") : days ? t(days === 1 ? "1 day" : "{{count}} days", { count: days }) : t("No entries yet")} onPress={() => setSheet("log")} />
        </SettingsCard>
      </SettingsSection>
      {sheet === "topic" ? (
        <TopicSheet
          colors={colors}
          botId={bot.id}
          onClose={() => setSheet(null)}
          onCreated={(name) => {
            setSheet(null);
            setOpen(name);
            void refresh();
          }}
        />
      ) : null}
      {sheet === "changes" ? <ChangesSheet colors={colors} bot={bot} onUndone={() => void refresh()} onClose={() => setSheet(null)} /> : null}
      {sheet === "log" ? <LogSheet colors={colors} bot={bot} onClose={() => setSheet(null)} /> : null}
      {open ? <MemorySheet colors={colors} botId={bot.id} name={open} onChanged={() => void refresh()} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

/** A new topic file: its name, then it opens to write in. */
function TopicSheet({ colors, botId, onClose, onCreated }: { colors: Colors; botId: string; onClose(): void; onCreated(name: string): void }) {
  const write = useRpc(memoryWriteRpc);
  const toast = useToast();
  const [topic, setTopic] = useState("");
  const name = topic.trim().replace(/\.md$/, "");
  const [creating, setCreating] = useState(false);
  const createLock = useRef(false);
  const error = name && (!TOPIC_NAME.test(name) || name.length > 252) ? t("Use up to 252 letters, numbers, spaces, dots and dashes") : null;
  const create = () => {
    if (createLock.current) return;
    createLock.current = true; setCreating(true);
    void write({ botId, name: `${name}.md`, text: `# ${name}\n`, expectedRevision: null })
      .then(() => onCreated(`${name}.md`))
      .catch((caught: unknown) => toast.error(errorText(caught)))
      .finally(() => { createLock.current = false; setCreating(false); });
  };
  return (
    <Modal title={t("New topic file")} open onOpenChange={(value) => !value && onClose()}>
      <Modal.Content>
        <SettingsCard>
          <InputField colors={colors} label={t("Name")} hint={t("Letters, numbers, spaces, dots and dashes")} error={error} initialValue="" placeholder="projects" onChangeText={setTopic} />
        </SettingsCard>
        <SheetActions>
          <Button colors={colors} variant="ghost" label={t("Cancel")} onPress={onClose} />
          <Button colors={colors} variant="default" label={t("Create")} loading={creating} disabled={!name || !!error || creating} onPress={create} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

/** One memory file in a sheet. Closing with unsaved edits asks before discarding them. */
function MemorySheet({ colors, botId, name, onChanged, onClose }: { colors: Colors; botId: string; name: string; onChanged(): void; onClose(): void }) {
  const read = useRpc(memoryReadRpc);
  const write = useRpc(memoryWriteRpc);
  const remove = useRpc(memoryDeleteRpc);
  const toast = useToast();
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const [text, setText] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const operationLock = useRef(false);
  const topic = name !== "MEMORY.md";
  const label = topic ? `memory/${name}` : name;
  const dirty = text !== null && text !== saved;

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    void read({ botId, name })
      .then(({ text: loaded, revision }) => {
        if (cancelled) return;
        setText(loaded);
        setSaved(loaded);
        setRevision(revision);
      })
      .catch((error: unknown) => { if (!cancelled) setLoadError(errorText(error)); });
    return () => {
      cancelled = true;
    };
  }, [botId, name, read, retry]);

  const close = async () => {
    if (dirty && !(await confirmDialog({ title: t("Discard changes"), message: t("Discard your changes to {{name}}?", { name: label }), confirmLabel: t("Discard"), destructive: true }))) return;
    onClose();
  };

  const save = async () => {
    if (text === null || operationLock.current) return;
    operationLock.current = true;
    setSaving(true);
    try {
      await write({ botId, name, text, expectedRevision: revision });
      setSaved(text);
      onChanged();
      onClose();
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      operationLock.current = false;
      setSaving(false);
    }
  };

  const destroy = async () => {
    if (text === null || operationLock.current) return;
    operationLock.current = true;
    try {
      const confirmed = await confirmDialog({ title: t("Delete topic file"), message: t("Delete {{name}}? You can restore it from Memory → Changes.", { name: label }), confirmLabel: t("Delete"), destructive: true });
      if (!confirmed) return;
      setSaving(true);
      await remove({ botId, name, expectedRevision: revision });
      onChanged(); onClose();
    } catch (error) { toast.error(errorText(error)); }
    finally { operationLock.current = false; setSaving(false); }
  };

  return (
    <Modal title={label} open onOpenChange={(value) => !value && void close()}>
      <Modal.Content>
        {loadError ? <Alert colors={colors} variant="error" title={t("Could not read memory")} description={loadError} actionLabel={t("Retry")} onAction={() => setRetry((value) => value + 1)} /> : text === null ? (
          <SettingsCard>
            <View style={{ minHeight: 320, alignItems: "center", justifyContent: "center" }}>
              <ActivityIndicator size="small" color={colors.foregroundMuted} />
            </View>
          </SettingsCard>
        ) : (
          <FormTextArea colors={colors} monospace accessibilityLabel={`${label} contents`} value={text} onChangeText={setText} minHeight={320} placeholder={"- Prefers short replies\n- Works Mon-Fri, CET"} />
        )}
        <SheetActions leading={topic ? <Button colors={colors} variant="ghost" label={t("Delete")} icon="Trash2" disabled={saving || text === null} onPress={() => void destroy()} /> : null}>
          <Button colors={colors} variant="ghost" label={t("Reset")} disabled={!dirty || saving} onPress={() => setText(saved)} />
          <Button colors={colors} variant="default" label={saving ? t("Saving...") : t("Save")} disabled={!dirty || saving} onPress={() => void save()} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

// ---------------------------------------------------------------- playbooks

/** Playbooks: step-by-step guidance a chat gets when its first message mentions a trigger. */
export function PlaybooksSection({ colors, bot, onPatch }: PanelProps) {
  const [editing, setEditing] = useState<Playbook | "new" | null>(null);
  const save = (playbook: Playbook) => {
    onPatch({ playbooks: bot.playbooks.some((entry) => entry.id === playbook.id) ? bot.playbooks.map((entry) => (entry.id === playbook.id ? playbook : entry)) : [...bot.playbooks, playbook] });
    setEditing(null);
  };
  const remove = async (playbook: Playbook) => {
    if (!(await confirmDialog({ title: t("Delete playbook"), message: t("Delete \"{{name}}\"? This cannot be undone.", { name: playbook.name }), confirmLabel: t("Delete"), destructive: true }))) return;
    onPatch({ playbooks: bot.playbooks.filter((entry) => entry.id !== playbook.id) });
    setEditing(null);
  };
  return (
    <>
      <SettingsSection
        title={t("Playbooks")}
        info={t("Steps for a kind of job. A chat gets a playbook when its first message mentions one of the playbook's trigger words, up to three at a time.")}
        trailing={<SectionLink colors={colors} label={t("New playbook")} onPress={() => setEditing("new")} />}
      >
        <SettingsCard>
          {bot.playbooks.length === 0 ? <CardNote colors={colors} text={t("No playbooks yet")} /> : null}
          {bot.playbooks.map((playbook) => (
            <DrillRow
              key={playbook.id}
              colors={colors}
              label={playbook.name || t("Untitled playbook")}
              hint={playbook.triggers.length ? t("When a chat mentions {{triggers}}", { triggers: playbook.triggers.join(", ") }) : t("No trigger words, so no chat gets it")}
              onPress={() => setEditing(playbook)}
            />
          ))}
        </SettingsCard>
      </SettingsSection>
      {editing ? <PlaybookSheet colors={colors} playbook={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSave={save} onDelete={editing === "new" ? undefined : () => void remove(editing)} /> : null}
    </>
  );
}

function PlaybookSheet({ colors, playbook, onClose, onSave, onDelete }: { colors: Colors; playbook: Playbook | null; onClose(): void; onSave(playbook: Playbook): void; onDelete?: () => void }) {
  const [name, setName] = useState(playbook?.name ?? "");
  const [triggers, setTriggers] = useState(playbook?.triggers.join(", ") ?? "");
  const [instructions, setInstructions] = useState(playbook?.instructions ?? "");
  const parsed = parseTriggers(triggers);
  const canSave = !!name.trim() && parsed.length > 0 && !!instructions.trim();
  const dirty = name !== (playbook?.name ?? "") || triggers !== (playbook?.triggers.join(", ") ?? "") || instructions !== (playbook?.instructions ?? "");
  const close = async () => {
    if (dirty && !(await confirmDialog({ title: t("Discard changes"), message: t("Discard your changes to {{name}}?", { name: playbook ? playbook.name : name.trim() || t("New playbook") }), confirmLabel: t("Discard"), destructive: true }))) return;
    onClose();
  };
  return (
    <Modal title={playbook ? t("Edit playbook") : t("New playbook")} open onOpenChange={(open) => !open && void close()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label={t("Name")} initialValue={name} placeholder={t("Month-end close")} onChangeText={setName} />
            <InputField colors={colors} label={t("Trigger words")} hint={t("Comma-separated words or phrases")} initialValue={triggers} placeholder={t("month end, close the books")} onChangeText={setTriggers} />
            <TextAreaField colors={colors} label={t("Steps")} hint={t("Markdown. The bot follows these when a chat matches.")} value={instructions} onChangeText={setInstructions} minHeight={240} placeholder={t("1. Export last month's transactions.\n2. Reconcile them against the bank statement.\n3. ...")} />
          </SettingsCard>
        </View>
        {!canSave ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted, marginBottom: 8 }}>{t("Add a name, at least one trigger word and the steps to save.")}</Text> : null}
        <SheetActions leading={onDelete ? <Button colors={colors} variant="ghost" label={t("Delete")} icon="Trash2" onPress={onDelete} /> : null}>
          <Button colors={colors} variant="ghost" label={t("Cancel")} onPress={() => void close()} />
          <Button
            colors={colors}
            variant="default"
            label={t("Save")}
            disabled={!canSave}
            onPress={() => onSave({ id: playbook?.id ?? newPlaybookId(), name: name.trim().slice(0, 80), triggers: parsed, instructions })}
          />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}
