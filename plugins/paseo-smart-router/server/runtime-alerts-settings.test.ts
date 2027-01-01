import { describe, expect, test } from "bun:test";
import { exportConfigJson, parseConfigImport } from "../client/config-edit";
import { DEFAULT_SMART_ROUTER_CONFIG, tryParseSmartRouterConfig } from "../shared/settings";

describe("smart-router runtimeAlerts settings isolation", () => {
  test("malformed runtimeAlerts disables alerts without resetting routing or billing settings", () => {
    const res = tryParseSmartRouterConfig({
      routes: [
        {
          id: "feature",
          name: "Feature",
          candidates: [{ provider: "antigravity", model: "gemini-4-neon", tier: "primary" }],
        },
      ],
      policy: { weeklyCutoffPct: 97, requireChildBillingProtection: true },
      runtimeAlerts: { enabled: "bad-bool", consecutiveThreshold: 1 },
    });
    expect(res.ok).toBe(true);
    expect(res.runtimeAlertsInvalid).toBe(true);
    expect(res.config.runtimeAlerts.enabled).toBe(false);
    expect(res.config.routes.length).toBe(1);
    expect(res.config.routes[0]?.id).toBe("feature");
    expect(res.config.policy.weeklyCutoffPct).toBe(97);
  });

  test("valid runtimeAlerts parses cleanly, defaults to disabled, and stays host-private on export/import", () => {
    const empty = tryParseSmartRouterConfig({});
    expect(empty.ok).toBe(true);
    expect(empty.runtimeAlertsInvalid).toBe(false);
    expect(empty.config.runtimeAlerts.enabled).toBe(false);

    const enabled = tryParseSmartRouterConfig({
      runtimeAlerts: {
        enabled: true,
        targetAgentId: "bot-target",
        targetServerId: "srv-target",
        windowMinutes: 60,
        consecutiveThreshold: 2,
      },
    });
    expect(enabled.ok).toBe(true);
    expect(enabled.runtimeAlertsInvalid).toBe(false);
    expect(enabled.config.runtimeAlerts.enabled).toBe(true);
    expect(enabled.config.runtimeAlerts.targetAgentId).toBe("bot-target");
    expect(enabled.config.runtimeAlerts.targetServerId).toBe("srv-target");

    const exported = JSON.parse(exportConfigJson(enabled.config)) as Record<string, unknown>;
    expect(exported.runtimeAlerts).toBeUndefined();

    const imported = parseConfigImport(
      JSON.stringify({ ...exported, runtimeAlerts: { enabled: false, targetAgentId: "other" } }),
      enabled.config,
    );
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.config.runtimeAlerts).toEqual(enabled.config.runtimeAlerts);
    }

    const intoDefault = parseConfigImport(exportConfigJson(enabled.config), DEFAULT_SMART_ROUTER_CONFIG);
    expect(intoDefault.ok).toBe(true);
    if (intoDefault.ok) {
      expect(intoDefault.config.runtimeAlerts).toEqual(DEFAULT_SMART_ROUTER_CONFIG.runtimeAlerts);
    }
  });
});
