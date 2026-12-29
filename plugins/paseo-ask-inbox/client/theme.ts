import type { PluginTheme } from "@getpaseo/plugin";

type PaseoFontScaleKey = "sm" | "base" | "lg" | "xl" | "2xl" | "3xl" | "4xl" | "content" | "code";

type ThemeWithFontSize = PluginTheme & {
  readonly fontSize?: Partial<Record<PaseoFontScaleKey, number>>;
};

export interface TypeScale {
  /** Smallest pill/tag size; clamped to >= 11 so micro labels remain legible. */
  readonly badge: number;
  /** Timestamps, metadata lines, and nested group headers. */
  readonly caption: number;
  /** Secondary UI labels, buttons, filters, and list previews. */
  readonly sm: number;
  /** Primary UI text: sidebar headers, workspace/inbox titles, option labels. */
  readonly base: number;
  /** Long-form reading content: question prompts, replies, card copy. */
  readonly content: number;
  /** Card and modal titles. */
  readonly lg: number;
  /** Top-level screen headings. */
  readonly xl: number;
  /** Code and monospace diagnostics. */
  readonly code: number;
  readonly lineHeight: (size: number, ratio?: number) => number;
}

function validFontSize(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 8 && value <= 72
    ? value
    : undefined;
}

function roundHalf(value: number): number {
  return Math.round(value * 2) / 2;
}

export function typeScale(theme: PluginTheme, compact = false): TypeScale {
  // Newer Paseo apps expose runtime `theme.fontSize`; the published type lags behind.
  const raw = (theme as ThemeWithFontSize).fontSize;
  const base = validFontSize(raw?.base) ?? (compact ? 15 : 14);
  const sm = validFontSize(raw?.sm) ?? Math.max(12, roundHalf(base - 1));
  const caption = Math.max(11.5, roundHalf(sm - 1));
  const badge = Math.max(11, roundHalf(sm - 2));
  const content = validFontSize(raw?.content) ?? roundHalf(base + 1);
  const lg = validFontSize(raw?.lg) ?? roundHalf(base + 2);
  const xl = validFontSize(raw?.xl) ?? roundHalf(base + 4);
  const code = validFontSize(raw?.code) ?? Math.max(11.5, roundHalf(sm - 0.5));

  return {
    badge,
    caption,
    sm,
    base,
    content,
    lg,
    xl,
    code,
    lineHeight: (size: number, ratio = 1.42) => Math.ceil(size * ratio),
  };
}

export function formatShortWait(askedAt: number, nowMs: number): string {
  const mins = Math.max(0, Math.floor((nowMs - askedAt) / 60_000));
  if (mins < 1) return "刚刚";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const DARK_READABLE_ACCENT_TEXT = "#5fd38d";

function parseRgbChannels(color: string): [number, number, number] | null {
  const trimmed = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const raw = hex[1]!;
    if (raw.length === 3) {
      return [
        parseInt(raw[0]! + raw[0]!, 16),
        parseInt(raw[1]! + raw[1]!, 16),
        parseInt(raw[2]! + raw[2]!, 16),
      ];
    }
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ];
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/i.exec(trimmed);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

function relativeLuminance([r, g, b]: [number, number, number]): number {
  const toLinear = (channel: number) => {
    const s = Math.max(0, Math.min(255, channel)) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function wcagContrastRatio(fg: string, bg: string): number | null {
  const a = parseRgbChannels(fg);
  const b = parseRgbChannels(bg);
  if (!a || !b) return null;
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const lighter = Math.max(la, lb);
  const darker = Math.min(la, lb);
  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * Returns an accent foreground color with >= 4.5:1 contrast for small labels, badges, and text
 * buttons. Paseo's dark `colors.accent` is calibrated for filled button backgrounds (~2.6:1 as
 * small foreground text on dark surfaces), so dark surfaces lift to a legible emerald tint while
 * light surfaces keep `colors.accent` verbatim.
 */
export function isDarkTheme(theme: PluginTheme): boolean {
  const surface = parseRgbChannels(theme.colors.surface1) ?? parseRgbChannels(theme.colors.surface0);
  return Boolean(surface && relativeLuminance(surface) < 0.25);
}

export function accentTextColor(theme: PluginTheme): string {
  if (!isDarkTheme(theme)) {
    return theme.colors.accent;
  }
  const existingRatio = wcagContrastRatio(theme.colors.accent, theme.colors.surface1);
  if (existingRatio !== null && existingRatio >= 4.8) {
    return theme.colors.accent;
  }
  return DARK_READABLE_ACCENT_TEXT;
}
