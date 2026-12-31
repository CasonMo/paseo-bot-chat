import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Modal, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { skillImportRpc, skillWriteRpc } from "../../shared/rpc";
import { parseSkillFrontmatter, parseSkillSource, sanitizeSkillName, scanSkillText, skillMarkdown } from "../../shared/skills";
import { Alert, Button, FormTextArea, InputField, SheetActions, SheetFooter, TextAreaField } from "../panel/controls";
import { code, codeLine, ui } from "../typography";
import { confirmDialog, errorText, MONO_FONT, MONO_PROPS } from "../native";
import { t } from "../i18n";

type Colors = PluginTheme["colors"];

export interface SavedSkill {
  id: string;
  description: string;
  source: string;
  /** Set when the user wrote the text here, so it counts as reviewed. */
  reviewedSha?: string;
}


function ErrorLine({ colors, text, tone = "error" }: { colors: Colors; text: string | null; tone?: "error" | "warning" }) {
  return text ? (
    <Text accessibilityRole="alert" style={{ fontSize: ui(12), color: tone === "warning" ? colors.statusWarning : colors.statusDanger, marginLeft: 4 }}>
      {text}
    </Text>
  ) : null;
}

/** Fetches one skill, or every skill in a repository or folder, into the library. */
export function ImportSkillsSheet({ colors, onClose, onImported }: { colors: Colors; onClose(): void; onImported(skills: SavedSkill[]): void }) {
  const importSkills = useRpc(skillImportRpc);
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  let sourceError: string | null = null;
  try {
    if (source.trim()) parseSkillSource(source);
  } catch (caught) {
    sourceError = errorText(caught);
  }
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      const { skills } = await importSkills({ source: source.trim() });
      onImported(skills);
    } catch (caught) {
      setError(t("Couldn't import: {{error}}", { error: errorText(caught) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={t("Import skills")} open onOpenChange={(open) => !open && !busy && onClose()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <SettingsSection title={t("From GitHub or a link")} info={t("A repository or folder brings in every SKILL.md inside it (up to 30). Importing a skill that's already here updates it.")}>
          <SettingsCard>
            <InputField colors={colors} label={t("Source")} hint={t('"owner/repo", a GitHub folder or a SKILL.md link')} error={sourceError} initialValue="" placeholder="anthropics/skills/skills/pdf" onChangeText={setSource} />
          </SettingsCard>
          <ErrorLine colors={colors} text={error} />
        </SettingsSection>
        <SheetFooter>
          <Button colors={colors} size="md" label={t("Cancel")} disabled={busy} onPress={onClose} style={{ flex: 1 }} />
          <Button colors={colors} size="md" variant="default" label={busy ? t("Importing...") : t("Import")} loading={busy} disabled={!source.trim() || !!sourceError} onPress={() => void run()} style={{ flex: 1 }} />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

/** Writes a new skill here: a name, when to use it, and its instructions. */
export function NewSkillSheet({ colors, taken, onClose, onCreated }: { colors: Colors; taken: string[]; onClose(): void; onCreated(skill: SavedSkill): void }) {
  const write = useRpc(skillWriteRpc);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const id = name.trim() ? sanitizeSkillName(name) : "";
  const nameError = id && taken.includes(id) ? t("\"{{id}}\" is already in the library", { id }) : null;
  const nameHint = id && id !== name.trim() ? t("Saved as \"{{id}}\"", { id }) : t("Lowercase letters, numbers and dashes");
  const canCreate = !!id && !nameError && !!description.trim() && !!body.trim();

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = await write({ id, text: skillMarkdown(id, description, body) });
      onCreated({ id, description: saved.description, source: "", reviewedSha: saved.sha });
    } catch (caught) {
      setError(t("Couldn't save: {{error}}", { error: errorText(caught) }));
      setBusy(false);
    }
  };

  return (
    <Modal title={t("New skill")} open onOpenChange={(open) => !open && !busy && onClose()}>
      <Modal.Content contentContainerStyle={{ gap: 0 }}>
        <View style={{ marginBottom: 24 }}>
          <SettingsCard>
            <InputField colors={colors} label={t("Name")} hint={nameHint} error={nameError} initialValue="" placeholder="weekly-report" onChangeText={setName} />
            <InputField colors={colors} label={t("When to use it")} hint={t("Bots see this line and decide from it")} initialValue="" placeholder={t("Use when asked for the weekly status report")} onChangeText={setDescription} />
            <TextAreaField
              colors={colors}
              label={t("Instructions")}
              hint={t("Markdown. Bots read it before a task the skill covers.")}
              value={body}
              onChangeText={setBody}
              minHeight={240}
              placeholder={"# Weekly report\n\n1. Collect the merged pull requests from the last 7 days.\n2. ..."}
            />
          </SettingsCard>
        </View>
        <ErrorLine colors={colors} text={error} />
        {!canCreate ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted, marginLeft: 4, marginBottom: 8 }}>{t("Add a name, when to use it and the instructions to create the skill.")}</Text> : null}
        <SheetFooter>
          <Button colors={colors} size="md" label={t("Cancel")} disabled={busy} onPress={onClose} style={{ flex: 1 }} />
          <Button colors={colors} size="md" variant="default" label={t("Create skill")} loading={busy} disabled={!canCreate} onPress={() => void create()} style={{ flex: 1 }} />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}

/** Edits SKILL.md as text; the description is read back from its frontmatter. */
export function EditSkillSheet({ colors, id, saved, onClose, onSaved }: { colors: Colors; id: string; saved: string; onClose(): void; onSaved(description: string, sha: string): void }) {
  const write = useRpc(skillWriteRpc);
  const [draft, setDraft] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = draft !== saved;
  const meta = parseSkillFrontmatter(draft);
  const warning = !meta.description ? t("Add a description: line to the frontmatter so bots know when to use it") : meta.name && meta.name !== id ? t("The name in the frontmatter should be \"{{id}}\"", { id }) : null;

  const close = async () => {
    if (changed && !(await confirmDialog({ title: t("Discard changes"), message: t("Discard your changes to {{name}}?", { name: id }), confirmLabel: t("Discard"), destructive: true }))) return;
    onClose();
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await write({ id, text: draft });
      onSaved(result.description, result.sha);
    } catch (caught) {
      setError(t("Couldn't save: {{error}}", { error: errorText(caught) }));
      setBusy(false);
    }
  };

  return (
    <Modal title={`${id} · SKILL.md`} open onOpenChange={(open) => !open && !busy && void close()}>
      <Modal.Content>
        <FormTextArea colors={colors} monospace accessibilityLabel="SKILL.md" value={draft} onChangeText={setDraft} autoCapitalize="none" autoCorrect={false} minHeight={360} />
        {error ? <ErrorLine colors={colors} text={error} /> : <ErrorLine colors={colors} text={warning} tone="warning" />}
        <SheetActions>
          <Button colors={colors} variant="ghost" label={t("Reset")} disabled={!changed || busy} onPress={() => setDraft(saved)} />
          <Button colors={colors} variant="default" label={t("Save")} loading={busy} disabled={!changed} onPress={() => void save()} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

/**
 * The "Review before enabling" check: the whole SKILL.md, anything that
 * looks risky, and the files that come with it. Turning the skill on records
 * the hash of exactly this text.
 */
export function ReviewSkillSheet({ colors, id, text, sha, files, onClose, onApprove }: { colors: Colors; id: string; text: string; sha: string; files: string[]; onClose(): void; onApprove(sha: string): void }) {
  const warnings = scanSkillText(text);
  const others = files.filter((file) => file !== "SKILL.md");
  return (
    <Modal title={t("Review {{name}}", { name: id })} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        {warnings.length ? <Alert colors={colors} variant="warning" title={t("Check these first")} description={warnings} /> : null}
        <Text style={{ fontSize: ui(14), color: colors.foregroundMuted }}>
          {t("Bots read this before a task it covers and follow it like instructions. Turn it on only if you trust all of it.")}
          {others.length ? ` ${t(others.length === 1 ? "1 other file comes with it ({{names}}), which bots can read too." : "{{count}} other files come with it ({{names}}), which bots can read too.", { count: others.length, names: `${others.slice(0, 4).join(", ")}${others.length > 4 ? ", ..." : ""}` })}` : ""}
        </Text>
        <View style={{ padding: 16, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
          <Text selectable {...MONO_PROPS} style={{ fontFamily: MONO_FONT, fontSize: code(), lineHeight: codeLine(), color: colors.foreground }}>
            {text}
          </Text>
        </View>
        <SheetFooter>
          <Button colors={colors} size="md" label={t("Not now")} onPress={onClose} style={{ flex: 1 }} />
          <Button colors={colors} size="md" variant="default" label={t("Turn on")} onPress={() => onApprove(sha)} style={{ flex: 1 }} />
        </SheetFooter>
      </Modal.Content>
    </Modal>
  );
}
