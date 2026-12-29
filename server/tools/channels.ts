import { z } from "zod";
import { ExternalButtonSchema } from "../../shared/channels";
import { defineTool } from "./mcp";

/**
 * External channels are not push-only: a chat must first have been selected or
 * used from WeCom, Feishu, or Telegram. The subscription survives switching topics,
 * which is what lets an approval-watch chat notify the user later.
 */
export const sendExternalMessage = defineTool({
  name: "send_external_message",
  description:
    "Send a short message to the WeCom, Feishu, or Telegram conversations that have used this chat. Use it for asynchronous results and reminders the user must receive outside the current turn, such as approval-monitoring changes or a long task finishing. It keeps working after the user switches to another external topic. Pass buttons when the user should act; a click comes back to this chat as a new message with the button action. Never put secrets in the text or button actions. Do not use it for a normal reply that is already sent back automatically or progress chatter.",
  input: z.object({
    text: z.string().trim().min(1).max(4000).describe("The message to send. Plain text or light Markdown; no secrets."),
    buttons: z.array(ExternalButtonSchema).max(6).optional().describe("Optional buttons shown on the external card. Their action is sent back to this chat when clicked."),
  }),
  available: ({ host }) => host.hasChannels,
  async run({ text, buttons }, { agentId, host }) {
    const result = await host.requireChannels().notifyAgent(agentId, text, buttons);
    if (result.sent === 0) {
      const detail = result.errors[0] ? ` ${result.errors[0]}` : "";
      return `No external chat received it. Select this topic from WeCom, Feishu, or Telegram first, then try again.${detail}`;
    }
    const skipped = result.skipped ? ` ${result.skipped} connection(s) were unavailable.` : "";
    return `Sent to ${result.sent} external chat${result.sent === 1 ? "" : "s"}.${skipped}`;
  },
});
