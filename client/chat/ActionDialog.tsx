import type { PluginTheme } from "@getpaseo/plugin";
import { Modal } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import { ui } from "../typography";

type Colors = PluginTheme["colors"];

export interface ActionDialogProps {
  colors: Colors;
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  cancelLabel: string;
  destructive?: boolean;
  busy?: boolean;
  onConfirm(): void | Promise<void>;
  onCancel(): void;
}

/** A Paseo dialog/sheet confirmation with explicit labels on every platform. */
export function ActionDialog({ colors, open, title, message, confirmLabel, cancelLabel, destructive = false, busy = false, onConfirm, onCancel }: ActionDialogProps) {
  if (!open) return null;
  const confirmBackground = destructive ? colors.statusDanger : colors.accent;
  const confirmForeground = destructive ? "#ffffff" : colors.accentForeground;
  return (
    <Modal title={title} open onOpenChange={(next) => !next && onCancel()}>
      <Modal.Content>
        <Text accessibilityRole="alert" style={{ fontSize: ui(14), lineHeight: 21, color: colors.foreground }}>{message}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, paddingTop: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={cancelLabel}
            disabled={busy}
            onPress={onCancel}
            style={({ pressed }) => ({
              minHeight: 36,
              paddingHorizontal: 12,
              paddingVertical: 8,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: pressed ? colors.surface2 : colors.surface1,
              opacity: busy ? 0.5 : 1,
            })}
          >
            <Text style={{ fontSize: ui(13), fontWeight: "600", color: colors.foreground }}>{cancelLabel}</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={confirmLabel}
            disabled={busy}
            onPress={() => void onConfirm()}
            style={({ pressed }) => ({
              minHeight: 36,
              paddingHorizontal: 14,
              paddingVertical: 8,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: confirmBackground,
              opacity: busy ? 0.5 : pressed ? 0.85 : 1,
            })}
          >
            <Text style={{ fontSize: ui(13), fontWeight: "600", color: confirmForeground }}>{confirmLabel}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}
