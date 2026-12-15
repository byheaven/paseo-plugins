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

describe("typeScale", () => {
  it("falls back to Paseo native desktop and mobile baselines when theme.fontSize is absent", () => {
    const desktop = typeScale(BASE_THEME, false);
    expect(desktop.base).toBe(14);
    expect(desktop.sm).toBe(13);
    expect(desktop.caption).toBe(12);
    expect(desktop.badge).toBe(11);
    expect(desktop.content).toBe(15);
    expect(desktop.lg).toBe(16);
    expect(desktop.xl).toBe(18);
    expect(desktop.code).toBe(12.5);
    expect(desktop.lineHeight(desktop.base)).toBe(20);

    const mobile = typeScale(BASE_THEME, true);
    expect(mobile.base).toBe(15);
    expect(mobile.sm).toBe(14);
    expect(mobile.caption).toBe(13);
    expect(mobile.badge).toBe(12);
  });

  it("scales proportionally from Paseo runtime theme.fontSize and enforces legibility floors", () => {
    const enlarged = typeScale(
      {
        ...BASE_THEME,
        fontSize: { sm: 16, base: 17, lg: 19, xl: 21, content: 18, code: 15 },
      } as PluginTheme,
      false,
    );
    expect(enlarged.base).toBe(17);
    expect(enlarged.sm).toBe(16);
    expect(enlarged.caption).toBe(15);
    expect(enlarged.badge).toBe(14);
    expect(enlarged.content).toBe(18);
    expect(enlarged.lg).toBe(19);
    expect(enlarged.code).toBe(15);

    const tiny = typeScale(
      {
        ...BASE_THEME,
        fontSize: { sm: 10, base: 11 },
      } as PluginTheme,
      false,
    );
    expect(tiny.badge).toBe(11);
    expect(tiny.caption).toBe(11.5);
    expect(tiny.code).toBe(11.5);
  });
});
