import { quoteMessage } from "../../shared/bookmarks";
import { splitQuotedText as splitQuotedTextPure } from "../../shared/quotes";
import { t } from "../i18n";

export interface QuotedMessage {
  text: string;
  role: "user" | "assistant";
  /** The member whose reply was quoted, when known. */
  botId?: string;
}

/** The raw Markdown prefix sent to the bot. */
export function quotePrefix(quoted: QuotedMessage): string {
  return quoteMessage(quoted.text, quoted.role, { user: t("You wrote"), assistant: t("Bot replied") });
}

/** Splits the leading Markdown blockquote from a sent user message for display. */
export function splitQuotedText(text: string): { label: string; text: string; body: string } | null {
  return splitQuotedTextPure(text, t("Quoted message"));
}
