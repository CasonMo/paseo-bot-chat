const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

/**
 * Chat replies often use `---` as a separator. Paseo renders it as a full-width
 * rule inside the message block; drop standalone rules but keep them in code.
 */
export function stripMarkdownRules(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let fence: { char: string; length: number } | null = null;
  return lines.map((line, index) => {
    // Fences may sit inside a list item or blockquote, e.g. "- ```yaml".
    const opening = /^ {0,3}(?:[-*+] +|\d+[.)] +|> ?)*\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      // Only a bare fence closes; ```lang inside a code block is code.
      if (new RegExp(`^ {0,3}${fence.char}{${fence.length},}[ \\t]*$`).test(line)) fence = null;
      return line;
    }
    if (opening) {
      const marker = opening[1]!;
      fence = { char: marker[0]!, length: marker.length };
      return line;
    }
    if (!RULE.test(line)) return line;
    // Title + --- is a setext heading, not a horizontal rule.
    if (/^ {0,3}-{3,}[ \t]*$/.test(line) && lines[index - 1]?.trim()) return line;
    return "";
  }).join("\n");
}

/** Paseo caps what it renders of one assistant message (assistant-message-render-limit.ts). */
const ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT = 32_000;

export function capMessageForRender(message: string): { text: string; capped: boolean } {
  if (message.length <= ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT) return { text: message, capped: false };
  let end = ASSISTANT_MESSAGE_RENDER_CHARACTER_LIMIT;
  const code = message.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: message.slice(0, end), capped: true };
}

export function utf8ByteLength(message: string): number {
  let bytes = 0;
  for (let index = 0; index < message.length; index += 1) {
    const code = message.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < message.length) {
      const next = message.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
