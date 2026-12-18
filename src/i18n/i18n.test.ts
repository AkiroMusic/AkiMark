import { describe, expect, it } from "vitest";
import { catalogKeys, useI18n, type Locale } from "./index";
import { TOOL_DEFS } from "../constants/tools";

const LOCALES: Locale[] = ["en", "zh-CN"];

describe("i18n 完整性", () => {
  it("两种语言包 key 集合完全一致（缺 key 会以裸 key 形式漏给用户）", () => {
    expect(new Set(catalogKeys("zh-CN"))).toEqual(new Set(catalogKeys("en")));
  });

  it("每个登记 key 都有非裸值译文（审查 A15：两包同时缺 key 的测试盲点修复）", () => {
    const { t, setLocale } = useI18n();
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const key of catalogKeys(locale)) {
        expect(t(key), `${locale} ${key}`).not.toBe(key);
      }
    }
  });

  it("TOOL_DEFS 每个工具标签在两种语言都有译文（tool.counter 此前两包同缺）", () => {
    const { t, setLocale } = useI18n();
    for (const locale of LOCALES) {
      setLocale(locale);
      for (const def of TOOL_DEFS) {
        expect(t(def.label), `${locale} ${def.label}`).not.toBe(def.label);
      }
    }
  });

  it("未知 key 原样返回（回退可见，而非抛错/空白）", () => {
    const { t } = useI18n();
    expect(t("definitely.not.a.key")).toBe("definitely.not.a.key");
  });

  it("setLocale 切换译文", () => {
    const { t, setLocale } = useI18n();
    setLocale("en");
    expect(t("settings.title")).toBe("Settings");
    setLocale("zh-CN");
    expect(t("settings.title")).toBe("设置");
  });
});
