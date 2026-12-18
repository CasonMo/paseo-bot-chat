import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { t } from "../i18n";
import { useHover } from "../native";
import { measureAnchor, useMenu, type MenuEntry } from "../ui/Menu";
import { tooltip } from "../ui/Tooltip";
import { afterMenuDismiss, canAttachFiles, pickFileHandles, type FileHandle } from "../web";

interface AttachmentButtonProps {
  colors: PluginTheme["colors"];
  compact: boolean;
  disabled: boolean;
  onFiles(files: readonly FileHandle[]): Promise<void>;
  draftCurrent?: () => boolean;
  onPasteText?: () => void;
}

export function AttachmentButton({ colors, compact, disabled, onFiles, draftCurrent, onPasteText }: AttachmentButtonProps) {
  const menu = useMenu();
  const toast = useToast();
  const anchorRef = useRef<View>(null);
  const picking = useRef(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const { hovered, hoverProps } = useHover();
  const touch = compact || Platform.OS !== "web";
  const size = touch ? 44 : 32;
  const label = t("Add attachment");
  const unavailable = disabled || busy;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const pick = async (accept?: string) => {
    try {
      if (!mounted.current) return;
      const changed = t("The chat changed while choosing files. Add the attachment to the open thread.");
      if (draftCurrent && !draftCurrent()) return toast.error(changed);
      if (!canAttachFiles()) {
        toast.error(t("This version of Paseo can't select attachments. Use the desktop or web app."));
        return;
      }
      const files = await pickFileHandles({ accept });
      if (!files.length) return;
      if (!mounted.current || (draftCurrent && !draftCurrent())) {
        toast.error(changed);
        return;
      }
      await onFiles(files);
    } catch (error) {
      const reason = error instanceof Error ? t(error.message) : t("Failed to upload file");
      toast.error(t("Couldn't add attachment: {{error}}", { error: reason }));
    } finally {
      picking.current = false;
      if (mounted.current) setBusy(false);
    }
  };

  const choose = (accept?: string) => {
    if (picking.current || !mounted.current) return;
    // Lock before iOS starts dismissing the sheet, even if the picker cancels immediately.
    picking.current = true;
    setBusy(true);
    afterMenuDismiss(() => void pick(accept));
  };

  const open = async () => {
    if (picking.current || disabled) return;
    // Compact menus are sheets and do not need a measured popover anchor.
    const anchor = compact ? { x: 0, y: 0, width: 0, height: 0 } : await measureAnchor(anchorRef);
    if (!anchor || !mounted.current) return;
    const entries: MenuEntry[] = [
      { label: t("Add image"), icon: "Image", onSelect: () => choose("image/*") },
      { label: t("Upload file"), icon: "Paperclip", onSelect: () => choose() },
    ];
    if (onPasteText) entries.push({ label: t("Paste text"), icon: "ClipboardPaste", onSelect: onPasteText });
    menu.open({ anchor, align: "start", width: 220, title: label, entries });
  };

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: unavailable, busy }}
      {...tooltip(label)}
      {...hoverProps}
      disabled={unavailable}
      onPress={() => void open()}
      style={({ pressed }) => ({
        width: size, height: size, borderRadius: size / 2, alignItems: "center", justifyContent: "center",
        backgroundColor: hovered || pressed ? colors.surface2 : "transparent", opacity: unavailable ? 0.5 : 1,
      })}
    >
      <View ref={anchorRef} collapsable={false} style={{ width: touch ? 36 : 28, height: touch ? 36 : 28, alignItems: "center", justifyContent: "center" }}>
        <Icon name="Plus" size={touch ? 20 : 16} color={touch || hovered ? colors.foreground : colors.foregroundMuted} />
      </View>
    </Pressable>
  );
}
