import type { ExternalButton } from "../shared/channels";

/** A button click routed back to the bot that sent the card. */
export interface BotCardAction {
  agentId: string;
  action: string;
  text: string;
}

/** Button keys carry the originating chat so any bot can receive its own card clicks. */
export function encodeBotCardAction(agentId: string, button: ExternalButton): string {
  return `bot:${Buffer.from(JSON.stringify({ a: agentId, x: button.action, t: button.text })).toString("base64url")}`;
}

export function decodeBotCardAction(key: string): BotCardAction | null {
  if (!key.startsWith("bot:")) return null;
  try {
    const value = JSON.parse(Buffer.from(key.slice(4), "base64url").toString("utf8")) as { a?: unknown; x?: unknown; t?: unknown };
    if (typeof value.a !== "string" || typeof value.x !== "string") return null;
    return { agentId: value.a, action: value.x, text: typeof value.t === "string" ? value.t : "按钮" };
  } catch {
    return null;
  }
}
