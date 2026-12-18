# External chat (WeCom, Feishu, and Telegram)

Bot Chat can host a WeCom intelligent robot, a Feishu app bot, or a Telegram
bot directly from the plugin server. There is no separate bridge process and no
`.env` per agent.

## Configure

Open **Bot Chat settings → External chat**. Bind **one WeCom intelligent robot,
one Feishu app, and one Telegram bot for the whole installation**. `/topics`
lists every bot's private chats and every room topic; a room topic answers
through its lead (or first active member). Old per-bot and per-room bindings are
migrated to the global binding on startup.

Credentials live in `~/.paseo/plugin-data/paseo-bot-chat/channels.json` with
mode 0600; they are never written to `bots.json`, exports or settings RPC
responses.

For Feishu, enable the bot capability and subscribe to events in **long
connection** mode in the developer console. For WeCom, add the intelligent robot
to the group and @ it. For Telegram, create a bot with `@BotFather`, paste its bot token into the global
binding, and save. Telegram uses Bot API **long polling** (`getUpdates`) with
no public webhook endpoint; in Telegram groups, address the bot by `@`
mentioning its username, sending a `/` command, or replying to a message from
the bot.

## Commands

Send these in the external private chat, or @ the robot first in an external
group:

| Command | What it does |
| --- | --- |
| `/chats` | List group chats (rooms) |
| `/bots` | List bots |
| `/chats 2` / `/bots 2` | Select the second room or bot |
| `/topics` | List all topics in the selected room or bot |
| `/topic 2` | Select the second topic |
| `/current` | Show the selected scope and topic |
| `/new` | Start a new private chat on the next message (after selecting a bot) |
| `/help` | Show the command help |

`/chats`, `/bots` and `/topics` render a platform card (WeCom template card,
Feishu interactive card, or Telegram inline keyboard) when possible. Each page
lists four items in the card body and has buttons `1`–`4`; `上一页`/`下一页`
appear only when that page exists.
Clicking a number is the same as selecting that item. For 15 minutes after a
list, a plain reply of `1`–`4` selects from the current page; after the window,
ordinary numeric messages go to the selected bot. If cards cannot be sent, Bot
Chat falls back to the numbered text list.

After selecting a topic, normal messages go to that Paseo chat. Send `/topics`
again to switch. The external side does not create room topics; create the topic
in Paseo first.

The switch confirmation includes a short excerpt of that topic's latest turn:
the user's last message and the bot's final reply. Tool calls, thinking and
plugin rows are left out, so the user can pick the work back up without reading
the whole transcript.

## Proactive notifications

Selecting a topic also registers that external conversation as a subscriber of
the Paseo agent. The registration is kept when the user switches to another
topic, so a background job can still notify the user later.

Agents get the `send_external_message` tool from the `bots` MCP server:

```text
send_external_message({ "text": "审批已通过：报销单 #1234。" })
```

It sends to every WeCom, Feishu, and Telegram conversation that has used the
calling chat. It does not accept an arbitrary chat id, which prevents a bot from
messaging unrelated users.

Pass up to six optional buttons when the user should act:

```text
send_external_message({
  "text": "有一条权限申请需要处理。",
  "buttons": [
    { "text": "同意", "action": "approval:approve:12345678:12345678" },
    { "text": "拒绝", "action": "approval:ignore:12345678:12345678" }
  ]
})
```

WeCom renders a `button_interaction` template card, Feishu renders an
interactive card, and Telegram renders an inline keyboard (`callback_data` uses
short in-memory tokens within Telegram's 64-byte limit). A click is delivered
back to the bot that sent the card as a new `【外部卡片操作】` message with the
`action` value; the bot's final reply is sent to the external conversation. The
plugin has no approval-specific logic: any bot can use buttons for its own
workflow.

## Card buttons

Interactive cards (confirm, choice, form, draft) are answered in Paseo. When
the user clicks a button there, the plugin waits for that card's turn to finish
and sends the final reply to the external conversations subscribed to the
card's chat. This works even if the user has switched the external chat to a
different topic; the current selection is not forcibly changed.

If the bot already sent the same result with `send_external_message`, the
automatic card delivery is skipped to avoid a duplicate.

Use it for:

- approval monitoring results;
- a long background task finishing;
- a reminder the user asked for.

Do not use it for progress chatter. While the user is actively chatting in the
selected topic, answer normally instead.

### Example: approval monitoring

1. In WeCom, send `/topics`, select the **审批监听** chat, then ask: “帮我监听审批，
   有变化就通知我。”
2. The bot checks approvals in that chat. When something changes, it calls
   `send_external_message` with the result.
3. The user can switch the external chat to another topic; the approval chat
   keeps its subscription and can still send the notification.

## Troubleshooting

- `/topics` shows no items: check the binding status in Bot settings/Room settings,
  then make sure the bot has at least one private chat or the room has a topic
  that includes the bot.
- No proactive message: the topic must have been selected or used from the
  external conversation at least once. Check the connection status and the
  agent’s tool result.
- Feishu group does not answer: @ the bot, and confirm the app uses long
  connection event mode.
- Telegram group does not answer: @ mention the bot, send a `/` command, or
  reply to a message from the bot; check the Telegram token and connection
  status in **Bot Chat settings → External chat**.
