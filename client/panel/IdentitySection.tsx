import { Modal, SettingsAction, SettingsCard, SettingsInput, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { randomSeed } from "../../shared/random";
import type { Bot, BotAvatar, BotVoice } from "../../shared/bot";
import { Avatar } from "../Avatar";
import type { PanelProps } from "./BotPanel";
import { errorText, nativeTokens } from "../native";
import { canSpeak, speak, useVoices } from "../speech";
import { canPickImages } from "../web";
import { ui } from "../typography";
import { Button, DrillRow, InputField, SheetActions, TextAreaField } from "./controls";
import { ColourRow, pickPicture, PictureSource } from "./picture";
import { t } from "../i18n";

const DESCRIPTION_MAX = 4000;

export function IdentitySection({ colors, bot, onPatch }: PanelProps) {
  const avatar = useRef(bot.avatar);
  avatar.current = bot.avatar;
  const setAvatar = (patch: Partial<BotAvatar>) => {
    avatar.current = { ...avatar.current, ...patch };
    onPatch({ avatar: avatar.current });
  };
  const [sheet, setSheet] = useState(false);
  const [nameEmpty, setNameEmpty] = useState(!bot.name.trim());
  const [nameBlurred, setNameBlurred] = useState(false);
  const length = bot.description.length;
  const initial = useRef(JSON.stringify(bot));
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    const current = JSON.stringify(bot);
    if (current === initial.current) return;
    initial.current = current;
    setSaved(true);
    const timer = setTimeout(() => setSaved(false), 1500);
    return () => clearTimeout(timer);
  }, [bot]);

  return (
    <View style={{ gap: 14 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14, padding: 14, borderRadius: 16, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={t("Change bot picture")} onPress={() => setSheet(true)}>
          <Avatar avatar={bot.avatar} size={64} pictureFrame={{ imageSize: 60, backgroundColor: colors.surface0, borderColor: colors.accent }} />
        </Pressable>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Text style={{ fontSize: ui(20), fontWeight: "600", letterSpacing: -0.3, color: colors.foreground }}>{t("Identity")}</Text>
          <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("The name, face and voice your bot shows up with.")}</Text>
        </View>
        {saved ? <Text style={{ fontSize: ui(12), color: colors.foregroundMuted }}>{t("Saved")}</Text> : null}
      </View>
      <SettingsSection title={t("Avatar")}>
        <SettingsCard>
          <DrillRow colors={colors} label={t("Picture")} hint={pictureHint(bot)} hintLines={2} trailing={<Avatar avatar={bot.avatar} size={40} />} onPress={() => setSheet(true)} />
        </SettingsCard>
      </SettingsSection>
      {sheet ? <AvatarEditor colors={colors} bot={bot} setAvatar={setAvatar} onClose={() => setSheet(false)} /> : null}
      <SettingsSection title={t("Profile")}>
        <SettingsCard>
          <InputField colors={colors}
            label={t("Name")}
            error={nameEmpty && nameBlurred ? t("Give the bot a name") : null}
            initialValue={bot.name}
            placeholder={t("Email Manager")}
            onBlur={() => setNameBlurred(true)}
            onChangeText={(name) => {
              setNameEmpty(!name.trim());
              onPatch({ name: name.replace(/\n/g, " ").slice(0, 100) });
            }}
          />
          <InputField colors={colors}
            label={t("Title")}
            hint={t("One line: what the bot does")}
            initialValue={bot.title}
            placeholder={t("Describe what your bot does")}
            onChangeText={(title) => onPatch({ title: title.replace(/\n/g, " ").slice(0, 200) })}
          />
          <TextAreaField
            colors={colors}
            label={t("Blurb")}
            hint={t("Who the bot is. Shown in the bot list and given to the agent.")}
            error={length >= DESCRIPTION_MAX ? t("At the {{count}} character limit", { count: DESCRIPTION_MAX }) : null}
            defaultValue={bot.description}
            maxLength={DESCRIPTION_MAX}
            onChangeText={(description) => onPatch({ description: description.slice(0, DESCRIPTION_MAX) })}
            placeholder={t("Triages my inbox every morning and drafts replies in my voice.")}
          />
        </SettingsCard>
      </SettingsSection>
      {canSpeak ? <VoiceSection bot={bot} onPatch={onPatch} /> : null}
    </View>
  );
}

function pictureHint(bot: Bot): string {
  if (bot.avatar.imageUrl?.startsWith("data:")) return t("Your picture");
  return bot.avatar.imageUrl ? t("The image from its URL") : t("3D robot generated from the seed");
}

/** Everything about the picture: the face, its colour and shape, or a picture of your own. */
function AvatarEditor({ colors, bot, setAvatar, onClose }: { colors: PanelProps["colors"]; bot: Bot; setAvatar(patch: Partial<BotAvatar>): void; onClose(): void }) {
  const toast = useToast();
  const [uploading, setUploading] = useState(false);
  const uploadLock = useRef(false), mounted = useRef(true);
  const latestSetAvatar = useRef(setAvatar);
  latestSetAvatar.current = setAvatar;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const upload = async () => {
    if (uploadLock.current) return;
    uploadLock.current = true;
    setUploading(true);
    try { const imageUrl = await pickPicture(); if (imageUrl && mounted.current) latestSetAvatar.current({ imageUrl }); }
    catch (error) { if (mounted.current) toast.error(errorText(error)); }
    finally { uploadLock.current = false; if (mounted.current) setUploading(false); }
  };
  return (
    <Modal title={t("Avatar")} open onOpenChange={(open) => !open && onClose()}>
      <Modal.Content>
        <SettingsCard>
          <SettingsRow label={t("Picture")} hint={pictureHint(bot)}>
            <Avatar avatar={bot.avatar} size={56} dark={nativeTokens(colors).dark} />
          </SettingsRow>
          <SettingsAction label={t("New face")} hint={t("Draws a different one")} actionLabel={t("Reroll")} onPress={() => setAvatar({ seed: randomSeed(), imageUrl: null })} />
          {canPickImages() ? <SettingsAction label={t("Upload a picture")} hint={t("Cropped to a square")} actionLabel={uploading ? t("Loading…") : t("Upload")} disabled={uploading} onPress={() => void upload()} /> : null}
          {!bot.avatar.imageUrl ? <>
            <ColourRow colors={colors} value={bot.avatar.palette} onChange={(palette) => setAvatar({ palette })} />
            <AvatarSeed seed={bot.avatar.seed} onChange={(seed) => setAvatar({ seed })} />
          </> : null}
          <SettingsSelect
            label={t("Shape")}
            hint={t("Applies to custom pictures and pinned chat icons")}
            value={bot.avatar.shape}
            options={[
              { label: t("Circle"), value: "circle" },
              { label: t("Rounded"), value: "rounded" },
              { label: t("Square"), value: "square" },
            ]}
            onValueChange={(shape) => setAvatar({ shape })}
          />
          <PictureSource colors={colors} imageUrl={bot.avatar.imageUrl} hint={t("Optional. Replaces the built-in avatar")} placeholder="https://example.com/avatar.png" onChange={(imageUrl) => setAvatar({ imageUrl })} />
        </SettingsCard>
        <SheetActions>
          <Button colors={colors} variant="default" label={t("Done")} onPress={onClose} />
        </SheetActions>
      </Modal.Content>
    </Modal>
  );
}

function AvatarSeed({ seed, onChange }: { seed: string; onChange(seed: string): void }) {
  const input = useRef<SettingsInputHandle>(null);
  useEffect(() => { if (input.current?.getText() !== seed) input.current?.replaceText(seed); }, [seed]);
  return <SettingsInput ref={input} label={t("Seed")} hint={t("The same seed and style always draw the same avatar")} initialValue={seed} onChangeText={(text) => {
    const next = text.slice(0, 200);
    if (next !== text) input.current?.replaceText(next);
    onChange(next);
  }} />;
}

/** The device voice a bot's replies are read in, and whether finished replies are read out. */
function VoiceSection({ bot, onPatch }: Pick<PanelProps, "bot" | "onPatch">) {
  const voices = useVoices();
  const setVoice = (patch: Partial<BotVoice>) => onPatch({ voice: { ...bot.voice, ...patch } });
  const missing = bot.voice.name !== null && voices.length > 0 && !voices.some((voice) => voice.name === bot.voice.name);
  return (
    <SettingsSection title={t("Voice")} info={t("Replies are read with this computer's voices. Voices differ between devices; a missing one reads with the default.")}>
      <SettingsCard>
        <SettingsSelect
          label={t("Voice")}
          hint={missing ? `${bot.voice.name} isn't on this device` : undefined}
          value={bot.voice.name ?? ""}
          options={[{ label: t("Default"), value: "" }, ...voices.map((voice) => ({ label: voice.name.includes("(") ? voice.name : `${voice.name} (${voice.lang})`, value: voice.name }))]}
          onValueChange={(name) => setVoice({ name: name || null })}
        />
        <SettingsAction label={t("Hear it")} hint={t("Reads a sentence in this voice")} actionLabel={t("Play")} onPress={() => speak(`voice-test:${bot.id}`, t("Hi, I'm {{name}}.", { name: bot.name || t("your bot") }), bot.voice.name)} />
        <SettingsSwitch label={t("Read replies aloud")} hint={t("Reads each reply as it finishes, while its chat is open")} value={bot.voice.readReplies} onValueChange={(readReplies) => setVoice({ readReplies })} />
      </SettingsCard>
    </SettingsSection>
  );
}
