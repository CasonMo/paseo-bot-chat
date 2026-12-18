# Telegram no External Chat

Sources:

- [.design/telegram-external-chat.md](../.design/telegram-external-chat.md) - **binding for the interface**: third platform in the persisted enum, global binding field, long-polling adapter, in-memory callback tokens, External chat screen states and three-platform copy.
- [.tasks/telegram-external-chat.md](../.tasks/telegram-external-chat.md) - 45 criteria, 7 slices, States, Out of scope, Swept and the two assumed Telegram values (24 h token validity, 1000 entries, `@username` account).
- [docs/EXTERNAL_CHAT.md](../docs/EXTERNAL_CHAT.md) - existing command, subscription and proactive notification behavior that Telegram must match.
- [README.md](../README.md), [OVERVIEW.md](../OVERVIEW.md), [paseo-plugin.json](../paseo-plugin.json) - public description and credential-storage guarantees that must stay in sync.
- [shared/channels.ts](../shared/channels.ts), [server/channel-store.ts](../server/channel-store.ts), [server/channel-manager.ts](../server/channel-manager.ts), [shared/activity.ts](../shared/activity.ts), [client/panel/ChannelsSection.tsx](../client/panel/ChannelsSection.tsx), [client/SettingsView.tsx](../client/SettingsView.tsx), [client/i18n.tsx](../client/i18n.tsx), [shared/bot-tools.ts](../shared/bot-tools.ts), [server/tools/channels.ts](../server/tools/channels.ts) - persisted schema, adapters/manager, redaction, UI and tool contracts.
- Telegram Bot API, https://core.telegram.org/bots/api and https://core.telegram.org/bots/api#inlinekeyboardbutton - `getMe`, `getUpdates` long polling, `sendMessage` 4096-character limit, `sendChatAction`, `answerCallbackQuery`, and 1-64 byte `callback_data`.
- [AGENTS.md](../AGENTS.md) - i18n with Chinese counterparts and identical placeholders, docs sync, `npm run typecheck`, `npm test`.

## Out of scope

- Telegram webhook mode - requires a public HTTPS endpoint the local plugin host deliberately does not have; the adapter uses long polling only.
- Telegram forum topic mapping to Paseo topics - no WeCom/Feishu equivalent and not parity.
- Receiving images from Telegram - Feishu does not receive images today either; only add if asked.
- Mini-apps, Telegram login and payments - outside the chat-channel model.
- Per-bot/per-room Telegram bindings or multiple Telegram bot accounts - the migration to one global binding per installation is final.
- Telegram Bot API rate-limit hardening beyond existing failure handling.

## Landing

Adds Telegram as the third value of the persisted channel platform enum and a nullable `telegram` credential on the global binding in `shared/channels.ts`/`server/channel-store.ts`, plus one long-polling adapter module `server/telegram-channel.ts` that emits the existing `ChannelInbound`/`ChannelCardAction` contracts. `server/channel-manager.ts` reuses its existing queue, command, subscription, menu and proactive delivery flow with one new platform branch; the UI reuses `SettingsSection`/`SettingsCard`/`SettingsInput`/`confirmDialog` and existing `t()` i18n; `send_external_message` keeps its name, input and output format.

| One-way door | Literal shape | Alternative rejected |
| --- | --- | --- |
| `ChannelPlatformSchema` / `ChannelBinding` gain Telegram | `z.enum(["wecom", "feishu", "telegram"])`; binding field `telegram: { token: string } \| null` default `null`; old files parse and are not rewritten | separate credential store or per-bot/room Telegram binding - splits the already-final global binding model |
| Telegram transport is long polling | adapter calls Bot API only through `getUpdates`; never `setWebhook` and exposes no HTTP endpoint | webhook - needs public HTTPS infrastructure the host intentionally lacks |
| Adapter reuses existing message/card contracts; manager owns routing/subscriptions | `TelegramChannel` emits `ChannelInbound`/`ChannelCardAction`; `ChannelManager` keeps queue, commands, subscriptions and delivery | Telegram-specific routing flow inside the adapter - duplicates commands/subscriptions and drifts |
| Buttons use short in-memory callback tokens | `callback_data` 1-64 byte opaque token mapped in memory to `{ agentId, action, text }` or a menu action; no persisted table | existing `encodeBotCardAction` `bot:<base64url>` - exceeds the 64-byte `callback_data` limit |
| One Telegram bot token per installation on the global binding | one nullable `telegram` field on the global binding; uniqueness by public bot id across bindings | multiple tokens or per-bot/room bindings - contradicts the final global-binding migration and single-account-per-platform model |
| Telegram token never leaves the host | stored only in `channels.json` mode `0600`; status exposes only `configured`/`state`/`account`/`error`; logs/errors pass `<digits>:<secret>` redaction | token in status/logs or `bots.json`/exports - a leak requires revoking the token and is not undone by revert |

- Nothing else in this change is hard to reverse.

## Checks

### S1 - ChannelPlatform · 2 files · 19 KB · ~5k

**C1** - A legacy `channels.json` without `telegram` parses without byte rewrite, `binding.telegram` defaults to `null`, and its status reports Telegram `{ configured: false, state: "off", account: null, error: null }`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C1 legacy channels file loads unchanged and reports Telegram off"`

**C2** - Saving a valid Telegram token persists `telegram: { token }` in `channels.json` mode `0600`, and the token string appears in neither `bots.json` nor an export
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C2 Telegram token persists only in 0600 channels.json never bots or export"`

**C3** - Saving a valid Telegram token makes the save response and `bots.channels.status` report `telegram.configured: true`, the real runtime state and `account` equal to the bot's public `@username`, with no token field
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C3 save and status return configured Telegram account without token"`

**C4** - Saving a token for a bot already bound in another binding is rejected with an error naming the conflicting binding and no token echo, leaving the other binding unchanged
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C4 duplicate Telegram bot save names conflicting binding without token"`

**C5** - Two concurrent saves binding the same Telegram bot to different bindings persist exactly one credential and return the conflict error to the other
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C5 concurrent same Telegram bot saves persist once and conflict once"`

**C6** - An empty or whitespace-only Telegram token in `bots.channels.save` is rejected with a validation error and leaves the binding unconfigured
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C6 empty or whitespace Telegram token save is rejected"`

**C7** - `bots.channels.remove` with `platform: "telegram"` nulls `binding.telegram`, removes that binding's Telegram subscriptions, and when all three platforms are null also removes its conversations; status returns configured false and state off
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C7 removing Telegram clears binding subscriptions conversations and status"`

**C8** - Replacing a binding's token with a different Telegram bot updates the field, drops that binding's Telegram subscriptions belonging to the old bot, and keeps WeCom/Feishu and other bindings' subscriptions
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C8 replacing Telegram bot drops old bot subscriptions only"`

### S2 - TelegramChannel · 2 files · 11 KB · ~3k

**C9** - Starting a valid Telegram account confirms identity with `getMe`, starts `getUpdates` long polling, and transitions `connecting` to `connected` once the identity is confirmed
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C9 Telegram start confirms getMe then long polls and becomes connected"`

**C10** - A Telegram adapter never calls `setWebhook` or registers a public endpoint; every update arrives through `getUpdates` long polling
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C10 Telegram only calls getUpdates and never setWebhook"`

**C11** - An invalid/revoked Telegram token rejected by the Bot API moves the adapter to `error` with a non-empty token-free message and no `setWebhook` call
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C11 invalid Telegram token enters error without token or setWebhook"`

**C12** - Telegram `<digits>:<secret>` tokens (including inside `api.telegram.org/bot<token>/...`) are redacted from adapter/manager errors, `console.*` output and `ChannelStatus.error`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C12 Telegram adapter errors and console output never contain token"`
Proof: `npm test -- tests/activity.test.ts -t "redactSecrets masks Telegram bot tokens"`

**C13** - A private Telegram message produces `ChannelInbound` with `id` equal to `update_id`, `conversationId` equal to chat id, `text` equal to message text and `quote` equal to reply text when present
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C13 private Telegram message emits ChannelInbound with update chat text and quote"`

**C14** - A group message addressed to the bot by mention, command or reply has the visible bot mention removed before command parsing (`@bot /chats` becomes `/chats` -> `{ kind: "chats" }`)
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C14 group mention is stripped before channel command parsing"`

**C15** - A group message that is not addressed to the bot (no mention, not a command, not a reply to the bot) is ignored and emits no `ChannelInbound`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C15 unaddressed group Telegram message is ignored"`

**C16** - A redelivered Telegram update with the same `update_id` is ignored and a new `update_id` is emitted normally
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C16 repeated Telegram update_id is emitted once"`

**C17** - For an accepted message the adapter best-effort sends `sendChatAction` "typing"; its failure is ignored and the message still reaches the manager without an extra user message
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C17 typing sendChatAction failure is ignored after message accepted"`

**C18** - A final Telegram send uses `sendMessage` to the origin chat, truncates text to at most 4096 characters, is escaped for a supported formatting mode (MarkdownV2) and strips ` ```ui ` / ` ```app ` fences
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C18 Telegram sendMessage truncates 4096 and escapes MarkdownV2 without code fences"`

**C19** - Stopping (`shutdown`) a Telegram account cancels the long-polling loop and aborts the in-flight request, with no further `getUpdates` call or leftover timer/process
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C19 Telegram shutdown aborts polling and stops further getUpdates"`

### S3 - ChannelManager · 1 file · 57 KB · ~14k

**C20** - `bots.channels.save`, `bots.channels.test` and `bots.channels.remove` start, restart or stop the Telegram adapter with the same settle wait as other platforms, and returned status reflects the real state without a stale entry
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C20 save test remove manage Telegram adapter lifecycle with settled status"`

**C21** - A Telegram message is queued under `telegram:<account>:<target>:<conversationId>` preserving per-conversation order, a conversation is stored with `platform: "telegram"` and Telegram public account id, replies use the Telegram adapter branch, and `/chats`, `/bots`, `/topics`, `/topic`, `/current`, `/new` plus normal messages follow the existing flow
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C21 Telegram inbound queues by platform account target conversation in order"`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C21 Telegram conversation persists platform account and replies through Telegram branch"`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C21 Telegram chat commands follow existing flows"`

**C22** - Selecting a topic in a Telegram conversation records a subscription with `platform: "telegram"`, Telegram `account`, `targetKind`, `targetId`, `externalChatId` and `agentId`; a later `send_external_message` from that agent delivers to the subscribed Telegram chat
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C22 Telegram topic selection records subscription and send_external_message delivers"`

**C23** - A room or pending-turn reply for a Telegram conversation uses that account's Telegram adapter to send to `externalChatId`, keeping the room `🤖 <member>` prefix and the inbound-message fallback on error
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C23 Telegram room reply uses adapter with member prefix"`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C23 Telegram pending turn reply falls back to inbound message on error"`

**C24** - For a Telegram subscription `notifyAgent` sends text and inline keyboard via the Telegram adapter, increments `sent` per delivered conversation, preserves the 6-button limit, and on a missing account adapter increments `skipped` and records a token-free error
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C24 notifyAgent sends Telegram text with max six inline buttons"`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C24 notifyAgent skips missing Telegram adapter with token-free error"`

**C25** - If delivery to one Telegram subscription fails, `notifyAgent` increments `skipped`, records the message in `errors` without token, and continues delivering to remaining subscriptions
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C25 Telegram send failure skips with token-free error and delivers others"`

**C26** - `bots.channels.status` for a binding without Telegram or a target without binding includes `telegram: { configured: false, state: "off", account: null, error: null }`, matching `wecom`/`feishu`
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C26 empty channel status includes Telegram off"`

**C27** - A Telegram conversation's chat title, card action prompt and system suffix use platform label `Telegram`, with `channelSystemSuffix` saying the reply is sent through Telegram
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C27 Telegram platform label and system suffix name Telegram"`

### S4 - BotCardAction · 2 files · 57 KB · ~14k

**C28** - Rendering a Telegram proactive or menu card encodes each `callback_data` as a 1-64 byte short opaque token that does not contain the long `bot:<base64url>` key, is associated in memory with the original action, and keeps the 6-button limit
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C28 Telegram card buttons carry opaque callback_data within 64 bytes and six buttons"`

**C29** - Clicking a button with a valid token calls `answerCallbackQuery` to acknowledge and lets the manager execute the corresponding action (forward to the originating agent or switch page/scope), sending the result to the chat
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C29 Telegram valid callback callback answers and routes the original action"`

**C30** - The same repeated click (same token, agent, action and conversation) within the existing 30 s window executes once; the duplicate receives the existing duplicate acknowledgement `这个操作已经收到，无需重复点击。` without starting a new agent turn
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C30 duplicate Telegram button click within 30s acks duplicate once"`

**C31** - Clicking a Telegram menu button (`1`-`4`, previous or next) resolves the short token to the corresponding menu action and the manager applies the existing selection/pagination, returning the new card or change confirmation
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C31 Telegram menu button tokens resolve items and pagination"`

**C32** - An unknown token, an expired token (24 h validity assumption), or a token emitted before a plugin restart (map is memory-only) executes no action and starts no agent turn; the click receives only an `answerCallbackQuery` confirmation that the button expired and a new message is needed
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C32 unknown and expired Telegram callback tokens ack expiry without action"`

**C33** - While the process runs, the callback token map keeps at most 1000 entries dropping the oldest; an evicted token is treated as expired
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C33 Telegram callback token map evicts oldest beyond 1000 as expired"`

### S5 - ChannelsSection · 3 files · 100 KB · ~25k

**C34** - Opening `Bot Chat settings -> External chat` without a Telegram binding renders a `Telegram` section with a secret token field, status `Not configured`, and guidance to get the token from `@BotFather`
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C34 ChannelsSection renders Telegram secret field Not configured and BotFather hint"`

**C35** - While the Telegram token field is empty the section's `Save` button is disabled; when filled and pressed, the client calls `bots.channels.save` with `telegram: { token }`
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C35 Telegram Save disabled while empty and saves token"`

**C36** - On successful Telegram token save the secret field clears, toast `Telegram connection saved.` appears, the field placeholder becomes `Saved; leave blank to keep`, and status shows `Connected as {{account}}` (or `Connecting…`/`Connection failed`) without the token
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C36 Telegram save success clears field shows toast placeholder and status"`

**C37** - Resending a saved Telegram token with the field blank calls `bots.channels.save` with `telegram: { token: undefined }` and keeps the saved token, as WeCom/Feishu do
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C37 blank Telegram resend sends undefined token and keeps saved token"`

**C38** - Pressing `Test connection` in the Telegram section calls `bots.channels.test` for the binding, restarts the adapter connection, and updates displayed status to `Connected as {{account}}` or `Connection failed` with a token-free error
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C38 Telegram Test connection calls test and updates status"`

**C39** - Pressing `Remove Telegram` shows a destructive confirmation dialog (`confirmDialog` with `destructive: true`) with removal title/message; only after confirming does the client call `bots.channels.remove` with `platform: "telegram"`, and the section returns to unconfigured with empty field and disabled `Save`
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C39 Remove Telegram confirms destructive dialog then removes and resets"`

**C40** - If the status, save, test or remove RPC fails, the section shows the message in the existing error block without the token and disables controls while the action is busy
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C40 Telegram RPC failure shows token-free error and busy disables controls"`

**C41** - Every new visible UI string goes through `t()` with a Chinese (`zh`) counterpart and identical `{{placeholders}}`; `SettingsView` External chat copy and `ChannelsSection` Topics copy name all three platforms (WeCom, Feishu, Telegram)
Proof: `npm test -- tests/telegram-external-chat-ui.test.tsx -t "C41 Telegram UI strings have zh translations and copy names three platforms"`

### S6 - send_external_message · 2 files · 7 KB · ~2k

**C42** - The `send_external_message` description and `externalChatPrompt()` both cite Telegram alongside WeCom and Feishu, while tool name `send_external_message`, input `{ text, buttons }` and output format `Sent to N external chat(s).` stay unchanged
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C42 send_external_message description and prompt cite Telegram with unchanged contract"`

**C43** - When `send_external_message` finishes with no delivered conversation (`sent === 0`), its failure message guides selecting a topic in Telegram (all three platforms) and preserves the first error detail; success count text does not change
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C43 zero sent send_external_message guides three platforms and keeps first error"`

### S7 - External chat documentation · 4 files · 28 KB · ~7k

**C44** - `docs/EXTERNAL_CHAT.md` explains obtaining a Telegram bot token from `@BotFather`, saving it on the global binding, long polling without webhook, and addressing the bot in groups by mention; its command and proactive notification tables include Telegram and do not claim only WeCom/Feishu
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C44 EXTERNAL_CHAT guide documents Telegram setup long polling and commands"`

**C45** - `README.md`, `OVERVIEW.md`, `docs/EXTERNAL_CHAT.md` and `paseo-plugin.json` describe all three platforms consistently; none claims External Chat only serves WeCom/Feishu
Proof: `npm test -- tests/telegram-external-chat.test.ts -t "C45 release docs and manifest describe all three platforms consistently"`

## Swept

- validation: C6, C11
- failure modes: C11, C25, C40
- idempotency and retry: C16, C30
- authorization: existing - host RPC boundary in `index.server.ts` and conversation ownership labels (`ownedByConversation`) are unchanged; no new role, permission or endpoint
- concurrency and ordering: C5, C21
- data lifecycle: C1, C7, C8, C32
- external-dependency failure: C11, C25
- state transitions: C9, C11, C20
- observability: C3, C12, C26

## Coverage

| Set (size) | Member -> proof | Unproven |
| --- | --- | --- |
| `ChannelPlatformSchema` platform values (3) | `wecom` C26/C45 · `feishu` C26/C45 · `telegram` C1-C8/C26/C45 | - |
| Telegram Bot API methods (5 used, 1 forbidden) | `getMe` C9/C11 · `getUpdates` C9/C10/C19 · `sendMessage` C18/C24 · `sendChatAction` C17 · `answerCallbackQuery` C29/C32 · `setWebhook` never C10/C11 | - |
| Telegram token leak destinations (6) | `channels.json` C2 · `bots.json` C2 · export C2 · save/status RPC C3 · logs/console C12 · errors C4/C11/C25 | - |
| Telegram connection states (4) | `connecting` C9/C20 · `connected` C3/C9/C20 · `error` C11/C20 · `off` C1/C7/C26 | - |
| Telegram group message dispositions (4) | mention C14 · command C14 · reply-to-bot C14 · unaddressed ignored C15 | - |
| Telegram card button kinds (2) | bot action `{agentId,action,text}` C28/C29 · menu action C31 | - |
| Telegram menu actions (6) | `1` C31 · `2` C31 · `3` C31 · `4` C31 · previous C31 · next C31 | - |
| Invalid/expired Telegram callback causes (4) | unknown C32 · expired 24 h C32 · pre-restart memory-only C32 · evicted over 1000 C33 | - |
| Telegram button limit (2) | up to 6 kept C28/C24 · overflow dropped C24 | - |
| Telegram status text branches (4) | `Not configured` C34 · `Connected as {{account}}` C36/C38 · `Connecting…` C36 · `Connection failed` C36/C38 | - |
| Telegram UI RPC failures (4) | status C40 · save C40 · test C40 · remove C40 | - |
| Telegram tool/prompt destinations (3) | WeCom C42/C43 · Feishu C42/C43 · Telegram C42/C43 | - |
| Telegram proactive delivery parts (3) | text C24 · inline keyboard C24 · callback token C28 | - |
| Telegram platform surface labels (4) | chat title C27 · card action prompt C27 · system suffix C27 · External chat/Topics copy C41 | - |

- Claims naming a status code, route or response shape: C2, C3, C4, C6, C7, C20, C26, C32, C38, C40, C43 - each has a proof crossing the RPC, HTTP or rendered-UI boundary it names.
- No other check claims more than the single case its proof exercises.
