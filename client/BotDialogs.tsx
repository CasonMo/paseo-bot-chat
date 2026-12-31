import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, Icon, Modal, SettingsAction, SettingsCard, SettingsSection, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Bot, BotAvatar, BotDefaults, Preset } from "../shared/bot";
import { exportBotRpc } from "../shared/rpc";
import { BOT_TEMPLATES, type BotTemplate } from "../shared/templates";
import { Avatar } from "./Avatar";
import { BotTeamMark } from "./Brand";
import { NewBotDefaults } from "./NewBotDefaults";
import type { LocalHost } from "./data";
import { errorText, MONO_FONT, MONO_PROPS, nativeTokens, placeholderColor, useHover } from "./native";
import { Button, FormTextArea, SectionLink, SheetActions } from "./panel/controls";
import type { MenuEntry } from "./ui/Menu";
import { code, codeLine, ui } from "./typography";
import { t } from "./i18n";

type Colors = PluginTheme["colors"];

// ------------------------------------------------------------------ new bot

export function NewBotDialog({
  colors,
  presets,
  defaults,
  localHost,
  onDefaultsChange,
  onDeletePreset,
  onClose,
  onCreate,
  onImport,
}: {
  colors: Colors;
  presets: readonly Preset[];
  defaults: BotDefaults;
  localHost: LocalHost;
  onDefaultsChange(patch: Partial<BotDefaults>): void;
  onDeletePreset(preset: Preset): Promise<void>;
  onClose(): void;
  onCreate(start: { template?: BotTemplate; preset?: Preset } | undefined, defaults: BotDefaults): void;
  onImport(json: string): Promise<void>;
}) {
  const [json, setJson] = useState("");
  const [importing, setImporting] = useState(false);
  const [editingDefaults, setEditingDefaults] = useState(false);
  const [managingPresets, setManagingPresets] = useState(false);
  const [pendingPreset, setPendingPreset] = useState<string | null>(null);
  const [draftDefaults, setDraftDefaults] = useState(defaults);
  const [step, setStep] = useState<"pick" | "confirm">("pick");
  const [start, setStart] = useState<{ template?: BotTemplate; preset?: Preset }>({});
  const begin = (value: { template?: BotTemplate; preset?: Preset }) => {
    setStart(value);
    setStep("confirm");
  };
  const defaultsRef = useRef(defaults);
  const toast = useToast();
  if (step === "confirm") {
    const template = start.template;
    const preset = start.preset;
    const title = template ? t(template.title) : preset?.name ?? t("Blank bot");
    const description = template ? t(template.description) : preset?.title ?? preset?.description ?? t("Start from an empty bot and configure everything yourself.");
    const createTemplate = template ? { ...template, name: t(template.name), title: t(template.title), description: t(template.description), soul: t(template.soul) } : undefined;
    const avatar = preset?.avatar ?? (template ? { seed: template.avatarSeed } : null);
    return (
      <Modal title={t("New bot")} open onOpenChange={(open) => !open && onClose()}>
        <Modal.Content>
          <View style={{ alignItems: "center", gap: 10, paddingVertical: 18 }}>
            <BotTeamMark colors={colors} size={44} />
            <Text style={{ fontSize: ui(20), fontWeight: "600", color: colors.foreground }}>{title}</Text>
            <Text style={{ fontSize: ui(13), color: colors.foregroundMuted, textAlign: "center", maxWidth: 380 }}>{description}</Text>
            {avatar ? <Avatar avatar={avatar} size={56} dark={nativeTokens(colors).dark} /> : null}
          </View>
          <SettingsSection title={t("Starts with")}>
            <SettingsCard>
              <View style={{ padding: 16, gap: 8 }}>
                <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Provider and model come from your new-bot defaults; you can change everything after creation.")}</Text>
                <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap" }}>
                  <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: colors.surface2 }}>
                    <Text style={{ fontSize: ui(11), color: colors.foreground }}>{defaultsRef.current.model ?? t("Provider default")}</Text>
                  </View>
                  <View style={{ paddingHorizontal: 8, paddingVertical: 3, borderRadius: 999, backgroundColor: colors.surface2 }}>
                    <Text style={{ fontSize: ui(11), color: colors.foreground }}>{defaultsRef.current.modeId ?? t("Default permissions")}</Text>
                  </View>
                </View>
              </View>
            </SettingsCard>
          </SettingsSection>
          <SheetActions>
            <Button colors={colors} variant="ghost" label={t("Back")} onPress={() => setStep("pick")} />
            <Button colors={colors} variant="default" label={t("Create bot")} icon="Sparkles" onPress={() => onCreate(createTemplate || preset ? { template: createTemplate, preset } : undefined, defaultsRef.current)} />
          </SheetActions>
        </Modal.Content>
      </Modal>
    );
  }
  return (
    <Modal title={t("New bot")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <SettingsSection title={t("Start from")}>
          <SettingsCard>
            <StartRow colors={colors} label={t("Blank bot")} hint={t("Set everything up yourself in the settings panel.")} onPress={() => begin({})} />
            {BOT_TEMPLATES.map((template) => (
              <StartRow key={template.id} colors={colors} label={t(template.title)} hint={t(template.description)} avatar={{ seed: template.avatarSeed }} onPress={() => begin({ template })} />
            ))}
          </SettingsCard>
        </SettingsSection>
        {presets.length ? (
          <SettingsSection title={t("Your presets")} info={t("Bots you saved as presets from their menu. Deleting a preset leaves bots made from it unchanged.")} trailing={<SectionLink colors={colors} label={managingPresets ? t("Done") : t("Manage")} icon={managingPresets ? "Check" : "Pencil"} onPress={() => setManagingPresets(!managingPresets)} />}>
            <SettingsCard>
              {presets.map((preset) => (
                managingPresets ? <SettingsAction key={preset.id} label={preset.name} hint={preset.title || preset.description} actionLabel={pendingPreset === preset.id ? t("Deleting…") : t("Delete")} disabled={pendingPreset !== null} onPress={() => {
                  if (pendingPreset) return;
                  setPendingPreset(preset.id);
                  void onDeletePreset(preset).catch((error: unknown) => toast.error(errorText(error))).finally(() => setPendingPreset(null));
                }} /> : <StartRow key={preset.id} colors={colors} label={preset.name} hint={preset.title || preset.description} avatar={preset.avatar} onPress={() => begin({ preset })} />
              ))}
            </SettingsCard>
          </SettingsSection>
        ) : null}
        {editingDefaults ? <NewBotDefaults colors={colors} localHost={localHost} defaults={draftDefaults} trailing={<SectionLink colors={colors} label={t("Done")} icon="Check" onPress={() => setEditingDefaults(false)} />} onChange={(patch) => {
          defaultsRef.current = { ...defaultsRef.current, ...patch };
          setDraftDefaults(defaultsRef.current);
          onDefaultsChange(patch);
        }} /> : <SettingsCard><SettingsAction label={t("Defaults for new bots")} hint={t("Provider, model and permissions for new bots")} actionLabel={t("Configure")} onPress={() => setEditingDefaults(true)} /></SettingsCard>}
        <SettingsSection title={t("Import")} info={t("Paste a bot or team file from paseo-bot-chat. Routines arrive paused, skills need a review and secrets must be filled in again.")}>
          <FormTextArea
            colors={colors}
            monospace
            accessibilityLabel={t("Bot or team file")}
            value={json}
            onChangeText={setJson}
            autoCapitalize="none"
            autoCorrect={false}
            minHeight={120}
            placeholder='{"format": "paseo-bot-chat", …}'
          />
          <SheetActions>
            <Button
              colors={colors}
              variant="default"
              label={importing ? t("Importing...") : t("Import")}
              loading={importing}
              disabled={!json.trim()}
              onPress={() => {
                setImporting(true);
                void onImport(json)
                  .catch((error: unknown) => toast.error(errorText(error)))
                  .finally(() => setImporting(false));
              }}
            />
          </SheetActions>
        </SettingsSection>
      </Modal.Content>
    </Modal>
  );
}

/** A whole-row pressable settings row (settings card geometry: 16 padding, 14/12 text). */
function StartRow({ colors, label, hint, avatar, onPress }: { colors: Colors; label: string; hint: string; avatar?: Partial<BotAvatar> & { seed: string }; onPress(): void }) {
  const { hovered, hoverProps } = useHover();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={t("Create {{name}}", { name: label })}
      accessibilityHint={hint}
      onPress={onPress}
      {...hoverProps}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingVertical: 16,
        paddingHorizontal: 16,
        backgroundColor: pressed || hovered ? colors.surface2 : "transparent",
      })}
    >
      {avatar ? (
        <Avatar avatar={avatar} size={28} dark={nativeTokens(colors).dark} />
      ) : (
        <View style={{ width: 28, height: 28, borderRadius: 14, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2 }}>
          <Icon name="Plus" size={14} color={colors.foregroundMuted} />
        </View>
      )}
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ fontSize: ui(14), color: colors.foreground }}>
          {label}
        </Text>
        {hint ? (
          <Text numberOfLines={2} style={{ marginTop: 4, fontSize: ui(12), color: colors.foregroundMuted }}>
            {hint}
          </Text>
        ) : null}
      </View>
      <Icon name="ChevronRight" size={14} color={hovered ? colors.foreground : colors.foregroundMuted} />
    </Pressable>
  );
}

// ------------------------------------------------------------------ rename

interface RenameDialogProps {
  colors: Colors;
  title: string;
  initialValue: string;
  placeholder?: string;
  submitLabel?: string;
  onClose(): void;
  onSubmit(value: string): Promise<void> | void;
}

/**
 * Paseo's AdaptiveRenameModal (components/rename-modal.tsx): the current name selected
 * in one input, the error inline, Cancel and Rename side by side. It stays open on errors.
 */
export function RenameDialog({ colors, title, initialValue, placeholder, submitLabel = t("Rename"), onClose, onSubmit }: RenameDialogProps) {
  const [draft, setDraft] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const invalid = !draft.trim();
  const submitDisabled = pending || draft === initialValue || invalid;

  const submit = async () => {
    if (pending || draft === initialValue) return;
    if (invalid) {
      setError(t("Name is required"));
      return;
    }
    try {
      setPending(true);
      await onSubmit(draft.trim());
      setPending(false);
      onClose();
    } catch (err) {
      setPending(false);
      setError(err instanceof Error && err.message ? err.message : t("Unable to save"));
    }
  };
  const cancel = () => {
    if (!pending) onClose();
  };

  return (
    <Modal title={title} open onOpenChange={(open) => !open && cancel()}>
      <Modal.Content>
        <View style={{ gap: 12, paddingBottom: 8 }}>
          <TextInput
            accessibilityLabel={title}
            defaultValue={initialValue}
            onChangeText={(value) => {
              setDraft(value);
              setError(null);
            }}
            placeholder={placeholder}
            placeholderTextColor={placeholderColor(colors)}
            autoFocus
            selectTextOnFocus
            autoCapitalize="none"
            autoCorrect={false}
            editable={!pending}
            returnKeyType="done"
            onSubmitEditing={() => void submit()}
            style={{
              backgroundColor: colors.surface0,
              color: colors.foreground,
              paddingVertical: 12,
              paddingHorizontal: 12,
              borderRadius: 6,
              borderWidth: 1,
              borderColor: colors.border,
              fontSize: ui(14),
            }}
          />
          {error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: ui(14) }}>{error}</Text> : null}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <DialogButton colors={colors} label={t("Cancel")} disabled={pending} onPress={cancel} />
            <DialogButton colors={colors} label={pending ? t("Saving...") : submitLabel} primary disabled={submitDisabled} onPress={() => void submit()} />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}

/** Paseo's Button size="sm": secondary (surface3) or default (accent). */
function DialogButton({ colors, label, primary, disabled, onPress }: { colors: Colors; label: string; primary?: boolean; disabled?: boolean; onPress(): void }) {
  const fill = primary ? colors.accent : nativeTokens(colors).surface3;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flex: 1,
        minHeight: 32,
        paddingHorizontal: 12,
        borderRadius: 12,
        borderWidth: 1,
        borderColor: fill,
        backgroundColor: fill,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
      })}
    >
      <Text style={{ fontSize: ui(14), color: primary ? colors.accentForeground : colors.foreground }}>{label}</Text>
    </Pressable>
  );
}

// ------------------------------------------------------------------ menus

export interface BotMenuActions {
  bot: Bot;
  /** Set when the host exposes navigation and the bot's workspace is known. */
  onOpenInPaseo?: () => void;
  onOpenSettings(): void;
  onTogglePin(): void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onRename(): void;
  onDuplicate(): Promise<void>;
  onExport(): void;
  onCopyId(): void;
  onSaveAsPreset(): void;
  onToggleArchive(): void;
  onDelete(): Promise<void>;
}

/** The bot menu, after Paseo's project menu (sidebar-workspace-list.tsx ProjectMenuItems). */
export function botMenuEntries(actions: BotMenuActions): MenuEntry[] {
  const { bot } = actions;
  const entries: MenuEntry[] = [{ label: t("Open bot settings"), icon: "SlidersHorizontal", onSelect: actions.onOpenSettings }];
  if (actions.onOpenInPaseo) entries.push({ label: t("Open in Paseo"), icon: "ArrowUpRight", onSelect: actions.onOpenInPaseo });
  entries.push({ label: bot.pinned ? t("Unpin") : t("Pin to top"), icon: bot.pinned ? "PinOff" : "Pin", onSelect: actions.onTogglePin });
  if (actions.onMoveUp || actions.onMoveDown) {
    entries.push({ label: t("Move up"), icon: "ArrowUp", disabled: !actions.onMoveUp, onSelect: () => actions.onMoveUp?.() });
    entries.push({ label: t("Move down"), icon: "ArrowDown", disabled: !actions.onMoveDown, onSelect: () => actions.onMoveDown?.() });
  }
  entries.push(
    { label: t("Rename bot"), icon: "PencilLine", onSelect: actions.onRename },
    { label: t("Duplicate"), icon: "CopyPlus", pendingLabel: t("Duplicating..."), onSelect: actions.onDuplicate },
    { label: t("Save as preset"), icon: "BookmarkPlus", onSelect: actions.onSaveAsPreset },
    { label: t("Export"), icon: "ArrowUpFromLine", onSelect: actions.onExport },
    { label: t("Copy bot ID"), icon: "Fingerprint", onSelect: actions.onCopyId },
  );
  entries.push({ kind: "separator" });
  if (bot.isAdmin) entries.push({ label: t("Global admin cannot be deleted"), icon: "ShieldCheck", disabled: true, onSelect: () => {} });
  else entries.push(
    { label: bot.archived ? t("Unarchive bot") : t("Archive bot"), icon: bot.archived ? "ArchiveRestore" : "Archive", onSelect: actions.onToggleArchive },
    { label: t("Delete bot"), icon: "Trash2", destructive: true, pendingLabel: t("Deleting..."), onSelect: actions.onDelete },
  );
  return entries;
}

export interface ChatMenuActions {
  pinned: boolean;
  onCopyPath(): void;
  onCopyId(): void;
  onCopyTranscript(): Promise<void>;
  onTogglePin(): void;
  /** Present in manual order; undefined at an edge. `null` hides the pair (pinned chats, activity order). */
  move: { up?: () => void; down?: () => void } | null;
  onOpenInPaseo?: () => void;
  onArchive(): Promise<void>;
}

/** The chat menu, after Paseo's workspace menu (sidebar/sidebar-workspace-menu.tsx). */
export function chatMenuEntries(actions: ChatMenuActions): MenuEntry[] {
  const entries: MenuEntry[] = [
    { label: t("Copy path"), icon: "FolderOpen", onSelect: actions.onCopyPath },
    { label: t("Copy chat ID"), icon: "Fingerprint", onSelect: actions.onCopyId },
    { label: t("Copy transcript"), icon: "ScrollText", pendingLabel: t("Copying..."), onSelect: actions.onCopyTranscript },
    { label: actions.pinned ? t("Unpin") : t("Pin to top"), icon: actions.pinned ? "PinOff" : "Pin", onSelect: actions.onTogglePin },
  ];
  if (actions.move) {
    entries.push({ label: t("Move up"), icon: "ArrowUp", disabled: !actions.move.up, onSelect: () => actions.move?.up?.() });
    entries.push({ label: t("Move down"), icon: "ArrowDown", disabled: !actions.move.down, onSelect: () => actions.move?.down?.() });
  }
  if (actions.onOpenInPaseo) entries.push({ label: t("Open in Paseo"), icon: "ArrowUpRight", onSelect: actions.onOpenInPaseo });
  entries.push({ label: t("Archive"), icon: "Archive", pendingLabel: t("Archiving..."), onSelect: actions.onArchive });
  return entries;
}

// ------------------------------------------------------------------ export

export function ExportDialog({ colors, bot, onClose }: { colors: Colors; bot: Bot; onClose(): void }) {
  const exportBot = useRpc(exportBotRpc);
  const toast = useToast();
  const [includeMemory, setIncludeMemory] = useState(false);
  const [json, setJson] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setJson(null);
    setError(null);
    exportBot({ bot, includeMemory })
      .then((result) => !cancelled && setJson(result.json))
      .catch((failure: unknown) => { if (!cancelled) setError(errorText(failure)); });
    return () => {
      cancelled = true;
    };
    // The bot is a snapshot for this dialog; rebuild only when the memory choice changes.
  }, [includeMemory, attempt]);
  return (
    <Modal title={t("Export {{name}}", { name: bot.name })} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <SettingsCard>
          <SettingsSwitch
            label={t("Include memory")}
            hint={t("MEMORY.md and topic files. Leave off when sharing with someone else.")}
            value={includeMemory}
            onValueChange={setIncludeMemory}
          />
          <SettingsAction
            label={t("Copy the bot file")}
            hint={json ? t("{{size}} KB · host, folder, tool grants, secrets and chats aren't included.", { size: (json.length / 1000).toFixed(1) }) : error ? t("Couldn't build the bot file.") : t("Building...")}
            actionLabel={t("Copy")}
            disabled={!json}
            onPress={() => void copyText(json!).then(() => toast.show(t("Bot file copied"), { variant: "success" }))}
          />
          {error ? <SettingsAction label={t("Export")} hint={error} actionLabel={t("Retry")} onPress={() => setAttempt((value) => value + 1)} /> : null}
        </SettingsCard>
        <Text {...MONO_PROPS} selectable numberOfLines={16} style={{ fontFamily: MONO_FONT, fontSize: code(), lineHeight: codeLine(), color: colors.foregroundMuted }}>
          {json ?? ""}
        </Text>
      </Modal.Content>
    </Modal>
  );
}
