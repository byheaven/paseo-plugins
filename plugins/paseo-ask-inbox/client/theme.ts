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
