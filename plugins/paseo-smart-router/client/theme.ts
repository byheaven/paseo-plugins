import type { PluginHostProps } from "@getpaseo/plugin/client";

export type Theme = PluginHostProps["theme"];
export type ThemeColors = Theme["colors"];
export type Tone = "accent" | "success" | "warning" | "danger" | "muted";

type FontScaleKey = "sm" | "base" | "lg" | "xl";

export interface TypeScale {
  caption: number;
  sm: number;
  base: number;
  lg: number;
  xl: number;
}

// Newer apps expose `theme.fontSize`; the published contract does not type it yet.
export function typeScale(theme: Theme): TypeScale {
  const scale = (theme as Theme & { fontSize?: Partial<Record<FontScaleKey, number>> }).fontSize;
  const sm = scale?.sm ?? 13;
  return {
    caption: Math.max(11, sm - 1.5),
    sm,
    base: scale?.base ?? 14,
    lg: scale?.lg ?? 16,
    xl: scale?.xl ?? 18,
  };
}

export function toneColor(colors: ThemeColors, tone: Tone): string {
  switch (tone) {
    case "accent":
      return colors.accent;
    case "success":
      return colors.statusSuccess;
    case "warning":
      return colors.statusWarning;
    case "danger":
      return colors.statusDanger;
    case "muted":
      return colors.foregroundMuted;
  }
}

function parseRgb(color: string): [number, number, number] | null {
  const value = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value);
  if (hex) {
    const digits = hex[1]!;
    if (digits.length === 3) {
      return [0, 1, 2].map((i) => Number.parseInt(digits[i]! + digits[i]!, 16)) as [
        number,
        number,
        number,
      ];
    }
    return [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16)) as [
      number,
      number,
      number,
    ];
  }
  const rgb = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)\s*[, ]\s*(\d+(?:\.\d+)?)/i.exec(value);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return null;
}

/** A translucent wash of `color`, or `fallback` when the theme color is not plain RGB. */
export function tint(color: string, alpha: number, fallback: string): string {
  const rgb = parseRgb(color);
  if (!rgb) return fallback;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}
