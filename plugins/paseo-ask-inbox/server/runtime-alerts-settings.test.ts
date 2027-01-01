import { describe, expect, test } from "bun:test";
import { tryParseAskInboxConfig } from "../shared/settings";

describe("ask-inbox runtimeAlerts settings isolation", () => {
  test("malformed runtimeAlerts disables alerts without resetting other ask-inbox settings", () => {
    const res = tryParseAskInboxConfig({
      idleArchiveEnabled: true,
      idleArchiveDays: 5,
      runtimeAlerts: { enabled: 123, windowMinutes: 1 },
    });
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
