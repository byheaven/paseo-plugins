import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRetainedRuns, localScheduleTitle } from "./schedule-meta";
import { parseAskInboxConfig } from "../shared/settings";

const request = {
  reason: "create" as const,
  purpose: "interactive" as const,
  workspaceId: "run-workspace",
  agentId: "owner",
  cwd: "/project",
  labels: { "paseo.schedule-id": "morning", "paseo.schedule-run": "run" },
};
const run = {
  id: "run", workspaceId: "run-workspace", agentId: null,
  status: "running", startedAt: "2025-03-09T07:30:00Z",
};

test("only the initial local schedule open can name its own workspace, even with copied labels", async () => {
  const home = await mkdtemp(join(tmpdir(), "inbox-schedule-"));
  try {
    await mkdir(join(home, "schedules"));
    const save = (record = {}, target = {}) => writeFile(join(home, "schedules/morning.json"), JSON.stringify({
      id: "morning", name: "Digest（工作日 03:30 SGT）", cadence: { timezone: "America/New_York" },
      target: { type: "new-agent", config: { cwd: request.cwd, ...target } },
      runs: [{ ...run, ...record }],
    }));
    await save();
    expect(await localScheduleTitle(request, home)).toBe("Digest · 03-09 03:30");
    expect(parseAskInboxConfig({
      localScheduleWorkspaceTitles: { "/project": "Legacy" }, idleArchiveEnabled: true,
    }).idleArchiveEnabled).toBe(true);
    await save({ startedAt: "invalid" });
    expect(await localScheduleTitle(request, home)).toBeNull();
    await save();
    expect(await localScheduleTitle({ ...request, workspaceId: "review" }, home)).toBeNull();
    expect(await localScheduleTitle({ ...request, labels: {} }, home)).toBeNull();
    expect(await localScheduleTitle({ ...request, reason: "resume" }, home)).toBeNull();
    expect(await localScheduleTitle({ ...request, purpose: "history" }, home)).toBeNull();
    const labels = { ...request.labels, "paseo.parent-agent-id": "other" };
    expect(await localScheduleTitle({ ...request, labels }, home)).toBeNull();
    for (const record of [{ id: "older" }, { agentId: "other" }, { status: "succeeded" }]) {
      await save(record);
      expect(await localScheduleTitle(request, home)).toBeNull();
    }
    const invalid = { ...request.labels, "paseo.schedule-id": "../morning" };
    expect(await localScheduleTitle({ ...request, labels: invalid }, home)).toBeNull();
    await save({}, { isolation: "worktree" });
    expect(await localScheduleTitle(request, home)).toBeNull();
    await save({}, { cwd: "/other" });
    expect(await localScheduleTitle(request, home)).toBeNull();
    await save({}, { isolation: "local", archiveOnFinish: false });
    expect(await localScheduleTitle(request, home)).toBe("Digest · 03-09 03:30");
    // Switching providers reopens the same agent with reason "create".
    await save({ agentId: request.agentId });
    expect(await localScheduleTitle(request, home)).toBeNull();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("repeated local minutes stay distinct even when the schedule clock falls back", async () => {
  const home = await mkdtemp(join(tmpdir(), "inbox-schedule-"));
  try {
    await mkdir(join(home, "schedules"));
    const runs = [
      { ...run, id: "earlier", status: "succeeded", startedAt: "2025-11-02T05:30:00Z" },
      { ...run, startedAt: "2025-11-02T06:30:00Z" },
    ];
    const save = (name: string) => writeFile(join(home, "schedules/morning.json"), JSON.stringify({
      id: "morning", name, cadence: { timezone: "America/New_York" },
      target: { type: "new-agent", config: { cwd: request.cwd } }, runs,
    }));
    await save("   ");
    expect(await localScheduleTitle(request, home)).toBeNull();
    await save("Digest");
    expect(await localScheduleTitle(request, home)).toBe("Digest · 11-02 01:30 (2)");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("older partial and prior-year records cannot suppress or renumber a new run", async () => {
  const home = await mkdtemp(join(tmpdir(), "inbox-schedule-"));
  try {
    await mkdir(join(home, "schedules"));
    const path = join(home, "schedules/morning.json");
    const schedule = {
      id: "morning", name: "Digest", prompt: "\n  Read   daily notes  \nmore",
      target: { type: "new-agent", config: { cwd: request.cwd, archiveOnFinish: false } },
      runs: [{ ...run, id: "last-year", status: "succeeded", startedAt: "2024-03-09T07:30:00Z" }, run],
    };
    await writeFile(path, JSON.stringify(schedule));
    const expected = "Digest · 03-09 07:30";
    expect(await localScheduleTitle(request, home)).toBe(expected);
    await writeFile(path, JSON.stringify({ ...schedule, runs: [
      { id: "early-failure", agentId: null, status: "failed", startedAt: "2025-01-01T00:00:00Z" },
      ...schedule.runs,
    ] }));
    expect(await localScheduleTitle(request, home, "Read daily notes")).toBe(expected);
    expect(await localScheduleTitle(request, home, "A manual edit")).toBeNull();
    const saved = await getRetainedRuns("morning", home, { "/project": "Legacy" });
    expect(saved.at(-1)?.promptTitle).toBe("Read daily notes");
    expect(saved.at(-1)?.legacyTitle).toBe("Legacy · 2025-03-09 07:30");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
