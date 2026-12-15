import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CooldownStore } from "./cooldown-store";

describe("CooldownStore", () => {
  test("persists cooldowns, prunes expired entries, and clears entries on demand", async () => {
    const dir = await mkdtemp(join(tmpdir(), "smart-router-cooldown-"));
    try {
      const filePath = join(dir, "cooldowns.json");
      const now = Date.parse("2026-12-15T00:00:00Z");
      const store1 = new CooldownStore(filePath);

      await store1.setCooldown({
        provider: "codex",
        untilMs: now + 3_600_000,
        reason: "5h window exhausted",
        nowMs: now,
      });
      await store1.setCooldown({
        provider: "codex-alt",
        untilMs: now + 60_000,
        reason: "short limit",
        nowMs: now,
      });

      const store2 = new CooldownStore(filePath);
      const activeAtStart = await store2.listActive(now + 10_000);
      expect(activeAtStart.map((e) => e.provider).sort()).toEqual(["codex", "codex-alt"]);

      const activeAfterShort = await store2.listActive(now + 120_000);
      expect(activeAfterShort.map((e) => e.provider)).toEqual(["codex"]);

      const cleared = await store2.clearCooldown("codex", now + 120_000);
      expect(cleared).toBe(true);
      expect(await store2.listActive(now + 120_000)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
