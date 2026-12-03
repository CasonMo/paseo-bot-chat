import { describe, expect, it, vi } from "vitest";

vi.mock("../client/i18n", () => ({ t: (key: string) => key }));

import { quotePrefix, splitQuotedText } from "../client/chat/quote";

describe("quoted messages", () => {
  it("splits a leading blockquote from the reply body", () => {
    expect(splitQuotedText("> Bot replied:\n> hello\n> **world**\n\nmy reply")).toEqual({ label: "Bot replied", text: "hello\n**world**", body: "my reply" });
  });

  it("builds the Markdown prefix sent to the bot", () => {
    expect(quotePrefix({ text: "hello", role: "assistant" })).toBe("> Bot replied:\n> hello\n\n");
  });
});
