import { describe, expect, test } from "bun:test";
import { exportConfigJson, parseConfigImport } from "../client/config-edit";
import { isIsolatedRuntimeAlertsInvalid } from "../shared/runtime-alerts";
import {
  DEFAULT_SMART_ROUTER_CONFIG,
  smartRouterSettingsSchema,
  tryParseSmartRouterConfig,
} from "../shared/settings";

describe("smart-router runtimeAlerts settings isolation", () => {
  test("malformed runtimeAlerts isolates cleanly at BOTH SDK schema parseAsync and tryParseSmartRouterConfig boundaries", async () => {
    const raw = {
      routes: [
        {
          id: "feature",
          name: "Feature",
          candidates: [{ provider: "antigravity", model: "gemini-4-neon", tier: "primary" }],
        },
      ],
      policy: { weeklyCutoffPct: 97, requireChildBillingProtection: true },
      runtimeAlerts: { enabled: "bad-bool", consecutiveThreshold: 1 },
    };
    // Paseo server settings loader runs schema.parseAsync directly before plugin hooks see values.
    const sdkParsed = await smartRouterSettingsSchema.parseAsync(raw);
    expect(sdkParsed.runtimeAlerts.enabled).toBe(false);
    expect(sdkParsed.routes[0]?.id).toBe("feature");
    expect(sdkParsed.policy.weeklyCutoffPct).toBe(97);
    expect(isIsolatedRuntimeAlertsInvalid(sdkParsed.runtimeAlerts)).toBe(true);

    const resAfterSdk = tryParseSmartRouterConfig(sdkParsed);
    expect(resAfterSdk.ok).toBe(true);
    expect(resAfterSdk.runtimeAlertsInvalid).toBe(true);
    expect(resAfterSdk.config.runtimeAlerts.enabled).toBe(false);

    const res = tryParseSmartRouterConfig(raw);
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
