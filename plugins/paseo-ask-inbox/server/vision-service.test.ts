import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { DEFAULT_ASK_INBOX_CONFIG, type AskInboxConfig } from "../shared/settings";
import { DispatchLedger } from "./dispatch-ledger";
import { SerializedMarkdownWriter } from "./markdown-writer";
import { readProjectVision, saveProjectVision } from "./vision-service";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

function makeConfig(overrides: Partial<AskInboxConfig["projectOverview"]>): AskInboxConfig {
  return {
    ...DEFAULT_ASK_INBOX_CONFIG,
    projectOverview: {
      ...DEFAULT_ASK_INBOX_CONFIG.projectOverview,
      enabled: true,
      writeMode: "primary",
      ...overrides,
    },
  };
}

test("B7 & B10: direct section Vision rejects symlinks/sensitive paths, tolerates YAML dateModified drift, blocks same-section conflict, and writes backup", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-vision-direct-"));
  const paseoHome = join(dir, "paseo-home");
  try {
    const docPath = join(dir, "output.md");
    const initial = [
      "---",
      "title: Output",
      "dateModified: 2026-12-20T09:00:00Z",
      "---",
      "",
      "## Vision",
      "",
      "Original thesis.",
      "",
      "## Authorities",
      "",
      "Keep intact.",
      "",
    ].join("\n");
    await writeFile(docPath, initial, "utf8");

    const linkPath = join(dir, "vision-link.md");
    await symlink(docPath, linkPath);

    const writer = new SerializedMarkdownWriter({ paseoHome });
    const ledger = new DispatchLedger({ paseoHome });

    // Symlink must be rejected
    const symCfg = makeConfig({
      projects: [
        {
          key: "sym",
          label: "Sym",
          order: 1,
          teamRepo: false,
          matchPrimaryBot: true,
          vision: { path: linkPath, editMode: "direct" },
          githubSources: [],
        },
      ],
    });
    const symRead = await readProjectVision({ config: symCfg, projectKey: "sym", writer, ledger });
    assert.equal(symRead.ok, false);
    assert.match(symRead.error ?? "", /符号链接/);

    // Sensitive path must be rejected
    const envPath = join(dir, ".env");
    await writeFile(envPath, "SECRET=1\n", "utf8");
    const envCfg = makeConfig({
      projects: [
        {
          key: "env",
          label: "Env",
          order: 1,
          teamRepo: false,
          matchPrimaryBot: true,
          vision: { path: envPath, editMode: "direct" },
          githubSources: [],
        },
      ],
    });
    const envRead = await readProjectVision({ config: envCfg, projectKey: "env", writer, ledger });
    assert.equal(envRead.ok, false);
    assert.match(envRead.error ?? "", /敏感/);

    // Direct section read + Linter dateModified external change
    const cfg = makeConfig({
      projects: [
        {
          key: "out",
          label: "Output",
          order: 1,
          teamRepo: false,
          matchPrimaryBot: true,
          vision: { path: docPath, sectionHeading: "## Vision", editMode: "direct" },
          githubSources: [],
        },
      ],
    });
    const r1 = await readProjectVision({ config: cfg, projectKey: "out", writer, ledger });
    assert.equal(r1.ok, true);
    assert.ok(r1.sectionRevision);

    // External Obsidian Linter bumps dateModified in YAML ONLY
    const linterTouched = initial.replace("2026-12-20T09:00:00Z", "2026-12-20T09:05:00Z");
    await writeFile(docPath, linterTouched, "utf8");

    // Save still succeeds because sectionRevision matches, preserving new dateModified!
    const saved = await saveProjectVision({
      config: cfg,
      input: {
        projectKey: "out",
        content: "\nUpdated thesis v2.\n\n",
        expectedFullRevision: r1.fullRevision,
        expectedSectionRevision: r1.sectionRevision,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
    });
    assert.equal(saved.status, "saved");
    const onDisk = await readFile(docPath, "utf8");
    assert.ok(onDisk.includes("dateModified: 2026-12-20T09:05:00Z"));
    assert.ok(onDisk.includes("Updated thesis v2."));
    assert.ok(onDisk.includes("## Authorities\n\nKeep intact."));

    // Backup snapshot was created outside document directory
    const backupRoots = await readdir(join(paseoHome, "plugin-data", "paseo-ask-inbox", "backups"));
    assert.equal(backupRoots.length, 1);

    // Same-section external edit causes structured conflict (using stale r1 revisions)
    const conflict = await saveProjectVision({
      config: cfg,
      input: {
        projectKey: "out",
        content: "\nStale overwrite attempt.\n",
        expectedFullRevision: r1.fullRevision,
        expectedSectionRevision: r1.sectionRevision,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
    });
    assert.equal(conflict.status, "conflict");
    assert.ok(conflict.currentContent?.includes("Updated thesis v2."));

    // Replica writeMode fails closed
    const replicaCfg = makeConfig({
      writeMode: "replica",
      projects: cfg.projectOverview.projects,
    });
    const repRes = await saveProjectVision({
      config: replicaCfg,
      input: {
        projectKey: "out",
        content: "\nShould fail.\n",
        expectedFullRevision: saved.fullRevision!,
        expectedSectionRevision: saved.sectionRevision,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
    });
    assert.equal(repRes.status, "error");
    assert.match(repRes.error ?? "", /主写入主机/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("B11 & B12: bot-pr reads canonical git baseline ignoring dirty checkout, persists proposal before send, detects stale blob, and handles delivery-unknown", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ask-inbox-vision-pr-"));
  const paseoHome = join(dir, "paseo-home");
  const bareDir = join(dir, "origin.git");
  const repoDir = join(dir, "team-repo");
  try {
    await mkdir(bareDir, { recursive: true });
    await git(["init", "--bare", "-b", "main"], bareDir);
    await git(["clone", bareDir, repoDir], dir);
    await git(["config", "user.email", "ci-test-local"], repoDir);
    await git(["config", "user.name", "Test User"], repoDir);
    await mkdir(join(repoDir, "docs"), { recursive: true });
    const visionPath = join(repoDir, "docs", "vision.md");
    await writeFile(visionPath, "# Team Vision\n\nBaseline v1.\n", "utf8");
    await git(["add", "docs/vision.md"], repoDir);
    await git(["commit", "-m", "initial vision"], repoDir);
    await git(["push", "-u", "origin", "main"], repoDir);

    // Dirty the local working checkout (must NOT become canonical team baseline!)
    await writeFile(visionPath, "# Team Vision\n\nUNCOMMITTED LOCAL DIRTY EDIT.\n", "utf8");

    const writer = new SerializedMarkdownWriter({ paseoHome });
    const ledger = new DispatchLedger({ paseoHome });
    const cfg = makeConfig({
      projects: [
        {
          key: "team",
          label: "Team App",
          order: 1,
          teamRepo: true,
          botMatch: "TeamBot",
          matchPrimaryBot: false,
          vision: { path: visionPath, editMode: "bot-pr", targetBranch: "main" },
          githubSources: [],
        },
      ],
    });

    const readRes = await readProjectVision({ config: cfg, projectKey: "team", writer, ledger });
    assert.equal(readRes.ok, true);
    assert.equal(readRes.content, "# Team Vision\n\nBaseline v1.\n");
    assert.equal(readRes.localCheckoutDirty, true);
    assert.ok(readRes.baseCommitSha);
    assert.ok(readRes.baseBlobSha);

    // Save bot-pr dispatches bounded prompt with immutable proposal file & hashes; local checkout untouched!
    let sentPrompt = "";
    let sentMessageId = "";
    let ledgerHadRecordBeforeSend = false;
    const saveRes = await saveProjectVision({
      config: cfg,
      input: {
        projectKey: "team",
        content: "# Team Vision\n\nProposed v2.\n",
        expectedFullRevision: readRes.fullRevision,
        baseCommitSha: readRes.baseCommitSha,
        baseBlobSha: readRes.baseBlobSha,
        summary: "Clarify north star",
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
      deliverToBot: async (params) => {
        sentPrompt = params.prompt;
        sentMessageId = params.messageId;
        const rec = await ledger.latestVisionPr("team");
        ledgerHadRecordBeforeSend = rec?.dispatchId === params.messageId && rec.state === "pending-send";
        return { botServerId: "srv-primary", botAgentId: "bot-team", botName: "TeamBot" };
      },
    });
    assert.equal(saveRes.status, "pr-dispatched");
    assert.equal(ledgerHadRecordBeforeSend, true);
    assert.ok(sentPrompt.includes("proposalSha256:"));
    assert.ok(sentPrompt.includes(readRes.baseBlobSha!));
    assert.ok(!sentPrompt.includes("Proposed v2."));
    assert.equal(saveRes.prStatus?.state, "waiting-pr");
    assert.equal(saveRes.prStatus?.dispatchId, sentMessageId);
    // Verify dirty local checkout was NOT touched by bot-pr save
    assert.equal(await readFile(visionPath, "utf8"), "# Team Vision\n\nUNCOMMITTED LOCAL DIRTY EDIT.\n");

    // Duplicate save without force is blocked while waiting-pr
    const dupRes = await saveProjectVision({
      config: cfg,
      input: {
        projectKey: "team",
        content: "# Team Vision\n\nProposed v3.\n",
        expectedFullRevision: readRes.fullRevision,
        baseCommitSha: readRes.baseCommitSha,
        baseBlobSha: readRes.baseBlobSha,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
      deliverToBot: async () => {
        throw new Error("Should not be called");
      },
    });
    assert.equal(dupRes.status, "error");

    // Ambiguous transport error on force re-dispatch enters delivery-unknown
    const unknownRes = await saveProjectVision({
      config: cfg,
      input: {
        projectKey: "team",
        content: "# Team Vision\n\nProposed v3.\n",
        expectedFullRevision: readRes.fullRevision,
        baseCommitSha: readRes.baseCommitSha,
        baseBlobSha: readRes.baseBlobSha,
        force: true,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
      deliverToBot: async () => {
        throw new Error("socket hang up after write");
      },
    });
    assert.equal(unknownRes.status, "delivery-unknown");
    assert.equal(unknownRes.prStatus?.state, "delivery-unknown");

    // Stale baseBlobSha returns conflict
    const staleRes = await saveProjectVision({
      config: cfg,
      input: {
        projectKey: "team",
        content: "# Team Vision\n\nProposed v4.\n",
        expectedFullRevision: readRes.fullRevision,
        baseCommitSha: readRes.baseCommitSha,
        baseBlobSha: "0000000000000000000000000000000000000000",
        force: true,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
    });
    assert.equal(staleRes.status, "conflict");

    // H5: Missing Git SHAs or stale expectedFullRevision fails closed
    const noShaRes = await saveProjectVision({
      config: cfg,
      input: {
        projectKey: "team",
        content: "# Team Vision\n\nProposed v5.\n",
        expectedFullRevision: "stale-rev",
        force: true,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
    });
    assert.equal(noShaRes.status, "error");

    // H2: enabled:false blocks read and save even when writeMode="primary"
    const disabledCfg = makeConfig({ enabled: false, projects: cfg.projectOverview.projects });
    const disRead = await readProjectVision({ config: disabledCfg, projectKey: "team", writer, ledger });
    assert.equal(disRead.ok, false);
    const disSave = await saveProjectVision({
      config: disabledCfg,
      input: {
        projectKey: "team",
        content: "# Team Vision\n\nNope.\n",
        expectedFullRevision: readRes.fullRevision,
        baseCommitSha: readRes.baseCommitSha,
        baseBlobSha: readRes.baseBlobSha,
        force: true,
      },
      paseo: {} as never,
      writer,
      ledger,
      paseoHome,
    });
    assert.equal(disSave.status, "error");

    // H3: Non-markdown extension rejected even if file exists
    const txtPath = join(dir, "push-tokens.json");
    await writeFile(txtPath, "{}", "utf8");
    const badExtCfg = makeConfig({
      projects: [
        {
          key: "bad",
          label: "Bad",
          order: 1,
          teamRepo: false,
          matchPrimaryBot: true,
          vision: { path: txtPath, editMode: "direct" },
          githubSources: [],
        },
      ],
    });
    const badExtRead = await readProjectVision({ config: badExtCfg, projectKey: "bad", writer, ledger });
    assert.equal(badExtRead.ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
