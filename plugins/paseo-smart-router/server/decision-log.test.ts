import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionLogStore } from "./decision-log";

test("rejected and unwritten decisions never appear as saved and diagnostics survive recovery", async () => {
  const dir = await mkdtemp(join(tmpdir(), "route-log-"));
  const file = join(dir, "decisions.json");
  const health = async () => JSON.parse(await readFile(join(dir, "state-health.json"), "utf8"));
  const log = new DecisionLogStore(file);
  const input = {
    kind: "create", at: new Date().toISOString(), provider: "example", model: "basic",
    routeId: null, routeName: null, reason: "primary_order", reasonSummary: "selected",
    warning: "limited", usingCreditsBurn: false, isMetered: true, thinkingClampedFrom: "high",
  } as const;
  try {
    expect(await log.append({ ...input, provider: "" })).toBeNull();
    expect((await health()).writeErrors).toContain("decisions.json");
    await mkdir(file);
    expect(await log.append(input)).toBeNull();
    expect(await log.list()).toEqual([]);
    await rm(file, { recursive: true });
    expect(await log.append(input)).toMatchObject(input);
    expect((await health()).writeErrors).toEqual([]);
    expect((await new DecisionLogStore(file).list())[0]).toMatchObject(input);
    const legacy = Array.from({ length: 1000 }, (_, n) => ({
      id: String(n), kind: "create", at: input.at, provider: "example", model: "basic",
      routeId: null, routeName: null, reason: "primary_order", reasonSummary: "saved",
    }));
    await writeFile(file, JSON.stringify({ version: 1, decisions: legacy }));
    const restored = new DecisionLogStore(file);
    await restored.append(input);
    const entries = await restored.list(1200);
    expect(entries).toHaveLength(1000);
    expect(entries[0]).toMatchObject(input);
    expect(entries.at(-1)?.id).toBe("998");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
