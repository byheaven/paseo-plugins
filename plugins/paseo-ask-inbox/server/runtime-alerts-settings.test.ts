import { describe, expect, test } from "bun:test";
import { isIsolatedRuntimeAlertsInvalid } from "../shared/runtime-alerts";
import { askInboxSettingsSchema, tryParseAskInboxConfig } from "../shared/settings";

describe("ask-inbox runtimeAlerts settings isolation", () => {
  test("malformed runtimeAlerts isolates cleanly at BOTH SDK schema parseAsync and tryParseAskInboxConfig boundaries", async () => {
    const raw = {
      idleArchiveEnabled: true,
      idleArchiveDays: 5,
      runtimeAlerts: { enabled: 123, windowMinutes: 1 },
    };
    const sdkParsed = await askInboxSettingsSchema.parseAsync(raw);
    expect(sdkParsed.runtimeAlerts.enabled).toBe(false);
    expect(sdkParsed.idleArchiveEnabled).toBe(true);
    expect(sdkParsed.idleArchiveDays).toBe(5);
    expect(isIsolatedRuntimeAlertsInvalid(sdkParsed.runtimeAlerts)).toBe(true);

    const afterSdk = tryParseAskInboxConfig(sdkParsed);
    expect(afterSdk.runtimeAlertsInvalid).toBe(true);
    expect(afterSdk.config.runtimeAlerts.enabled).toBe(false);

    const res = tryParseAskInboxConfig(raw);
    expect(res.runtimeAlertsInvalid).toBe(true);
    expect(res.config.runtimeAlerts.enabled).toBe(false);
    expect(res.config.idleArchiveEnabled).toBe(true);
    expect(res.config.idleArchiveDays).toBe(5);
  });

  test("valid runtimeAlerts preserves explicit target fields", () => {
    const res = tryParseAskInboxConfig({
      runtimeAlerts: {
        enabled: true,
        targetAgentId: "bot-target",
        targetServerId: "srv-target",
        consecutiveThreshold: 2,
      },
    });
    expect(res.runtimeAlertsInvalid).toBe(false);
    expect(res.config.runtimeAlerts.enabled).toBe(true);
    expect(res.config.runtimeAlerts.targetAgentId).toBe("bot-target");
  });
});
