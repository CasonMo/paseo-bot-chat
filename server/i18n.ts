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
