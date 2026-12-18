<p align="center">
  <img src="assets/icon.png" width="128" alt="Bot Chat icon">
</p>

# Bot Chat

Bots and group rooms for [Paseo](https://paseo.sh), installed from its plugin registry or this checkout.

Bot Chat keeps the useful parts of `paseo-bots` and rebuilds the chat surface around
room-style chats.

## Screenshots

Synthetic UI renders with example data:

![Transparent robot portraits, team marks and the plugin icon](assets/screenshots/identity.png)

![Group room with robot portraits and a mosaic of member avatars](assets/screenshots/launch-room.png)

![Private bot chat](assets/screenshots/private-queue.png)

- Private bot chats with attachments, images, drafts, queues, approvals and memory. Unsent drafts persist per device across chats, rooms and plugin switches.
- While a bot is working, new messages queue on the host, so every connected device sees the same queue. Each queued message has a Steer action that sends only that message into the current turn; Stop cancels the turn.
- Each bot gets one of five 3D robots from its seed and a choice of twelve colour palettes. The transparent portraits sit directly on the chat background. Group chats show a mosaic of member avatars and teams use geometric marks. Use a custom image URL or upload a picture on the web. The Shape setting applies to custom pictures and pixel icons for pinned chats.
- Quote messages into a reply (shown as a compact block above it) or save them for later in private chats and rooms.
- Room-style message blocks place your messages on the right and bot replies on the left, with quote and save actions outside each block. Choose one of three transparent 3D portraits under Bot Chat settings. It applies to private and group chats. Pinned chat markers keep their pixel artwork.
- A light or dark workbench follows Paseo's appearance. Chat loading, errors, retries, approvals, activity and unread indicators remain visible across the sidebar and conversation.
- Sidebar: clicking a bot opens its latest chat and clicking a room opens its latest topic; the chevron expands the full chat or topic list.
- The Bot Chat entry in Paseo's sidebar shows a blue ring while a chat is working and a green dot when a reply is ready.
- Status colors stay consistent across the sidebar, team map, tasks and routines: blue = working, green = done or ready, amber = needs input, red = failed, grey = idle or stopped.
- English and Chinese UI that follows Paseo's app language (other UI locales fall back to English). The menus, status and confirmations that the plugin sends to WeCom, Feishu and Telegram follow that same locale — English, Chinese or Brazilian Portuguese (`pt-BR`/`pt`) — with English until the app reports one; replies written by the bot's model are unaffected.
- Routines: scheduled prompts with run history. Each run can create its own chat (optionally archived after success) or reuse one chat; a results topic can be muted so routine cards are not written there.
- External chat: **Bot Chat settings → External chat** binds one WeCom intelligent robot, one Feishu app, and one Telegram bot (`@BotFather` token, long polling without webhook) for the whole installation. `/chats` lists rooms and `/bots` lists bots; select one, then `/topics` lists all of that room's topics or that bot's private chats. Menus use platform cards with four items per page, buttons `1`–`4`, and previous/next; `/topic 2` also works. The switch confirmation includes the last user message and final bot reply, without tool or thinking rows. `/current` shows the selection. WeCom image and image+text messages are downloaded and forwarded; a 2-minute watchdog finishes stuck streaming placeholders. Credentials stay in `plugin-data/channels.json` with mode 0600, never in `bots.json` or exports.
- Proactive external messages: agents get `send_external_message`, which sends a short update to every WeCom, Feishu, and Telegram conversation that has used the calling chat. The subscription survives topic switches, so an approval-monitoring chat can still notify the user later. It can carry up to six buttons; a click returns to the bot as an external card action, and the bot's reply goes back to that conversation. Answers to Paseo interactive cards are routed the same way without changing the current topic. See [docs/EXTERNAL_CHAT.md](docs/EXTERNAL_CHAT.md).
- Group rooms above the bot list, with collapsible sections.
- Rooms created from a team appear only under that team's tab; rooms without a team stay global.
- Import existing Paseo project agents as compressed context: pick only the conversations you want, preview the AI-generated full-timeline and recent summaries, then create or choose a room. The room gets one seed message with each source agent id; `read_paseo_agent` can pull missing details later.
- In a room, busy bots queue a new message while idle bots process it immediately; the queue is shared across devices, and each queued message can be steered independently.
- When a room member hands work to another member with `ask_bot`, the requesting bot is woken with the result when that turn finishes; if the requester is busy, the update waits until it is idle.
- Room tasks: a shared ledger per room. Each task has a title, brief, assignee, status and its own task topic; bots can create tasks and report progress. Bot-created tasks get their topic when the room is next opened.
- A default global **AdminBot**, pinned at the top: it knows the whole roster and
  manages bots, teams and rooms by proposal, including creating, renaming,
  changing members of and deleting rooms. A bot it creates while a team is open
  joins that team, rooms it proposes from a team tab belong to that team, and its
  private chat shows the current team badge. It cannot be deleted.
- Accepted room proposals clean up tasks and archive member chats; if the host is
  briefly unavailable, that cleanup is retried the next time Bot Chat opens.
  Its card always resumes the latest chat; the chevron lists its chats, and its 3-dot menu starts a new chat or opens its settings.
- Changing a bot's model or thinking applies to its existing private and group chats on the same provider; changing the provider affects new chats.
- When a provider has many models, the Model picker has a search field and an independently scrolling list.
- Multiple topics (threads) per room, each with its own Paseo agents and history.
- Room and topic menus for renaming and deleting without losing bot definitions.
- Per-turn folding of thinking and tool activity; final answers stay visible.
- `@bot` / `@everyone` routing with an autocomplete list.
- Bot-to-bot work asked for inside a room runs in that room's topic; only work handed to a bot outside the room opens a private delegation chat, which stays out of that bot's chat list.
- Per-bot approvals and stop controls inside a room.
- Images and files in room and private composers.
- Existing bot approval modes are applied to old agents when a chat is opened.
- One-click import of bots, teams and old rooms from the sibling `paseo-bots`
  installation; the old installation is only read.

## Install

Requires Paseo 0.18.2 or newer.

From the Paseo plugin registry:

```bash
paseo plugin add casonmo/bot-chat
paseo plugin reload paseo-bot-chat
```

From this checkout:

```bash
npm install
npm run typecheck
npm test
paseo plugin install "$PWD"
paseo plugin reload paseo-bot-chat
```

Local edits only need `paseo plugin reload`. Existing `paseo-bots` installations are independent and are not touched. The registry listing is `casonmo/bot-chat`; npm is not used.

## Data

- Plugin data: `~/.paseo/plugin-data/paseo-bot-chat`
- Settings: `~/.paseo/plugin-settings/paseo-bot-chat`
- Plugin id: `paseo-bot-chat`

Upgrading from `paseo-bot-team` moves the data folder and copies the settings on
first start; the old data path stays as a link for running chats.

Bot and group exports use the plugin's own format; importing older `paseo-bots`
files is not supported yet.
