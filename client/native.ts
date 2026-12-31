// Values mirror Paseo's own app styles (packages/app/src/styles/theme.ts and the
// sidebar, agent-stream and composer components) so the Bots surface reads as native.
import { useState } from "react";
import { Alert, Platform } from "react-native";
import { confirmOnWeb } from "./web";

export { nativeTokens, placeholderColor, withAlpha, type NativeTokens } from "./paseo-colors";

/** Paseo's code font stacks (styles/theme.ts DEFAULT_MONO_FONT_STACK and native defaults). */
export const MONO_FONT = Platform.select({
  web: "SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', 'Courier New', monospace",
  ios: "ui-monospace",
  default: "monospace",
});

/**
 * Spread onto monospace <Text>. On web Paseo forces its UI font onto every
 * element except those marked `data-pmono` (appearance/apply-root-font.web.ts),
 * so code text must carry the marker to keep its monospace font.
 */
export const MONO_PROPS = (Platform.OS === "web" ? { dataSet: { pmono: "" } } : {}) as object;

/** Paseo's stream and composer column width. */
export const CONTENT_MAX_WIDTH = 820;

/** Pressable hover tracking (web/desktop); stays false on touch devices. */
export function useHover() {
  const [hovered, setHovered] = useState(false);
  return { hovered, hoverProps: { onHoverIn: () => setHovered(true), onHoverOut: () => setHovered(false) } };
}

/** A thrown error as one readable line: without Paseo's RPC wrapper ("Request failed: … requestType=… code=…") or a trailing period. */
export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/^Request failed:\s*/, "")
    .replace(/\s+requestType=\S+(\s+code=\S+)?\s*$/, "")
    .trim()
    .replace(/\.$/, "");
}

// ---------------------------------------------------------------- confirm

export interface ConfirmInput {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

/** Paseo's confirmDialog (utils/confirm-dialog.ts): Alert on phones, the Electron dialog on desktop, confirm() on web. */
export async function confirmDialog(input: ConfirmInput): Promise<boolean> {
  const confirmLabel = input.confirmLabel ?? "Confirm";
  const cancelLabel = input.cancelLabel ?? "Cancel";
  if (Platform.OS !== "web") {
    return new Promise<boolean>((resolve) => {
      Alert.alert(
        input.title,
        input.message,
        [
          { text: cancelLabel, style: "cancel", onPress: () => resolve(false) },
          { text: confirmLabel, style: input.destructive ? "destructive" : "default", onPress: () => resolve(true) },
        ],
        { cancelable: true, onDismiss: () => resolve(false) },
      );
    });
  }
  return confirmOnWeb({ title: input.title, message: input.message, confirmLabel, cancelLabel, destructive: input.destructive === true });
}
