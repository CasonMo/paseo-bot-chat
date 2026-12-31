import { t } from "./i18n";
import { confirmDialog } from "./native";

/** Asks before closing an edited sheet or dialog; true when it can close. */
export async function confirmDiscard(dirty: boolean, name: string): Promise<boolean> {
  if (!dirty) return true;
  return confirmDialog({ title: t("Discard changes"), message: t("Discard your changes to {{name}}?", { name }), confirmLabel: t("Discard"), destructive: true });
}
