<p align="center">
  <img src="assets/icon.png" width="128" alt="Bot Chat icon">
</p>

# Bot Chat

Bot Chat gives Paseo personal bots, teams and shared rooms. Chat privately or in room topics, run and track room tasks, connect WeCom, Feishu and Telegram, and manage each bot’s memory, routines, skills and tools.

Bot Chat 为 Paseo 带来个人 Bot、团队与协作群聊。你可以私聊或在群聊话题中协作、派发并跟踪群任务、连接企微、飞书和 Telegram，并管理每个 Bot 的记忆、定时任务、技能与工具。

Install Bot Chat from the [Paseo](https://paseo.sh) plugin registry or this checkout.

Bot Chat keeps the useful parts of `paseo-bots` and rebuilds the chat surface around
room-style chats, durable cross-device queues and room tasks.

## Screenshots

Synthetic UI renders with example data:

![Bot Chat workbench with the Demo team and its Planner, Builder and Reviewer bots](assets/screenshots/identity.png)

![Launch planning group room with several bots and topic switching](assets/screenshots/launch-room.png)

![Planner private chat with synthetic messages and a queued message](assets/screenshots/private-queue.png)

![Room task panel with a permission wait, a completed result and source topic links](assets/screenshots/room-tasks.png)

![Narrow-screen composer with synthetic attachments and the Add image / Upload file menu](assets/screenshots/mobile-attachments.png)

- Private bot chats with attachments, images, drafts, queues, approvals and memory. Unsent drafts persist per device across chats, rooms and plugin switches. Transcript exports follow all available history pages. Retry the export if Paseo reports a gap or resets the timeline during the read.
- While a bot is working, new messages queue on the host, so every connected device sees the same queue, and new input joins the tail behind messages already waiting. Bot Chat's private-chat and group-room composer inputs queue explicitly for existing agents by default (no implicit interrupt): a queued row's Steer action asks for confirmation, explains that steering can replace the current turn or clear a pending permission on some providers, then sends the message into the running turn immediately; Send now moves the message to the front to send after this turn ends; an in-flight row cannot be edited, steered or sent now, while other unsent rows remain operable. A restored queue waits for the host's first watch snapshot before draining. Stop asks for confirmation, cancels the current task without resuming it automatically, keeps history and completed actions, pauses only messages queued or in flight when Stop was confirmed until you resume them (an empty queue does not block later input), and Escape asks for the same confirmation. Each queue has a host revision. If two devices save at once, Bot Chat merges new messages, pauses and remaining recipients into the current host copy. Reopen older clients before editing a queue already saved by an updated client. If the queue cannot sync, keep the chat open until the retry succeeds.
- Each bot gets one of five 3D robots from its seed and a choice of twelve colour palettes. The transparent portraits sit directly on the chat background. Group chats show a mosaic of member avatars and teams use geometric marks. Use a custom image URL or upload a picture on the web. The Shape setting applies to custom pictures and pixel icons for pinned chats.
- Quote messages into a reply (shown as a compact block above it) or save them for later in private chats and rooms.
- Room-style message blocks place your messages on the right and bot replies on the left, with quote and save actions outside each block. Choose one of three transparent 3D portraits under Bot Chat settings. It applies to private and group chats. Pinned chat markers keep their pixel artwork.
- A light or dark workbench follows Paseo's appearance. Chat loading, errors, retries, approvals, activity and unread indicators remain visible across the sidebar and conversation.
- Sidebar: clicking a bot opens its latest chat and clicking a room opens its latest topic; the chevron expands the full chat or topic list. Reopening Bot Chat from Paseo's sidebar or the command center resumes the last room topic or private chat on this device; an explicit Back to the list stays on the list.
- The Bot Chat entry in Paseo's sidebar shows a blue ring while a chat is working and a green dot when a reply is ready.
- Status colors stay consistent across the sidebar, team map, tasks and routines: blue = working, green = done or ready, amber = needs input, red = failed, grey = idle or stopped.
- English, Chinese, Japanese and Korean UI that follows Paseo's app language. External menus and confirmations use English, Chinese or Brazilian Portuguese. Set the shared language under **External chat → Connections**.
- Routines: scheduled prompts with run history. Each run can create its own chat (optionally archived after success) or reuse one chat; a results topic can be muted so routine cards are not written there. In a reused chat, only the matching request can finish or stop a run. An uncertain receipt stays pending for the matching result. Check the run chat before trying again.
- External chat: **Bot Chat settings → External chat** binds one WeCom intelligent robot, one Feishu app and one Telegram bot for the whole installation. Telegram uses long polling without a webhook. Create a bot with `@BotFather`, enter the token and explicitly approve senders. Access is denied by default. Approved senders can see private chats and run bots; group replies are visible to everyone in that group. `/chats` lists rooms and `/bots` lists bots; select one, then `/topics` lists all of that room's topics or that bot's private chats. Menus use platform cards with four items per page, buttons `1`–`4`, and previous/next; `/topic 2` also works. Switch confirmations omit history in Telegram groups. Elsewhere they show the last exchange after masking recognizable credentials and removing widget blocks. Testing a connection restarts only that platform. `/current` shows the selection. WeCom image and image+text messages are downloaded and forwarded; a 2-minute watchdog finishes stuck streaming placeholders. Credentials stay in `plugin-data/channels.json` with mode 0600, never in `bots.json` or exports. Delayed replies follow their original request even after a topic switch or host restart. Bot Chat retries pending deliveries for up to 24 hours. If the host cannot identify the matching turn, check the conversation in Paseo.
- Proactive external messages: agents get `send_external_message`, which sends a short update to every WeCom, Feishu or Telegram conversation that has used the calling chat. The subscription survives topic switches, so an approval-monitoring chat can still notify the user later. It can carry up to six buttons; a click returns to the bot as an external card action, and the bot's reply goes back to that conversation. Answers to Paseo interactive cards are routed the same way without changing the current topic. See [docs/EXTERNAL_CHAT.md](docs/EXTERNAL_CHAT.md).
- Group rooms above the bot list, with collapsible sections.
- Rooms created from a team appear only under that team's tab; rooms without a team stay global.
- Import existing Paseo project agents as compressed context: pick only the conversations you want, preview the AI-generated full-timeline and recent summaries, then create or choose a room. The room gets one seed message with each source agent id; `read_paseo_agent` can pull missing details later.
- In a room, busy bots queue a new message while idle bots process it immediately; the queue is shared across devices, each member keeps its own queue order. A queued row's Steer action asks for confirmation, explains that a live steer can replace the current turn or clear a pending permission on some providers, then sends the message into the running turn immediately. An in-flight queued row cannot be edited, steered or sent now, while other unsent rows and idle members remain operable. Stopping a member is confirmed separately, pauses only that member's messages already queued or in flight when Stop was confirmed (leaving later input unblocked when nothing was queued), and lets other members continue.
- When a room member hands work to another member with `ask_bot`, the requesting bot is woken with the result when that turn finishes; if the requester is busy, the update waits until it is idle. Mention relays, room `ask_bot` calls and completion updates share one bounded chain (three deliveries per turn, six delegation steps, two replies to the requester, two turns per bot), so long workflows continue while loops show a visible stop notice. A turn batched from several peer prompts is checked against every source chain before a mention is allowed, and `ask_bot` is disabled for that turn. Room handoff completions are durable: a late `turn.after` is read by turn id across paginated whole turns, timeline failures persist a retryable capture, a missing turn id recovers only from a settled turn by delivery hash and marks the outcome unknown, and attach/retry scans pending members across bounded pages with restart-safe cursors. Confirmed-gone members or rooms clear their pending requests, while uncertain send failures keep a persisted send intent and retry with the same message id. On Paseo 0.19.0+, agent-sourced sends are admitted to the persistent queue by message id and request fingerprint: `accepted` means durably queued rather than already dispatched, and dispatch writes the completed receipt. A pending receipt (`agent_request_outcome_unknown`) stays pending for timeline recovery rather than being guessed or dropped; an `ask_bot` send with an uncertain outcome returns a `check_chat` handle and "do not send it again" guidance while keeping its turn fan-out slot.
- Room tasks: a shared ledger per room. Assign one bot, then create and start a task or start an existing task. Its topic, execution state, permission waits and result appear in the room even when the app was closed. The ledger's topic is authoritative (a missing projection is loaded safely, never duplicated or overwritten), and a topic kept after deleting its task can still be deleted. The source topic gets an update card linking to the task, and the panel links back to the source; delivery problems to a deleted/archived source show a visible error. Slow runs do not block other queued runs, and delayed answers recover by exact turn. The assignee or user confirms the task status. Room leads can also use `create_task` with `start_now` and a stable `request_key`. Routines run on schedules or webhooks; room tasks track work dispatched in a room. A cancellation or failure reported for the same turn corrects a result inferred from an idle chat. Bot Chat retries unfinished room cleanup when the workbench opens again.
- On phones, private chats and room topics use Paseo's screen navigation with one 48pt header row: the list icon opens the list, and Paseo Back can return to the conversation; switching topics in a routed room updates the route. A room header opens its configured members and task panel, and saved messages and bot settings live under More. The list and chat backgrounds extend to the bottom edge, with controls above the home indicator. On the web, touch momentum keeps the reading anchor and follow state current, and reaching the bottom accounts for the footer height.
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
- In a private chat or room, tap **+** at the bottom left to **Add image** or **Upload file**. Review the attachments and tap Send. If the photo library is unavailable, select an image through the file picker.
- Existing bot approval modes are applied to old agents when a chat is opened.
- One-click import of bots, teams and old rooms from the sibling `paseo-bots`
  installation; the old installation is only read.

## Install

Requires Paseo 0.19.0 or newer.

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
