// The plugin's own tools, served to every local bot chat as the MCP server
// "bots": other bots, past chats, the setup, and proposals (skills, routines,
// setup changes, app connections) the user confirms in the chat.

export const TOOLS_MCP_NAME = "bots";

const BOT_TOOL_NAMES = ["list_bots", "ask_bot", "check_chat", "search_chats", "get_setup", "propose_skill", "propose_routine", "propose_changes", "propose_soul", "connect_app", "show_card", "list_routines", "run_routine", "cancel_routine_run", "list_tasks", "create_task", "update_task", "read_paseo_agent", "send_external_message", "remember"] as const;
export type BotToolName = (typeof BOT_TOOL_NAMES)[number];

/**
 * Tools that only read or only propose something the user confirms, so they
 * run without a permission prompt. Asking another bot is left to the bot's
 * "Contact other bots" setting.
 */
export const QUIET_TOOLS: readonly BotToolName[] = ["list_bots", "check_chat", "search_chats", "get_setup", "propose_skill", "propose_routine", "propose_changes", "propose_soul", "connect_app", "show_card", "list_routines", "list_tasks", "read_paseo_agent", "send_external_message", "remember"];

/**
 * The bot tool a timeline tool call is, whatever the provider calls it:
 * Claude `mcp__bots__ask_bot`, Codex `bots.ask_bot`, others `bots_ask_bot`.
 */
export function botToolName(name: string): BotToolName | null {
  const match = /^(?:mcp__)?bots(?:__|\.|_)([a-z_]+)$/.exec(name.trim());
  const tool = match?.[1];
  return tool && (BOT_TOOL_NAMES as readonly string[]).includes(tool) ? (tool as BotToolName) : null;
}

/** Providers that accept exact MCP tool grants (Paseo refuses the chat for others). */
export function supportsToolGrants(provider: string): boolean {
  return /^(claude|codex|opencode)(\b|$)/.test(provider);
}

/** The prompt section for the plugin's own tools, given to chats that get them (bots on the plugin's host). */
export function botToolsPrompt(canAsk: boolean): string {
  const others = canAsk ? "list_bots to see the other bots, ask_bot to ask one for help (pass chat_id to continue its conversation), and check_chat to read its progress" : "list_bots to see the other bots";
  return `Your own tools come from the MCP server "bots". Use propose_routine for your own recurring or webhook-started work (rather than Paseo schedules) and propose_skill to keep a way of working for next time. Use list_routines for your schedules and run history; run_routine starts an existing routine and cancel_routine_run stops its active run when the user asks. Keep the same run request key when retrying. In a room, list_tasks shows the shared task ledger, create_task adds and assigns a task, and update_task reports its status and a short note. When the user asks you to set up or change bots, teams, rooms, members, skills, MCP servers or defaults, read get_setup first; its "How this installation works" section names the exact change types. Put all the changes in one propose_changes call. When the user asks you to change your own standing instructions, use propose_soul; when you learn something durable about the user or your work, use remember to append it to MEMORY.md. The user confirms proposals on a card in the chat. Use show_card to present an editable draft, an action to confirm, choices, or a short form. Finish your turn after showing a card; the user's answer arrives in this chat. Cards must not request passwords or secrets. When imported context names a source Paseo agent id, use read_paseo_agent to read more of that original timeline. Use search_chats to look through your past chats and daily log, and ${others}.`;
}

/** Bot-facing rules for replying in and pushing to WeCom, Feishu, and Telegram. */
export function externalChatPrompt(): string {
  return [
    "This chat may be reachable from WeCom, Feishu, or Telegram. An external conversation becomes a subscriber after the user selects this chat or topic there.",
    "A normal reply to a message that arrived from WeCom, Feishu, or Telegram is sent back automatically to that conversation. Do not duplicate it with send_external_message.",
    "When the user answers one of your cards in Paseo, its final reply is routed automatically to the external conversations subscribed to this chat, even when they are on another topic. Do not call send_external_message for that reply.",
    "Use send_external_message only when the user needs to hear from you outside the current turn: an approval-monitoring result, a long background task finishing, or a reminder they asked for.",
    "The subscription survives the user switching to another external topic. That is intentional: an approval-watch chat must still be able to notify the user later.",
    "Keep the notification short and actionable: what changed, and what the user should do. Do not send progress chatter. Never include passwords, tokens, raw credentials or unrelated private data.",
    "If send_external_message reports that no external chat received it, tell the user to select this topic from WeCom, Feishu, or Telegram once, then try again.",
  ].join("\n");
}
