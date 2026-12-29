# External chat (WeCom, Feishu, and Telegram)

Bot Chat can host a WeCom intelligent robot, a Feishu app bot, or a Telegram
bot directly from the plugin server. There is no separate bridge process and no
`.env` per agent.

The Telegram adapter, external message translations and IPv4 support build on the community contribution in PR #1.

## Configure

Open **Bot Chat settings → External chat**. Bind **one WeCom intelligent robot,
one Feishu app, and one Telegram bot for the whole installation**. `/topics`
lists private chats or topics in the selected scope. Old per-bot and per-room
bindings are migrated to the global binding on startup.

**Telegram** requires an approved sender and destination. Inbound room messages
go to the lead (or first active member), task assignee or explicitly addressed
members, without Jev selection or debug cards. Telegram keeps its own
authorization revision and submission checks, including interrupted deliveries.

**WeCom and Feishu** remember the actual room handler across `/topics`
re-selection. Plain messages without a mention follow the
host-wide choice under **Bot Chat settings → Message routing**: AdminBot
(default) uses each surface's original owner order (the room pick here) and
never calls Jev; Jev is used only when a valid key is saved and Jev is
explicitly selected, falling back to the room owner on low confidence, invalid
answers, missing or unreadable keys, failures, timeouts, or a switch back to
AdminBot while waiting. Explicit `@` mentions, `@everyone` and task topics keep
their own targets. When Jev is enabled on this host, a same-topic follow-up
(including a quote or short cues such as `结果呢？` / `好了吗？`) prefers a
uniquely identified quoted active member first, then the latest valid member
who actually replied, unless the latest user message was delivered to one
member who has not replied yet (matched by turn id when available); clear topic
changes go through duty routing, and an unidentifiable target goes to the
owner. In AdminBot follow-ups go to the owner. Repeated
deliveries of the same unnamed inbound message are skipped through the existing
24-hour reply journal before routing (including after a restart, manager rebuild
or target change), while explicit multi-recipient retries still fill unsent targets.

## Jev and suggested replies

The host stores the Jev API key, base URL, model, routing mode and debug flag in
`~/.paseo/plugin-data/paseo-bot-chat/jev.json` (0600). Saving a key alone does
not enable routing. The default System One endpoint is
`https://api.typesafe.ai/v1/systemone`; a compatible custom base URL can use
HTTPS or loopback HTTP.

When Jev is enabled on this host, the saved endpoint receives the current
plain message text, up to 6 recent user/assistant plain-text messages from the
same room topic (4,000 characters total including labels; the current body
keeps priority; assistant messages are labeled with their anonymous candidate
option), and candidate roles/descriptions under code names. The topic
history excludes system/tool/reasoning rows, relay/peer notices, card replies,
proposal decision notices, internal card-action notices (and assistant replies
from those turns), imported context, structured quotes, attachment-only or
image-only messages and system prompts, and strips group-prompt wrappers and
nested prompt history.
Secret redaction runs before truncation, but it is not absolute; do not enter
sensitive information in message text.

After dispatch, all channels share the same room timeline. With Jev enabled,
the same endpoint may also receive a completed normal room reply,
the request it answers (sanitized, at most 600
characters), up to 6 recent same-topic messages and candidate options to decide
whether a concrete pending next step remains. A clear next step dispatches at
most one member at 0.8 confidence or above; an uncertain selection returns once
to the real same-topic requester, otherwise only a takeover notice is shown.
Explicit mentions, receipts, `ask_bot` delegations, pending cards, task topics,
failed/canceled/unknown turns and duplicate hooks are skipped; a turn that
already queued a member through `create_task` with `start_now` skips this
check, and explicit relays already covered by `ask_bot`, a handoff or its
automatic completion receipt are not sent twice. Automatic relays
are labeled as Jev-selected or returned for coordination (not as an explicit
mention) and include only a sanitized, length-limited task reference.

Recommended replies are separate. Only when enabled, configured and explicitly
confirmed may the host send the sanitized final reply (up to 1,200 characters)
to `<base>/chat/completions`. Follow AdminBot uses its model with the custom
Jev gateway and key, never the official System One host. Custom settings use
an independent gateway and key. Suggestions appear only in Bot Chat.

External chat credentials live in `~/.paseo/plugin-data/paseo-bot-chat/channels.json` with
mode 0600; they are never written to `bots.json`, exports or settings RPC
responses. If this file is damaged or unreadable, Bot Chat reports a generic
error and cannot save changes; the existing file is kept intact for manual
inspection and is never deleted or overwritten automatically, with no automatic
recovery.

## Jev routing debug

When **Bot Chat settings → Message routing → Show Jev routing debug** is on, a
Jev-routed WeCom or Feishu message also gets a best-effort summary card in the same
platform account and conversation: `Jev → recipient` with a safe fallback reason
when applicable, plus a **Details** button. Cards, details and acknowledgments
follow the external chat language (English by default, Chinese or Brazilian
Portuguese). Only the original account, binding,
topic and a valid in-memory record can open the details; stale, expired,
cross-session or post-disable clicks are rejected. The card does not change the
normal reply, journal, idempotency or topic selection. Decisions live only in
host memory (up to 100 including pending, 30 minutes); turning debug off clears
them immediately, restarts do not restore them, and cards already sent cannot
be recalled. Details never include the key, base URL, message text, topic history, attachments,
raw responses or errors.

For Feishu, enable the bot capability and subscribe to events in **long
connection** mode in the developer console. For WeCom, add the intelligent robot
to the group and @ it. For Telegram, create a bot with `@BotFather`, paste its bot token into the global
binding, and save. Telegram uses Bot API **long polling** (`getUpdates`) with
no public webhook endpoint; in Telegram groups, address the bot by `@`
mentioning its username, sending a supported slash command, or replying to a
message from the bot. Other slash commands and filesystem paths alone do not
address it. **Test connection** restarts only the selected platform.

## Telegram access

Access is denied by default. Under **Allowed senders**, enter the complete list
of trusted numeric Telegram user IDs for private chats. For groups, approve each
sender separately using a negative group ID, a colon and a positive user ID.
For example, `12345678, -10012345678:12345678` allows one private chat and the
same sender in one group. Up to 100 entries are supported. Confirm the change
in Paseo, then send `/help`. A successful connection alone grants no access.

**Only allow trusted people.** They can list private topics, see recent turns,
start work and receive future notifications. Everyone in an approved group can
read the bot's replies and topic names, but Telegram group switch confirmations omit history. Prefer private chats. Telegram
privacy mode may require an explicit command or a reply to the bot in groups.

If an older setup contains several Telegram bindings, polling is disabled for
Telegram only. Use **Remove Telegram** to confirm clearing all conflicting
connections, then save one global bot. Changing access also rotates the owner
label, so chats created under a prior authorization are not automatically shared.

A blank list keeps existing access when reusing the saved token. Replacing the
token without a list blocks everyone. To revoke all access, remove Telegram.
Changing either the list or the token clears Telegram selections, subscriptions
and pending deliveries. This does not cancel work already submitted to Paseo. Select topics again after saving. Buttons are bound to
the original chat and message, expire after 24 hours or restart, and old menu
buttons stop working after another message or a replacement menu. A Telegram menu click is acknowledged separately from its result, so an expired popup does not undo a selection.

## External message language

The first Paseo client to connect after startup supplies the default language
for all channels. Choose **External message language** to pin English, Chinese
or Brazilian Portuguese for this installation. Other languages fall back to
English. Later clients cannot silently replace this choice. Model replies are
not translated.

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

Except in Telegram groups, the switch confirmation includes a short excerpt of that topic's latest turn:
the user's last message and the bot's final reply. Tool calls, thinking and
plugin rows are left out, so the user can pick the work back up without reading
the whole transcript. Recognizable credentials and UI/app blocks are removed before shortening the excerpt. This is not a guarantee that arbitrary personal content is safe to share.

## Delivery and recovery

Normal messages and card answers wait behind work already in progress. The host
matches each response to its original prompt, including after a topic switch.
When a room member forwards that request to another member, a single identified
parent prompt determines where the named reply goes.

Telegram advances its saved polling offset after handling each update. It waits
for dispatch, not for the model to finish. On interruption, unconfirmed updates
can be redelivered while Telegram retains them. Message IDs and submission
records prevent repeating an already recorded dispatch. Delivery is not an
exactly-once guarantee. A new authorization revision blocks stale writes and
replies after the token or approved sender list changes.

The host saves delivery metadata in `channel-replies.json` and reads the reply text
from the matching turn. It retries pending deliveries for up to 24 hours across
restarts. If a host lacks a matching message ID, check the chat in Paseo.
Unbinding an account removes its pending routes.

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
back to the bot that sent the card as a new external card action message with the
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
- Telegram group does not answer: @ mention the bot, send a supported slash command, or
  reply to a message from the bot; check the allowed sender/group pair, token and connection
  status in **Bot Chat settings → External chat**.
