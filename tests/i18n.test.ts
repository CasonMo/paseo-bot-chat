import { afterEach, describe, expect, it, vi } from "vitest";
import { getLocale, PT, setLocale, t, ZH } from "../server/i18n";

afterEach(() => setLocale("en"));

describe("server external-chat locale", () => {
  it("only uses the first client locale unless the owner pins another language", async () => {
    vi.resetModules();
    const { reportInitialLocale, setLocale, getLocale } = await import("../server/i18n");
    reportInitialLocale("pt-BR");
    reportInitialLocale("zh");
    expect(getLocale()).toBe("pt");
    setLocale("zh");
    reportInitialLocale("en");
    expect(getLocale()).toBe("zh");
  });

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

  it("uses Brazilian Portuguese when the host reports a Portuguese locale", () => {
    setLocale("pt-BR");
    expect(getLocale()).toBe("pt");
    expect(t("Available commands:")).toBe("Comandos disponíveis:");
    setLocale("pt");
    expect(getLocale()).toBe("pt");
    expect(t("Available commands:")).toBe("Comandos disponíveis:");
    setLocale("pt_PT");
    expect(getLocale()).toBe("pt");
  });

  it("interpolates values in Portuguese", () => {
    setLocale("pt-BR");
    expect(t("Page {{page}} of {{total}}", { page: 2, total: 5 })).toBe("Página 2 de 5");
  });

  it("keeps the Portuguese dictionary in key and placeholder parity with Chinese", () => {
    const placeholders = (value: string) => [...value.matchAll(/\{\{(\w+)\}\}/g)].map((match) => match[1]).sort();
    for (const [key, chinese] of Object.entries(ZH)) {
      const portuguese = PT[key];
      expect(portuguese, `missing Portuguese translation for ${key}`).toBeDefined();
      expect(placeholders(portuguese!)).toEqual(placeholders(chinese));
    }
  });
});
