import { afterEach, describe, expect, it } from "vitest";
import { getLocale, setLocale, t } from "../server/i18n";

afterEach(() => setLocale("en"));

describe("server external-chat locale", () => {
  it("defaults to English before any locale is reported", () => {
    expect(getLocale()).toBe("en");
    expect(t("Available commands:")).toBe("Available commands:");
  });

  it("uses Chinese when the host reports a Chinese locale", () => {
    setLocale("zh");
    expect(t("Available commands:")).toBe("可用命令：");
    setLocale("zh-CN");
    expect(t("Available commands:")).toBe("可用命令：");
  });

  it("falls back to English for unknown locales", () => {
    setLocale("fr");
    expect(getLocale()).toBe("en");
    expect(t("Available commands:")).toBe("Available commands:");
  });

  it("interpolates values in both languages", () => {
    expect(t("Page {{page}} of {{total}}", { page: 2, total: 5 })).toBe("Page 2 of 5");
    setLocale("zh");
    expect(t("Page {{page}} of {{total}}", { page: 2, total: 5 })).toBe("第 2/5 页");
  });

  it("returns a key with no translation unchanged", () => {
    expect(t("A key with no translation")).toBe("A key with no translation");
  });
});
