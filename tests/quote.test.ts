import { describe, expect, it, vi } from "vitest";

vi.mock("../client/i18n", () => ({ t: (key: string) => key }));

import { quotePrefix, splitQuotedText } from "../client/chat/quote";

describe("quoted messages", () => {
  it("splits a leading blockquote from the reply body", () => {
    expect(splitQuotedText("> Bot replied:\n> hello\n> **world**\n\nmy reply")).toEqual({ label: "Bot replied", text: "hello\n**world**", body: "my reply" });
  });

  it("recognizes Japanese and Korean quote labels", () => {
    expect(splitQuotedText("> あなたのメッセージ:\n> こんにちは\n\nreply")).toEqual({ label: "あなたのメッセージ", text: "こんにちは", body: "reply" });
    expect(splitQuotedText("> ボットの返信:\n> 回答\n\nreply")).toEqual({ label: "ボットの返信", text: "回答", body: "reply" });
    expect(splitQuotedText("> 내가 작성:\n> 안녕하세요\n\nreply")).toEqual({ label: "내가 작성", text: "안녕하세요", body: "reply" });
    expect(splitQuotedText("> 봇의 답장:\n> 답변\n\nreply")).toEqual({ label: "봇의 답장", text: "답변", body: "reply" });
  });

  it("builds the Markdown prefix sent to the bot", () => {
    expect(quotePrefix({ text: "hello", role: "assistant" })).toBe("> Bot replied:\n> hello\n\n");
  });
});
