Bot Chat: personal bots and group rooms for Paseo. Each bot has its own standing instructions, provider and model, memory, routines, skills and tools, and chats in its own background workspace. Group rooms sit above the bot list, and every room can hold several topics with independent agent sessions.

## What a bot has

- Identity and soul: a name, an avatar, a voice and the standing instructions it follows in every chat. Changing the model or thinking applies to existing chats on the same provider, including group topics; changing the provider applies to new chats. When a provider exposes many models, the Model picker keeps its search field fixed above an independently scrolling list.
- Memory: a MEMORY.md the bot updates as it learns, topic files and a daily log of its chats. Settings show the 200-line/24 KB chat budget, protect edits against newer changes, and let you undo recorded changes.
- Routines: prompts that run on a schedule, such as every weekday at 9:00, at a fixed interval, or when their webhook is called from this computer. Each run can create its own chat (optionally archived after success) or reuse one chat; a results topic can be muted so routine cards are not written there. Inspect run history, run a routine now or stop an active run from settings, or ask the bot to do it.
- Teams: bots grouped under a Chief of Staff who takes your requests and hands parts of the work to the others.
- Group rooms: several bots in one timeline, with topics, `@` mentions, per-bot approvals, per-turn process folding, attachments and per-bot stop. Rooms created from a team appear only under that team's tab; rooms without a team stay global. Existing Paseo project agents can be selected as context sources: each one is summarized from its whole timeline plus a detailed recent digest, then all summaries are posted as one seed message in the room with `[Source: Paseo agent <id>]`; the read-only `read_paseo_agent` tool can fetch missing details from that original agent. A message sent while bots are working queues for the busy bots while idle bots process it immediately; each queued message can be steered independently into the busy bot's current turn. A member that hands work to another member with `ask_bot` gets a completion update when that turn finishes; if the requester is busy, the update waits until it is idle.
- Imported Paseo context: each selected project agent is AI-summarized from its whole timeline plus a detailed recent digest, previewed before anything is created, then posted as one seed message with `[Source: Paseo agent <id>]`; the read-only `read_paseo_agent` tool can fetch missing details from that original agent.
- Room tasks: a room-level ledger with todo, doing, review, done and blocked states. Each task names one bot and opens its own task topic with only that assignee; the room header shows the open count, and bots can create tasks or report status and notes with their task tools. A task created by a bot gets its topic the next time the room is opened.
- Global admin: the first run creates a pinned AdminBot. It receives the full bot,
  team and room roster in its prompt, can propose changes to anything, and cannot
  be deleted or archived. A bot it creates while a team is open joins that team,
  rooms it proposes from a team tab belong to that team, and its private chat
  shows the current team badge;
  room proposals can create, rename, change members of and delete rooms, with the
  same task cleanup and member-agent archiving as the room menu. That cleanup is
  saved on the device and retried the next time Bot Chat opens if the host is
  briefly unavailable. Its card always resumes the latest chat; its chevron lists
  the admin's chats, and its 3-dot menu starts a new chat or opens its settings.
  Rename it or hide it from the sidebar if needed.
- Skills and tools: one library of skills and MCP servers, switched on per bot. Skills can be imported from GitHub and MCP servers from Claude Code, Claude Desktop or Cursor. Send /learn after a task and the bot writes up what worked as a skill.
- Connected apps: Gmail, Slack, Notion and other apps from Composio's catalog, with several named accounts per app and per-bot limits on which tools a bot may use.
- External chat: **Bot Chat settings → External chat** binds one WeCom intelligent robot, one Feishu app, and one Telegram bot (`@BotFather` token) for the whole installation. From an external private chat or group, `/chats` lists rooms and `/bots` lists bots; choose a room or bot, then `/topics` lists all of that room's topics or that bot's private chats. Menus are platform cards with four items per page, buttons `1`–`4`, and previous/next; reply a number, click a button or send `/topic 2` to select one, and normal messages go there. The switch confirmation shows the latest user message and final reply without tool or thinking rows, so the user can continue the work. `/current` shows the selection. WeCom image and image+text messages are downloaded and forwarded; a 2-minute watchdog finishes stuck streaming placeholders. Long connections and Telegram Bot API long polling (`getUpdates`, no webhook) are hosted by the plugin server, so there is no separate bridge process. Old per-bot/per-room bindings are migrated to the global binding on startup.
- Proactive external messages: selecting a topic in WeCom, Feishu, or Telegram subscribes that external conversation to the Paseo agent, and the subscription survives switching topics. The `send_external_message` bot tool sends a short update to every subscribed conversation, so approval monitoring and long background tasks can notify the user after the topic changes. It can carry up to six buttons (using short in-memory callback tokens on Telegram); a click returns to the bot as an external card action, and the bot's reply goes back to that conversation. Card-button answers to Paseo cards are also delivered without forcing the external selection back. The tool never takes an arbitrary external chat id. Details: `docs/EXTERNAL_CHAT.md`.
- Paseo tools: bots can start other agents, open workspaces and terminals, set up schedules and use the browser.
- Interactive chat: editable drafts, confirmation cards, choices and forms return answers to the original chat. Unsent drafts persist per device across chats, rooms and plugin switches, with a synchronous web mirror for surfaces that unload before the device-settings save lands. While a bot is working, new messages queue in the host's plugin data, so every connected device sees the same queue; each queued message has a Steer action that adds only that message to the current turn, and Stop cancels the turn. Message blocks keep your messages on the right with the user portrait selected in Bot Chat settings, and bot replies on the left with the bot's avatar beside them; quote and save actions sit outside the block. A sent message appears at once, then is replaced by the daemon's timeline entry when that arrives; steered messages stay visible even when the daemon injects them without a timeline row. After a timeline replacement, long transcripts rebuild only the latest 400 entries and load older pages on demand, so a model switch does not stall the chat. Attachments work the same in browsers and on phones: the app's native document picker feeds the same composer, images and text stay inline, and other files upload to the bot's host. Each reply's thinking and tool steps fold into one expandable process row (folded by default, configurable in Bot Chat settings), search results show source cards, and handoff cards show another bot's progress. A handoff from inside a room runs in that room's topic and never opens a private chat for a member; only work handed to a bot outside the room opens a private delegation chat, which stays out of that bot's chat list. Quoted messages show as a compact block above the reply and can be saved for later in private chats and rooms.
- Status colors share one vocabulary across the sidebar, team map, task ledger and routine cards: blue = working or in progress, green = done, ready to review or connected, amber = waiting for the user, red = failed or blocked, grey = idle, paused or stopped.
- Language: the whole surface follows Paseo's app language, with English and Chinese (`zh`, `zh-CN`) resources; other locales fall back to English.
- Each bot's seed selects one of five 3D robots in twelve colour palettes. Transparent portraits fill their slots in both light and dark themes. Group-chat mosaics use each member's current avatar. Teams use geometric marks and pinned chats use pixel icons. Bot Chat settings offers three transparent user portraits, with portrait 1 as the default for existing settings. Set a custom image URL or upload a picture on the web. Shape controls the crop of custom pictures and pinned chat icons. If a custom picture fails to load, its built-in avatar takes its place.
- Navigation: one Bots entry in Paseo's sidebar, with search and pinned bots inside the Bots list. Clicking a bot opens its latest chat and clicking a room opens its latest topic; the chevron expands the full chat or topic list. The Bots header has New bot and list options (Manage routines, display preferences); the footer switches teams, imports or exports a team file, and opens Skills & Tools and Bot Chat settings.
- Unread: the Bots sidebar entry shows how many bot chats and group topics have a reply you haven't opened. Opening a chat or topic marks it read; permission requests and errors count too, and turn the badge red. A blue ring on a bot or room avatar, or a blue dot on a topic, marks an agent that is working. Paseo's Bot Chat sidebar entry shows a blue ring while any chat is working and a green dot when a reply is ready.

## Architecture

- `shared/` holds pure schemas and domain logic: bot, room, routine, queue and proposal rules, text/time helpers, and the offline image selection and rendering rules. It has no React and no Paseo API.
- `server/` owns the plugin RPC surface, MCP tools, scheduler, relay, memory and legacy import. Settings are read-only here; writes go through the client settings document.
- `client/` is the React Native surface. Paseo's SDK supplies Markdown, settings cards and navigation primitives; the plugin does not carry its own Markdown parser.
- `client/sidebar/` holds the bot, chat, room and status rows; `client/bots/` holds the surface's navigation, drafts, room actions, bot actions and menus. `BotSidebar` and `BotsSurface` stay as composition roots instead of owning every row and action.
- `client/chat/` shares the composer primitives: `useAttachmentUpload` reads, classifies and uploads files once; `host-queue` mirrors the in-memory chat and room queues through the plugin's host data so all devices share them; `useQueueDrain` sends one queued message at a time and requeues failures.
- Chat text is rendered by Paseo. `shared/text.ts` only strips standalone `---` rules and caps very long messages before rendering.
- `shared/robot-portrait.ts` selects one of 60 transparent 192×192 PNGs in `assets/avatars/`, embedded in `client/robot-art.ts` for offline clients. `shared/team-emblem.ts` generates geometric team SVGs. `shared/bot-avatar.ts` draws the pixel faces for pinned-chat markers. `assets/icon.svg` and `client/brand-icon.ts` share the plugin mark, with a PNG for the plugin manifest.
- `client/user-art.ts` embeds the three offline user portraits in `assets/avatars/`. The host-scoped Bot Chat UI settings store the selected portrait. `client/workbench-theme.ts` selects the light or dark workbench palette from Paseo appearance.

## Setup

Requires Paseo 0.18.2 or newer. Bots run on the agent providers already set up on the host, such as Claude Code or Codex. Scheduled routines run while the daemon is running, even when the app is closed, and support explicit time zones.

For connected apps, open Skills & Tools in the Bots screen and sign in to Composio in your browser. Bots uses your personal Composio project and its app connections. Credentials stay on the Paseo host: bots reach Composio through a local relay that only allows the apps and tools you switched on for each bot.

Remote MCP servers support browser OAuth sign-in, automatic token refresh and optional pre-registered client credentials. Choose OAuth in the server's Authentication setting, then Connect. Credentials stay on this host; Disconnect removes them and blocks the connection. A full callback URL can finish sign-in when the browser is on another device.

## Data and permissions

Bot settings, memory, logs, skills and MCP server definitions are stored on the Paseo host. A bot's instructions, memory, prompts and tool results go to the agent provider it runs on, and app tool calls go to Composio. A bot can create, edit and delete bots, teams, rooms, routines, skills and MCP servers once you apply the changes it proposes; `get_setup` includes the shared guide for those operations. Shell commands you have allowed for a bot run again in the same folder without asking.

Built-in avatars render offline from artwork and code bundled with the plugin.

## Bot Chat data and network

- Bot definitions and UI state: `~/.paseo/plugin-settings/paseo-bot-chat`.
- External chat bindings and their conversation-to-chat map: `~/.paseo/plugin-data/paseo-bot-chat/channels.json`, mode 0600. Secrets are never returned by the settings RPC and never written to `bots.json`.
- Unread read markers are part of that host settings document.
- Bot folders, memory, skills and uploads: `~/.paseo/plugin-data/paseo-bot-chat`.
- Room task ledger: `~/.paseo/plugin-data/paseo-bot-chat/group-tasks.json`.
- Queued private and room messages: `~/.paseo/plugin-data/paseo-bot-chat/chat-queues.json`.
- Legacy import reads `~/.paseo/plugin-settings/paseo-bots` and
  `~/.paseo/plugin-data/paseo-bots` once, on an explicit user action, and copies
  bot folders and skills into Bot Chat. The old installation is not modified.
- Imports from GitHub skill URLs, MCP servers, Composio, and configured external chat transports (WeCom, Feishu, and Telegram `api.telegram.org`) are the only network paths; credentials stay in the host stores and the browser sign-in flow. There is no telemetry and no hidden call to a Bot Chat service.
- Group topics are Paseo background agents. Their labels are
  `paseo-bot-team.bot` and `paseo-bot-team.group`; imported legacy chats keep their
  `paseo-bots.*` labels and are filtered from bot chat lists by label.
