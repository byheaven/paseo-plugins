import type { PluginTheme } from "@getpaseo/plugin";

type PaseoFontScaleKey = "sm" | "base" | "lg" | "xl" | "2xl" | "3xl" | "4xl" | "content" | "code";

type ThemeWithFontSize = PluginTheme & {
  readonly fontSize?: Partial<Record<PaseoFontScaleKey, number>>;
};

export interface TypeScale {
  /** Smallest pill/axis/tag size; clamped to >= 11 for legibility. */
  readonly badge: number;
  /** Captions, chart labels, and muted footnotes. */
  readonly caption: number;
  /** Secondary labels, controls, and table values. */
  readonly sm: number;
  /** Primary UI text and card titles. */
  readonly base: number;
  /** Emphasized body values. */
  readonly content: number;
  /** Subheadings and compact stat cards. */
  readonly lg: number;
  /** Section headings and stat values. */
  readonly xl: number;
  /** Page title and prominent metrics. */
  readonly title2xl: number;
  /** Popover primary KPI metric. */
  readonly title3xl: number;
  /** Dashboard hero KPI metric. */
  readonly hero: number;
  /** Code/monospace identifiers. */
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
  const title2xl = validFontSize(raw?.["2xl"]) ?? roundHalf(base + (compact ? 5 : 8));
  const title3xl = validFontSize(raw?.["3xl"]) ?? roundHalf(base + 12);
  const hero =
    validFontSize(raw?.["4xl"]) ?? Math.round(base * (compact ? 2.6 : 3.2));
  const code = validFontSize(raw?.code) ?? Math.max(11.5, roundHalf(sm - 0.5));

  return {
    badge,
    caption,
    sm,
    base,
    content,
    lg,
    xl,
    title2xl,
    title3xl,
    hero,
    code,
    lineHeight: (size: number, ratio = 1.42) => Math.ceil(size * ratio),
  };
}
