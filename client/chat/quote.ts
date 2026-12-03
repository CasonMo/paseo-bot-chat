import { quoteMessage } from "../../shared/bookmarks";
import { t } from "../i18n";

export interface QuotedMessage {
  text: string;
  role: "user" | "assistant";
}

/** The raw Markdown prefix sent to the bot. */
export function quotePrefix(quoted: QuotedMessage): string {
  return quoteMessage(quoted.text, quoted.role, { user: t("You wrote"), assistant: t("Bot replied") });
}

/** Splits the leading Markdown blockquote from a sent user message for display. */
export function splitQuotedText(text: string): { label: string; text: string; body: string } | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (!lines[0]?.startsWith(">")) return null;
  let end = 0;
  while (end < lines.length && (lines[end]!.startsWith(">") || lines[end]!.trim() === "")) end++;
  const quoted = lines.slice(0, end).filter((line) => line.startsWith(">")).map((line) => line.replace(/^>\s?/, ""));
  if (!quoted.length) return null;
  let label = "";
  if (/^(You wrote|Bot replied|你写道|Bot 回复)[:：]?$/.test(quoted[0]!.trim())) label = quoted.shift()!.replace(/[:：]$/, "");
  const quote = quoted.join("\n").trim();
  if (!quote) return null;
  return { label: label || t("Quoted message"), text: quote, body: lines.slice(end).join("\n").trim() };
}
