import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localScheduleTitle } from "./schedule-meta";
import { parseAskInboxConfig } from "../shared/settings";

const request = {
  reason: "create" as const,
  purpose: "interactive" as const,
  workspaceId: "run-workspace",
  agentId: "owner",
  cwd: "/project",
  labels: { "paseo.schedule-id": "morning", "paseo.schedule-run": "run" },
};
const config = parseAskInboxConfig({ localScheduleWorkspaceTitles: { "/project": "Project" } });
const run = {
  id: "run", workspaceId: "run-workspace", agentId: null,
  status: "running", startedAt: "2025-03-09T07:30:00Z",
};

test("only the initial local schedule open can name its own workspace, even with copied labels", async () => {
  const home = await mkdtemp(join(tmpdir(), "inbox-schedule-"));
  try {
    await mkdir(join(home, "schedules"));
    const save = (record = {}, target = {}) => writeFile(join(home, "schedules/morning.json"), JSON.stringify({
      id: "morning", cadence: { timezone: "America/New_York" },
      target: { type: "new-agent", config: { cwd: request.cwd, ...target } },
      runs: [{ ...run, ...record }],
    }));
    await save();
    expect(await localScheduleTitle(request, config, home)).toBe("Project · 2025-03-09 03:30");
    expect(await localScheduleTitle(request, parseAskInboxConfig({}), home)).toBeNull();
    expect(await localScheduleTitle({ ...request, workspaceId: "review" }, config, home)).toBeNull();
    expect(await localScheduleTitle({ ...request, labels: {} }, config, home)).toBeNull();
    expect(await localScheduleTitle({ ...request, reason: "resume" }, config, home)).toBeNull();
    expect(await localScheduleTitle({ ...request, purpose: "history" }, config, home)).toBeNull();
    const labels = { ...request.labels, "paseo.parent-agent-id": "other" };
    expect(await localScheduleTitle({ ...request, labels }, config, home)).toBeNull();
    for (const record of [{ id: "older" }, { agentId: "other" }, { status: "succeeded" }]) {
      await save(record);
      expect(await localScheduleTitle(request, config, home)).toBeNull();
    }
    const invalid = { ...request.labels, "paseo.schedule-id": "../morning" };
    expect(await localScheduleTitle({ ...request, labels: invalid }, config, home)).toBeNull();
    await save({}, { isolation: "worktree" });
    expect(await localScheduleTitle(request, config, home)).toBeNull();
    await save({}, { cwd: "/other" });
    expect(await localScheduleTitle(request, config, home)).toBeNull();
    await save({}, { isolation: "local", archiveOnFinish: false });
    expect(await localScheduleTitle(request, config, home)).toBe("Project · 2025-03-09 03:30");
    // Switching providers reopens the same agent with reason "create".
    await save({ agentId: request.agentId });
    expect(await localScheduleTitle(request, config, home)).toBeNull();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
