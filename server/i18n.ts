/**
 * Language of the messages this plugin sends to WeCom, Feishu and Telegram.
 * The client reports Paseo's locale; until then (or for any other locale)
 * messages are in English. No persistence: a daemon restart starts fresh.
 */
export type ExternalLocale = "en" | "zh";

let locale: ExternalLocale = "en";

/** English source text is the key; the value is the Chinese literal it replaced. */
const ZH: Readonly<Record<string, string>> = {
  "Available commands:": "可用命令：",
  "Page {{page}} of {{total}}": "第 {{page}}/{{total}} 页",
  "The room bound to this external bot no longer exists.": "这个外部机器人绑定的群聊已不存在。",
  "This room has no bot to reply.": "这个群聊没有可回复的 bot。",
  "The bot bound to this external bot no longer exists or is archived.": "这个外部机器人绑定的 bot 已不存在或已归档。",
  "Quoted message:": "引用消息：",
  "(no text content)": "（无文字内容）",
  "/chats — list rooms": "/chats — 列出群聊",
  "/bots — list bots": "/bots — 列出 bot",
  "/chats 2 or /bots 2 — choose a scope": "/chats 2 或 /bots 2 — 选择范围",
  "/topics — list all topics in the chosen scope": "/topics — 列出所选范围内的全部话题",
  "/topic 2 — choose topic 2": "/topic 2 — 选择第 2 个话题",
  "/current — show the current scope and topic": "/current — 查看当前范围和话题",
  "/new — start a new private chat with the selected bot": "/new — 在选中的 bot 下开新私聊",
  "Once you've picked a topic, just send a message. To change scope, send /chats or /bots again, then /topic.": "选好话题后直接发消息；换范围重新 /chats 或 /bots，再 /topic。",
  "Room": "群聊",
  "Private chat": "私聊",
  "Available topics:": "可选话题：",
  "Current topic:": "当前话题：",
  "Current: no topic selected": "当前：还没有选择话题",
  "Reply with a number such as 1, 2 or 3 to choose, or send /topic 1.": "直接回复数字 1、2、3 选择；也可以发 /topic 1。",
  "This scope has no topics yet; create a chat or room topic in Paseo first.": "这个范围还没有话题；先在 Paseo 里创建聊天或群聊话题。",
  "Rooms:": "群聊：",
  "Bots:": "Bots：",
  "Reply with a number or /{{command}} <number> to choose.": "回复数字或 /{{command}} 数字 选择。",
  "No options available.": "没有可选项。",
  "Untitled chat": "未命名聊天",
  "Untitled room": "未命名群聊",
  "Untitled topic": "未命名话题",
  "Untitled bot": "未命名 bot",
  "Needs your attention": "需要你处理",
  "Send failed — {{reason}}": "发送失败 — {{reason}}",
  "Already received; no need to click again.": "这个操作已经收到，无需重复点击。",
  "Received, working on it…": "已收到，正在处理…",
  "Processing failed — {{reason}}": "处理失败 — {{reason}}",
  "Selection failed — {{reason}}": "切换失败 — {{reason}}",
  "The chat this button came from no longer exists.": "这个按钮来自的 chat 已不存在。",
  "[External card action]": "【外部卡片操作】",
  "The user clicked the button \"{{action}}\" in {{platform}}.": "用户在 {{platform}} 点击了按钮「{{action}}」。",
  "Handle this action and send the result back to the original external conversation.": "请处理这个操作，并把结果作为回复发回原外部会话。",
  "Action received; it may take a while. You can check Paseo when it's done.": "已收到操作，但处理时间较长；完成后可在 Paseo 查看。",
  "Done.": "已处理。",
  "Finished.": "已完成。",
  "Processed.": "已处理完成。",
  "(received an image, but the download failed)": "（收到一张图片，但下载失败）",
  "(image)": "（图片）",
  "(image download failed)": "（收到图片，但下载失败）",
  "(some images failed to download)": "（有图片下载失败）",
  "This may take a while; I'll keep you posted when it's done.": "处理时间较长，完成后我会继续发消息。",
  "The plugin is restarting; I'll continue shortly.": "插件重启中，稍后继续。",
  "Tap a number to choose; use Previous/Next to page.": "点数字选择；上一页/下一页翻页",
  "Previous": "上一页",
  "Next": "下一页",
  "Action failed": "操作失败",
  "Page changed": "已翻页",
  "Switched": "已切换",
  "This button has expired; send a new message to get fresh buttons.": "这个按钮已过期，请重新发送消息获取新按钮。",
  "No scope selected": "未选择范围",
  "bot": " bot",
  "room": "群聊",
  "Current scope:": "当前范围：",
  "No topic selected. Send /topic to see the list.": "还没有选择话题。发送 /topic 查看列表。",
  "There is no topic {{index}}.": "没有第 {{index}} 个话题。",
  "Choose a bot with /bots first, then send /new to start a private chat.": "先用 /bots 选择一个 bot，再发 /new 开新私聊。",
  "New chat": "新会话",
  "OK, your next message will start a new private chat. Send /topic to cancel and switch.": "好的，下一条消息会开一个新的私聊。发送 /topic 可以取消并切换。",
  "No topic selected; choose one first.": "还没有选择话题；请先选一个。",
  "Choose a room": "选择群聊",
  "Choose a bot": "选择 Bot",
  "Selected {{kind}}: {{label}}": "已选择{{kind}}：{{label}}",
  "Choose a topic": "选择话题",
  "Choose a room with /chats or a bot with /bots, then send /topic.": "先用 /chats 选择群聊，或用 /bots 选择 bot，再发 /topic。",
  "The topic list is stale; send /topic again.": "话题列表已失效，请重新发送 /topic。",
  "Couldn't change page; send /topics again.": "无法翻页，请重新发送 /topics。",
  "This button is stale; send /topics again.": "这个按钮已失效，请重新发送 /topics。",
  "This topic is no longer in the list; send /topics again.": "这个话题已不在列表里，请重新发送 /topics。",
  "This topic doesn't belong to the current external conversation; send /topic again.": "这个话题不属于当前外部会话，请重新发送 /topic。",
  "The menu is stale; send /chats or /bots again.": "菜单已失效，请重新发送 /chats 或 /bots。",
  "This option is stale; send /chats or /bots again.": "这个选项已失效，请重新发送 /chats 或 /bots。",
  "Selected {{kind}}: {{label}}\nSend /topics to list topics.": "已选择{{kind}}：{{label}}\n发送 /topics 查看话题。",
  "Selected {{kind}}: {{label}}\nThis scope has no topics yet.": "已选择{{kind}}：{{label}}\n这个范围还没有话题。",
  "Switched to: {{kind}} · {{label}}": "已切换到：{{kind}} · {{label}}",
  "Recent context:": "最近上下文：",
  "Just send a message now; send /chats or /bots to change scope.": "现在直接发消息即可；发送 /chats 或 /bots 可以换范围。",
  "You: {{text}}": "你：{{text}}",
  "Reply: {{text}}": "回复：{{text}}",
  "This topic no longer exists; choose again.": "这个话题已经不存在了，请重新选择。",
  "The bot chat in this topic is archived or missing; choose again.": "这个话题里的 bot 会话已归档或不存在，请重新选择。",
  "This chat no longer exists; choose again.": "这个聊天已经不存在了，请重新选择。",
  "This chat is archived or doesn't belong to this bot; choose again.": "这个聊天已归档或不属于这个 bot，请重新选择。",
  "Still working; you can check Paseo's Bot Chat when it's done.": "还在处理中，完成后可在 Paseo 的 Bot Chat 里查看。",
  "Please handle the permission request in Paseo first; I'll continue after that.": "需要先在 Paseo 里处理权限确认，然后我会继续。",
};

export function setLocale(value: string): void {
  locale = /^zh(?:[-_]|$)/i.test(value) ? "zh" : "en";
}

export function getLocale(): ExternalLocale {
  return locale;
}

/** Resolve a message at send time, so a locale change takes effect immediately. */
export function t(text: string, values?: Record<string, string | number>): string {
  const template = locale === "zh" ? ZH[text] ?? text : text;
  return values ? template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name] ?? "")) : template;
}
