export interface SplitQuotedText {
  label: string;
  text: string;
  body: string;
}

/** Splits the leading Markdown blockquote from a sent user message without depending on UI translations. */
export function splitQuotedText(text: string, fallbackLabel = "Quoted message"): SplitQuotedText | null {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (!lines[0]?.startsWith(">")) return null;
  let end = 0;
  while (end < lines.length && (lines[end]!.startsWith(">") || lines[end]!.trim() === "")) end++;
  const quoted = lines.slice(0, end).filter((line) => line.startsWith(">")).map((line) => line.replace(/^>\s?/, ""));
  if (!quoted.length) return null;
  let label = "";
  if (/^(You wrote|Bot replied|你写道|Bot 回复|あなたのメッセージ|ボットの返信|내가 작성|봇의 답장)[:：]?$/.test(quoted[0]!.trim())) label = quoted.shift()!.replace(/[:：]$/, "");
  const quote = quoted.join("\n").trim();
  if (!quote) return null;
  return { label: label || fallbackLabel, text: quote, body: lines.slice(end).join("\n").trim() };
}
