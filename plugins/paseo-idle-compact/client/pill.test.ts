import { describe, expect, it, mock } from "bun:test";
import type { PillTone } from "./format";

mock.module("react-native", () => ({
  View: (props: Record<string, unknown>) => props,
}));
mock.module("@getpaseo/plugin/client/ui", () => ({
  ComposerPill: () => null,
}));
mock.module("@getpaseo/plugin/client", () => ({
  useAgent: () => null,
}));

const { createDangerDotIcon, resolveCachePillIcon } = await import("./pill");

describe("idle-compact Dark Cockpit pill icon", () => {
  it("keeps every routine telemetry tone monochrome and lights red only on failure", () => {
    const dangerIcon = createDangerDotIcon("#ff453a");
    const routineTones: readonly PillTone[] = [
      "hot",
      "warm",
      "cold",
      "running",
      "scheduled",
      "compacted",
      "dry_run",
    ];
    for (const tone of routineTones) {
      expect(resolveCachePillIcon(tone, dangerIcon)).toBe("Minimize2");
    }
    expect(resolveCachePillIcon("danger", dangerIcon)).toBe(dangerIcon);

    const rendered = dangerIcon({ size: 13, color: "#888" }) as {
      props: { children: { props: { style: { backgroundColor: string; width: number; height: number } } } };
    };
    expect(rendered.props.children.props.style.backgroundColor).toBe("#ff453a");
    expect(rendered.props.children.props.style.width).toBe(8);
    expect(rendered.props.children.props.style.height).toBe(8);
  });
});
