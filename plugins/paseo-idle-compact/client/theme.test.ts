import { describe, expect, it } from "bun:test";
import type { PluginTheme } from "@getpaseo/plugin";
import { typeScale } from "./theme";

const BASE_THEME: PluginTheme = {
  colors: {
    surface0: "#111317",
    surface1: "#181b21",
    surface2: "#222630",
    border: "#2c313d",
    foreground: "#f4f6fa",
    foregroundMuted: "#9aa4b5",
    accent: "#4f86f7",
    accentForeground: "#ffffff",
    statusSuccess: "#34c759",
    statusWarning: "#f5a623",
    statusDanger: "#ff453a",
  },
};

describe("idle-compact typeScale", () => {
  it("falls back cleanly to Paseo defaults when theme.fontSize is omitted", () => {
    const desktop = typeScale(BASE_THEME, false);
    expect(desktop.base).toBe(14);
    expect(desktop.sm).toBe(13);
    expect(desktop.caption).toBe(12);
    expect(desktop.badge).toBe(11);
    expect(desktop.title2xl).toBe(22);
    expect(desktop.title3xl).toBe(26);
    expect(desktop.hero).toBe(45);

    const mobile = typeScale(BASE_THEME, true);
    expect(mobile.base).toBe(15);
    expect(mobile.sm).toBe(14);
    expect(mobile.title2xl).toBe(20);
  });

  it("tracks runtime theme.fontSize overrides and respects minimum legibility floors", () => {
    const large = typeScale(
      {
        ...BASE_THEME,
        fontSize: { sm: 15, base: 16, lg: 18, xl: 20, "2xl": 24, "3xl": 28, "4xl": 48, code: 14 },
      } as PluginTheme,
      false,
    );
    expect(large.base).toBe(16);
    expect(large.sm).toBe(15);
    expect(large.caption).toBe(14);
    expect(large.badge).toBe(13);
    expect(large.title2xl).toBe(24);
    expect(large.title3xl).toBe(28);
    expect(large.hero).toBe(48);
    expect(large.code).toBe(14);

    const small = typeScale(
      {
        ...BASE_THEME,
        fontSize: { sm: 10, base: 11 },
      } as PluginTheme,
      false,
    );
    expect(small.badge).toBe(11);
    expect(small.caption).toBe(11.5);
  });
});
