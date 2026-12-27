import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ServerDraftStore } from "./draft-store";
import { ServerHistoryStore } from "./history-store";
import { ServerSettledCardStore } from "./settled-card-store";

test("cold reads finish quarantining corrupt files before handing the directory to a new worker", async () => {
  const directory = mkdtempSync(join(tmpdir(), "inbox-recovery-"));
  const drafts = new ServerDraftStore({ filePath: join(directory, "drafts.json"), serverId: "local" });
  const history = new ServerHistoryStore({ filePath: join(directory, "history.json") });
  const cards = new ServerSettledCardStore({ directory, readHistory: async () => [] });
  try {
    const files = ["drafts.json", "history.json", "agent.json"].map((name) => join(directory, name));
    for (const file of files) writeFileSync(file, "{");
    const reads = Promise.all([drafts.getSnapshot(), history.listForAgent("agent"), cards.list("agent")]);
    await Promise.all([drafts.dispose(), history.dispose(), cards.dispose()]);
    const stillPending = files.filter(existsSync);
    await reads;
    assert.deepEqual(stillPending, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
