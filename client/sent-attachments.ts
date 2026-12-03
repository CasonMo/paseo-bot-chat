import type { ComposerAttachment } from "../shared/attachments";
import { readWebStorage, writeWebStorage } from "./web";

// Paseo's timeline keeps only the text of user messages, so attachments sent
// from this app are kept on this device and replayed into the timeline.
interface Sent {
  messageId: string;
  text: string;
  attachments: ComposerAttachment[];
}

const STORAGE_KEY = "@paseo-bot-chat:sent-attachments";
const MAX_MESSAGES = 120;
const MAX_BYTES = 4_000_000;

function load(): Sent[] {
  const raw = readWebStorage(STORAGE_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { messageId?: unknown; text?: unknown; attachments?: unknown }[];
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is Sent => typeof entry?.messageId === "string" && typeof entry.text === "string" && Array.isArray(entry.attachments))
      : [];
  } catch {
    return [];
  }
}

const sent: Sent[] = load();

function persist(): void {
  while (sent.length > MAX_MESSAGES || (sent.length > 1 && JSON.stringify(sent).length * 2 > MAX_BYTES)) sent.shift();
  writeWebStorage(STORAGE_KEY, JSON.stringify(sent));
}

export function rememberSent(messageId: string, text: string, attachments: ComposerAttachment[]): void {
  if (attachments.length === 0 || sent.some((entry) => entry.messageId === messageId)) return;
  sent.push({ messageId, text, attachments });
  persist();
}

/** Matches by message id, then by text for providers that assign their own ids. */
export function sentAttachments(item: { text: string; messageId?: string; clientMessageId?: string }): ComposerAttachment[] {
  const ids = [item.messageId, item.clientMessageId].filter(Boolean);
  return (sent.find((entry) => ids.includes(entry.messageId)) ?? sent.find((entry) => entry.text === item.text.trim()))?.attachments ?? [];
}

export function newMessageId(): string {
  return "msg-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
