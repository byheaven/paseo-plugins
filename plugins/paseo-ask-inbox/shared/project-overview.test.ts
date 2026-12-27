import assert from "node:assert/strict";
import test from "node:test";
import * as fc from "fast-check";
import {
  addGoalInOverviewMarkdown,
  canonicalGithubItemKey,
  canonicalMarkdownItemKey,
  computePausedProposalClasses,
  computeProjectAutonomyBrake,
  deleteGoalInOverviewMarkdown,
  findMarkdownSection,
  formatExecutionItemLine,
  formatOverviewGoalItemCount,
  formatQuickCaptureReceipt,
  parseOverviewMarkdown,
  patchGoalAgentFieldsInOverviewMarkdown,
  reorderGoalsInOverviewMarkdown,
  resetProjectBrakeInOverviewMarkdown,
  resetProposalClassInOverviewMarkdown,
  spliceMarkdownSectionBody,
  splitVisionDisplaySections,
  updateGoalInOverviewMarkdown,
  upsertExecutionItemInOverviewMarkdown,
  type ExecutionItemOutcome,
} from "./project-overview";

const SAMPLE_OUTPUT_DOC = [
  "---",
  "title: Output",
  "dateModified: 2026-12-20T09:00:00+08:00",
  "---",
  "",
  "Intro note preserved verbatim.",
  "",
  "## Vision",
  "",
  "Core thesis paragraph.",
  "",
  "```mermaid",
  "flowchart LR",
  "## Not A Heading Inside Mermaid",
  "A --> B",
  "```",
  "",
  "### Sub-heading inside Vision",
  "Details kept inside section.",
  "",
  "## Authorities",
  "",
  "~~~base",
  "views:",
  "  - type: table",
  "## Not A Heading Inside Base",
  "~~~",
  "",
  "Tail prose.",
  "",
].join("\n");

test("B9: findMarkdownSection respects YAML frontmatter, mermaid, and ~~~base fences", () => {
  const sec = findMarkdownSection(SAMPLE_OUTPUT_DOC, "## Vision");
  assert.equal(sec.status, "found");
  if (sec.status !== "found") return;
  assert.equal(sec.headingLine, "## Vision");
  assert.equal(sec.headingLevel, 2);
  assert.ok(sec.body.includes("## Not A Heading Inside Mermaid"));
  assert.ok(sec.body.includes("### Sub-heading inside Vision"));
  assert.ok(!sec.body.includes("## Authorities"));
  assert.ok(!sec.body.includes("~~~base"));
});

test("B9: spliceMarkdownSectionBody preserves YAML, CRLF, BOM, and surrounding sections byte-for-byte", () => {
  const crlfBomDoc = `\uFEFF${SAMPLE_OUTPUT_DOC.replace(/\n/g, "\r\n")}`;
  const nextBody = "\nUpdated thesis with 中文多字节字符。\n\n### Kept H3\n\n---\n\nThematic break after blank line is allowed.\n\n```md\n## Fake heading inside fence is allowed\n```\n";
  const res = spliceMarkdownSectionBody(crlfBomDoc, "## Vision", nextBody);
  assert.equal(res.ok, true);
  if (!res.ok) return;

  assert.ok(res.content.startsWith("\uFEFF---\r\ntitle: Output\r\n"));
  assert.ok(res.content.includes("Updated thesis with 中文多字节字符。"));
  assert.ok(res.content.includes("## Authorities\r\n\r\n~~~base\r\n"));
  assert.ok(res.content.endsWith("Tail prose.\r\n"));
  // Verify exact byte-for-byte preservation outside Vision body
  const beforeOrig = findMarkdownSection(crlfBomDoc, "## Vision");
  const afterRes = findMarkdownSection(res.content, "## Vision");
  assert.equal(beforeOrig.status, "found");
  assert.equal(afterRes.status, "found");
  if (beforeOrig.status !== "found" || afterRes.status !== "found") return;
  assert.equal(
    res.content.slice(0, afterRes.bodyStart),
    crlfBomDoc.slice(0, beforeOrig.bodyStart),
  );
  assert.equal(
    res.content.slice(afterRes.sectionEnd),
    crlfBomDoc.slice(beforeOrig.sectionEnd),
  );
});

test("B9: spliceMarkdownSectionBody rejects ATX H1/H2 escape, Setext H1/H2 escape, unclosed fence, and duplicate headings", () => {
  // ATX H2 escape
  const atxH2 = spliceMarkdownSectionBody(SAMPLE_OUTPUT_DOC, "## Vision", "\nGood line\n\n## Escaped Section\n");
  assert.equal(atxH2.ok, false);

  // ATX H1 escape
  const atxH1 = spliceMarkdownSectionBody(SAMPLE_OUTPUT_DOC, "## Vision", "\n# Top Escape\n");
  assert.equal(atxH1.ok, false);

  // Setext H2 escape (paragraph immediately followed by ---)
  const setextH2 = spliceMarkdownSectionBody(SAMPLE_OUTPUT_DOC, "## Vision", "\nFake Heading\n---\nBody\n");
  assert.equal(setextH2.ok, false);

  // Setext H1 escape (paragraph immediately followed by ===)
  const setextH1 = spliceMarkdownSectionBody(SAMPLE_OUTPUT_DOC, "## Vision", "\nFake Title\n===\n");
  assert.equal(setextH1.ok, false);

  // Unclosed code fence swallowing ## Authorities
  const unclosedFence = spliceMarkdownSectionBody(SAMPLE_OUTPUT_DOC, "## Vision", "\n```ts\nconst x = 1;\n");
  assert.equal(unclosedFence.ok, false);

  // Duplicate target heading in source
  const dupDoc = `${SAMPLE_OUTPUT_DOC}\n## Vision\nDuplicate\n`;
  const dup = spliceMarkdownSectionBody(dupDoc, "## Vision", "\nSafe body\n");
  assert.equal(dup.ok, false);
});

const SAMPLE_OVERVIEW_MD = [
  "---",
  "title: Projects Overview",
  "---",
  "",
  "Top custom prose kept verbatim.",
  "",
  "## Social App <!-- project:social -->",
  "- **愿景摘要**: Low-friction real connection",
  "- **主指标**: 7 日核心留存 · 41.2% · +2.4% <!-- metric:primary updated:2026-12-20 -->",
  "- **制衡指标**: 误触打扰率 · 0.6% · 稳态 <!-- metric:counter updated:2026-12-20 -->",
  "- **自主状态**: active · 节奏正常，当前无需决策 <!-- autonomy:status -->",
  "",
  "### [g-1] 重做首屏冷启动",
  "- **说明**: 聚焦前 30 秒",
  "- **状态**: on-track <!-- goal-status -->",
  "- **简报**: 灰度分流已完成，观测次日回访 <!-- goal-summary updated:2026-12-20T08:00:00Z -->",
  '- [i-1] [in-progress] 首屏好友近况排序灰度 <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","session":"srv-a/agent-9","updated":"2026-12-20T08:00:00Z"} -->',
  '- [i-2] [open] 新用户空态文案改版 <!-- meta:{"origin":"agent","autonomy":"manual","kind":"proposal","rationale":"降低冷启动流失","updated":"2026-12-20T07:00:00Z"} -->',
  "",
  "### [g-2] 验证熟人轻互动模型",
  "- **状态**: behind <!-- goal-status -->",
  "- **简报**: 样本不足 <!-- goal-summary updated:2026-12-20T08:00:00Z -->",
  "",
  "## Free Scratch Section",
  "Untouched non-project section.",
  "",
].join("\n");

test("parseOverviewMarkdown parses projects, paired metrics, goals, items, and preserves unknown sections", () => {
  const parsed = parseOverviewMarkdown(SAMPLE_OVERVIEW_MD);
  assert.equal(parsed.projects.length, 1);
  const social = parsed.projects[0]!;
  assert.equal(social.key, "social");
  assert.equal(social.label, "Social App");
  assert.equal(social.primaryMetric?.name, "7 日核心留存");
  assert.equal(social.primaryMetric?.value, "41.2%");
  assert.equal(social.primaryMetric?.delta, "+2.4%");
  assert.equal(social.counterMetric?.name, "误触打扰率");
  assert.equal(social.counterMetric?.value, "0.6%");
  assert.equal(social.goals.length, 2);
  assert.equal(social.goals[0]?.id, "g-1");
  assert.equal(social.goals[0]?.title, "重做首屏冷启动");
  assert.equal(social.goals[0]?.note, "聚焦前 30 秒");
  assert.equal(social.goals[0]?.status, "on-track");
  assert.equal(social.goals[0]?.items.length, 2);
  assert.equal(social.goals[0]?.items[0]?.session?.serverId, "srv-a");
  assert.equal(social.goals[0]?.items[0]?.session?.agentId, "agent-9");
  assert.equal(social.goals[1]?.status, "behind");
});

test("B14: human goal edits preserve agent metrics/items and unknown prose, while agent patches never resurrect deleted goals", () => {
  // 1. Human renames g-1 and adds a new goal g-3
  const renamed = updateGoalInOverviewMarkdown(SAMPLE_OVERVIEW_MD, {
    projectKey: "social",
    goalId: "g-1",
    title: "重做首屏冷启动，30 秒内看到真实好友",
    note: "只看真实互动",
  });
  assert.equal(renamed.ok, true);
  if (!renamed.ok) return;
  assert.ok(renamed.content.includes("Top custom prose kept verbatim."));
  assert.ok(renamed.content.includes("## Free Scratch Section\nUntouched non-project section."));
  const afterRename = parseOverviewMarkdown(renamed.content);
  assert.equal(afterRename.projects[0]?.goals[0]?.title, "重做首屏冷启动，30 秒内看到真实好友");
  assert.equal(afterRename.projects[0]?.goals[0]?.items.length, 2);

  // 2. Human adds a goal
  const added = addGoalInOverviewMarkdown(renamed.content, {
    projectKey: "social",
    projectLabel: "Social App",
    goalId: "g-3",
    title: "守住零骚扰底线",
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.equal(parseOverviewMarkdown(added.content).projects[0]?.goals.length, 3);

  // 3. Human reorders goals [g-2, g-3, g-1]
  const reordered = reorderGoalsInOverviewMarkdown(added.content, {
    projectKey: "social",
    orderedGoalIds: ["g-2", "g-3", "g-1"],
  });
  assert.equal(reordered.ok, true);
  if (!reordered.ok) return;
  assert.deepEqual(
    parseOverviewMarkdown(reordered.content).projects[0]?.goals.map((g) => g.id),
    ["g-2", "g-3", "g-1"],
  );

  // 4. Human deletes g-2
  const deleted = deleteGoalInOverviewMarkdown(reordered.content, {
    projectKey: "social",
    goalId: "g-2",
  });
  assert.equal(deleted.ok, true);
  if (!deleted.ok) return;
  assert.deepEqual(
    parseOverviewMarkdown(deleted.content).projects[0]?.goals.map((g) => g.id),
    ["g-3", "g-1"],
  );

  // 5. Agent tries to patch deleted g-2 -> MUST FAIL CLOSED, never resurrect!
  const stalePatch = patchGoalAgentFieldsInOverviewMarkdown(deleted.content, {
    projectKey: "social",
    goalId: "g-2",
    status: "on-track",
    summary: "Should not resurrect",
    updatedAt: "2026-12-20T10:00:00Z",
  });
  assert.equal(stalePatch.ok, false);

  // 6. Agent patches surviving g-1 -> updates status/summary WITHOUT touching human title or note!
  const okPatch = patchGoalAgentFieldsInOverviewMarkdown(deleted.content, {
    projectKey: "social",
    goalId: "g-1",
    status: "behind",
    summary: "次日回访略降，正在定位",
    updatedAt: "2026-12-20T10:05:00Z",
  });
  assert.equal(okPatch.ok, true);
  if (!okPatch.ok) return;
  const patchedGoal = parseOverviewMarkdown(okPatch.content).projects[0]?.goals.find((g) => g.id === "g-1");
  assert.equal(patchedGoal?.title, "重做首屏冷启动，30 秒内看到真实好友");
  assert.equal(patchedGoal?.note, "只看真实互动");
  assert.equal(patchedGoal?.status, "behind");
  assert.equal(patchedGoal?.summary, "次日回访略降，正在定位");

  // 7. Agent upserts execution item by captureId/itemId idempotently
  const upserted = upsertExecutionItemInOverviewMarkdown(okPatch.content, {
    projectKey: "social",
    goalId: "g-1",
    item: {
      id: "i-cap-1",
      status: "open",
      title: "首屏先看 3 位好友近况",
      origin: "human",
      autonomy: "manual",
      kind: "idea",
      captureId: "cap-99",
      updatedAt: "2026-12-20T10:06:00Z",
    },
  });
  assert.equal(upserted.ok, true);
  if (!upserted.ok) return;
  // Calling again with same captureId updates in-place instead of duplicating
  const upsertedAgain = upsertExecutionItemInOverviewMarkdown(upserted.content, {
    projectKey: "social",
    goalId: "g-1",
    item: {
      id: "i-cap-1-dup",
      status: "open",
      title: "首屏先看 3 位好友近况（补充）",
      origin: "human",
      autonomy: "manual",
      kind: "idea",
      captureId: "cap-99",
      updatedAt: "2026-12-20T10:07:00Z",
    },
  });
  assert.equal(upsertedAgain.ok, true);
  if (!upsertedAgain.ok) return;
  const g1Items = parseOverviewMarkdown(upsertedAgain.content).projects[0]?.goals.find((g) => g.id === "g-1")?.items ?? [];
  assert.equal(g1Items.filter((item) => item.captureId === "cap-99").length, 1);
});

test("B5 & B8: canonical keys normalize consistently and autonomous brake trips on 2 consecutive drops and resets cleanly", () => {
  assert.equal(canonicalMarkdownItemKey("social", "i-1"), "md:social:i-1");
  assert.equal(canonicalGithubItemKey("Org/App", 42), "gh:org/app#42");

  const items = [
    {
      id: "a1",
      status: "dropped" as const,
      title: "Task 1",
      origin: "agent" as const,
      autonomy: "auto" as const,
      kind: "task" as const,
      outcome: "dropped" as const,
      settledAt: "2026-12-20T09:00:00Z",
    },
    {
      id: "a2",
      status: "done" as const,
      title: "Task 2",
      origin: "agent" as const,
      autonomy: "auto" as const,
      kind: "task" as const,
      outcome: "reverted" as const,
      settledAt: "2026-12-20T08:00:00Z",
    },
    {
      id: "h1",
      status: "dropped" as const,
      title: "Manual idea dropped (ignored by autonomous brake)",
      origin: "human" as const,
      autonomy: "manual" as const,
      kind: "idea" as const,
      outcome: "dropped" as const,
      settledAt: "2026-12-20T10:00:00Z",
    },
  ];
  const tripped = computeProjectAutonomyBrake(items);
  assert.equal(tripped.tripped, true);
  assert.equal(tripped.consecutiveNegative, 2);

  // Resetting brake after 09:30 clears tripped state
  const cleared = computeProjectAutonomyBrake(items, "2026-12-20T09:30:00Z");
  assert.equal(cleared.tripped, false);
  assert.equal(cleared.consecutiveNegative, 0);

  const resetMd = resetProjectBrakeInOverviewMarkdown(SAMPLE_OVERVIEW_MD, {
    projectKey: "social",
    resetAt: "2026-12-20T10:30:00Z",
  });
  assert.equal(resetMd.ok, true);
  if (!resetMd.ok) return;
  assert.equal(parseOverviewMarkdown(resetMd.content).projects[0]?.brakeResetAt, "2026-12-20T10:30:00Z");
});

test("splitVisionDisplaySections splits reading sections while keeping fenced headings intact", () => {
  const md = "# Title\n\nIntro\n\n## Section 1\nBody 1\n```md\n## Inside Fence\n```\n\n## Section 2\nBody 2\n";
  const sections = splitVisionDisplaySections(md);
  assert.equal(sections.length, 3);
  assert.equal(sections[0]?.heading, "# Title");
  assert.equal(sections[1]?.heading, "## Section 1");
  assert.ok(sections[1]?.body.includes("## Inside Fence"));
  assert.equal(sections[2]?.heading, "## Section 2");
});

test("H9 & H10: lone CR heading blocked, BOM heading without YAML found, multiline Setext preserved, fenced goal lines untouched, plain H3 survives goal delete", () => {
  // Lone CR smuggling H2 must fail
  const crSmuggle = spliceMarkdownSectionBody(SAMPLE_OUTPUT_DOC, "## Vision", "\nSafe\r## Smuggled\n");
  assert.equal(crSmuggle.ok, false);

  // BOM without YAML on first heading
  const bomFirst = "\uFEFF## Vision\n\nBody.\n\n## Next\nKeep.\n";
  const bomSec = findMarkdownSection(bomFirst, "## Vision");
  assert.equal(bomSec.status, "found");
  const bomSplice = spliceMarkdownSectionBody(bomFirst, "## Vision", "\nNew body.\n\n");
  assert.equal(bomSplice.ok, true);
  if (bomSplice.ok) {
    assert.ok(bomSplice.content.startsWith("\uFEFF## Vision\n"));
    assert.ok(bomSplice.content.includes("## Next\nKeep.\n"));
  }

  // Multi-line Setext heading after Vision keeps line 1 outside Vision body
  const multilineSetext = "## Vision\n\nVision body.\n\nSetext line 1\nSetext line 2\n-----\nNext body.\n";
  const mSec = findMarkdownSection(multilineSetext, "## Vision");
  assert.equal(mSec.status, "found");
  if (mSec.status === "found") {
    assert.ok(!mSec.body.includes("Setext line 1"));
    assert.ok(!mSec.body.includes("Setext line 2"));
  }

  // Fenced example lines inside goal untouched on update, and plain ### subsection survives delete
  const fencedAndPlain = [
    "## Alpha <!-- project:alpha -->",
    "### [g-1] Goal One",
    "```md",
    "- **说明**: Fenced example note",
    "- **状态**: behind <!-- goal-status -->",
    "```",
    "- **状态**: on-track <!-- goal-status -->",
    "",
    "### Plain Notes Subsection",
    "Keep this plain subsection verbatim.",
    "",
  ].join("\n");
  const upd = updateGoalInOverviewMarkdown(fencedAndPlain, {
    projectKey: "alpha",
    goalId: "g-1",
    title: "Goal One Updated",
    note: "Real human note",
  });
  assert.equal(upd.ok, true);
  if (upd.ok) {
    assert.ok(upd.content.includes("- **说明**: Fenced example note"));
    assert.ok(upd.content.includes("- **说明**: Real human note"));
    const del = deleteGoalInOverviewMarkdown(upd.content, { projectKey: "alpha", goalId: "g-1" });
    assert.equal(del.ok, true);
    if (del.ok) {
      assert.ok(del.content.includes("### Plain Notes Subsection\nKeep this plain subsection verbatim."));
    }
  }
});

test("Markdown structural preservation: Setext boundary, in-place reorder, CommonMark closing hashes, BOM, fenced metrics, mixed EOL", () => {
  // 1. Reorder must preserve non-goal plain H3 between goals byte-for-byte
  const betweenGoals = [
    "## Alpha <!-- project:alpha -->",
    "- **主指标**: Activation · 50% · +1% <!-- metric:primary updated:2026-12-20 -->",
    "- **自主状态**: active <!-- autonomy:status -->",
    "",
    "### [g-1] Goal One",
    "- **状态**: on-track <!-- goal-status -->",
    "",
    "### Meeting notes",
    "Keep these meeting notes intact between goals.",
    "",
    "### [g-2] Goal Two",
    "- **状态**: at-risk <!-- goal-status -->",
    "",
    "Appendix",
    "---",
    "Keep this Setext appendix verbatim.",
    "",
  ].join("\n");

  const reordered = reorderGoalsInOverviewMarkdown(betweenGoals, {
    projectKey: "alpha",
    orderedGoalIds: ["g-2", "g-1"],
  });
  assert.equal(reordered.ok, true);
  if (reordered.ok) {
    assert.ok(reordered.content.includes("### Meeting notes\nKeep these meeting notes intact between goals."));
    assert.ok(reordered.content.includes("Appendix\n---\nKeep this Setext appendix verbatim."));
    const parsedReordered = parseOverviewMarkdown(reordered.content);
    assert.deepEqual(
      parsedReordered.projects[0]?.goals.map((g) => g.id),
      ["g-2", "g-1"],
    );
  }

  // 2. Delete goal must NOT swallow adjacent Setext heading or its body
  const deleted = deleteGoalInOverviewMarkdown(betweenGoals, {
    projectKey: "alpha",
    goalId: "g-2",
  });
  assert.equal(deleted.ok, true);
  if (deleted.ok) {
    assert.ok(deleted.content.includes("Appendix\n---\nKeep this Setext appendix verbatim."));
    assert.ok(deleted.content.includes("### Meeting notes\nKeep these meeting notes intact between goals."));
  }

  // 3. CommonMark ATX closing hash rule: ## C# must NOT match ## C
  const csharpDoc = "## C#\n\nCSharp body.\n\n## C\n\nC body.\n";
  const secC = findMarkdownSection(csharpDoc, "## C");
  assert.equal(secC.status, "found");
  if (secC.status === "found") {
    assert.equal(secC.headingLine, "## C");
    assert.ok(secC.body.includes("C body."));
    assert.ok(!secC.body.includes("CSharp body."));
  }

  // 4. Fenced metrics & autonomy lines in project header are ignored; BOM-prefixed overview header does not expand delete scope
  const fencedHeader = [
    "## Alpha <!-- project:alpha -->",
    "```md",
    "- **主指标**: Fake Fenced Metric · 99% · +99% <!-- metric:primary updated:2026-12-01 -->",
    "- **自主状态**: paused <!-- autonomy:status -->",
    "```",
    "- **主指标**: Real Metric · 42% · +2% <!-- metric:primary updated:2026-12-20 -->",
    "- **自主状态**: active <!-- autonomy:status -->",
    "",
    "### [g-1] Goal One",
    "- **状态**: on-track <!-- goal-status -->",
    "",
  ].join("\n");
  const parsedFenced = parseOverviewMarkdown(fencedHeader);
  assert.equal(parsedFenced.projects.length, 1);
  assert.equal(parsedFenced.projects[0]?.key, "alpha");
  assert.equal(parsedFenced.projects[0]?.primaryMetric?.name, "Real Metric");
  assert.equal(parsedFenced.projects[0]?.autonomyState, "active");

  // Reset brake ignores fenced autonomy example and inserts/updates real header line outside fence
  const fencedBrakeDoc = [
    "## Alpha <!-- project:alpha -->",
    "```md",
    "- **自主状态**: paused <!-- autonomy:status -->",
    "```",
    "",
    "### [g-1] Goal One",
    '- [i-1] [dropped] A <!-- meta:{"origin":"agent","autonomy":"auto","kind":"proposal","outcome":"dropped","settledAt":"2026-12-20T08:00:00Z"} -->',
    '- [i-2] [dropped] B <!-- meta:{"origin":"agent","autonomy":"auto","kind":"proposal","outcome":"dropped","settledAt":"2026-12-20T09:00:00Z"} -->',
    "",
  ].join("\n");
  const resetBrake = resetProjectBrakeInOverviewMarkdown(fencedBrakeDoc, {
    projectKey: "alpha",
    resetAt: "2026-12-20T10:00:00Z",
  });
  assert.equal(resetBrake.ok, true);
  if (resetBrake.ok) {
    assert.ok(resetBrake.content.includes("```md\n- **自主状态**: paused <!-- autonomy:status -->\n```"));
    const reparsed = parseOverviewMarkdown(resetBrake.content);
    assert.equal(reparsed.projects[0]?.brakeResetAt, "2026-12-20T10:00:00Z");
    const brakeAfter = computeProjectAutonomyBrake(
      reparsed.projects[0]!.goals.flatMap((g) => g.items),
      reparsed.projects[0]?.brakeResetAt,
    );
    assert.equal(brakeAfter.tripped, false);
  }

  // Reorder rejects goals containing an unclosed code fence so subsequent goals are never swallowed
  const unclosedFenceReorder = [
    "## Alpha <!-- project:alpha -->",
    "### [g-1] Goal One",
    "- **状态**: on-track <!-- goal-status -->",
    "",
    "### [g-2] Goal Two",
    "- **状态**: on-track <!-- goal-status -->",
    "```md",
    "unclosed code block",
    "",
  ].join("\n");
  const badReorder = reorderGoalsInOverviewMarkdown(unclosedFenceReorder, {
    projectKey: "alpha",
    orderedGoalIds: ["g-2", "g-1"],
  });
  assert.equal(badReorder.ok, false);

  // Single-visible-goal reorder with unclosed fence in goal 1 swallowing goal 2 MUST fail (not early-return ok)
  const swallowedSecondGoal = [
    "## Alpha <!-- project:alpha -->",
    "### [g-1] Goal One",
    "```md",
    "unclosed in goal 1",
    "### [g-2] Goal Two",
    "- **状态**: on-track <!-- goal-status -->",
    "",
  ].join("\n");
  const badSingleReorder = reorderGoalsInOverviewMarkdown(swallowedSecondGoal, {
    projectKey: "alpha",
    orderedGoalIds: ["g-2", "g-1"],
  });
  assert.equal(badSingleReorder.ok, false);

  // Delete rejects duplicate goal ID across Setext split (never expands delete scope beyond baseline)
  const setextDupGoal = [
    "## Alpha <!-- project:a -->",
    "### [g] G",
    "text",
    "",
    "Notes",
    "-----",
    "### [g] Another goal",
    "",
  ].join("\n");
  const delSetextDup = deleteGoalInOverviewMarkdown(setextDupGoal, {
    projectKey: "a",
    goalId: "g",
  });
  assert.equal(delSetextDup.ok, false);

  // Bare CR characters before a deleted goal must NOT be stripped beyond baseline (?:\r?\n)+$
  const bareCrDoc = "## Alpha <!-- project:a -->\rkeep\r\r\r### [g] Goal\rdrop";
  const delBareCr = deleteGoalInOverviewMarkdown(bareCrDoc, {
    projectKey: "a",
    goalId: "g",
  });
  assert.equal(delBareCr.ok, true);
  if (delBareCr.ok) {
    assert.ok(delBareCr.content.includes("keep\r\r\r"));
  }

  // 5. Mixed CRLF/LF file: upserting an LF-terminated item line must preserve its newline (never join next line)
  const mixedEol =
    "## Alpha <!-- project:alpha -->\r\n" +
    "### [g-1] Goal One\r\n" +
    "- **状态**: on-track <!-- goal-status -->\n" +
    '- [i-1] [open] First proposal <!-- meta:{"origin":"agent","autonomy":"manual","kind":"proposal"} -->\n' +
    '- [i-2] [open] Second proposal <!-- meta:{"origin":"agent","autonomy":"manual","kind":"proposal"} -->\n';
  const settled = upsertExecutionItemInOverviewMarkdown(mixedEol, {
    projectKey: "alpha",
    goalId: "g-1",
    item: {
      id: "i-1",
      status: "dropped",
      title: "First proposal",
      origin: "agent",
      autonomy: "manual",
      kind: "proposal",
      outcome: "dropped",
      settledAt: "2026-12-20T12:00:00Z",
    },
  });
  assert.equal(settled.ok, true);
  if (settled.ok) {
    const parsedAfter = parseOverviewMarkdown(settled.content);
    assert.deepEqual(
      parsedAfter.projects[0]?.goals[0]?.items.map((it) => it.id),
      ["i-1", "i-2"],
    );
  }

  // 6. Non-target byte-preservation invariant across add, update, reorder, delete
  const prefix = "\uFEFFIntro note before projects.\n\n";
  const midNonGoal = "### Unmanaged Notes\nVerbatim paragraph with `inline` and symbols #1.\n\n";
  const suffix = "\nOther Section\n=============\nTrailing unmanaged prose.\n";
  const doc =
    prefix +
    "## Alpha <!-- project:alpha -->\n" +
    "- **自主状态**: active <!-- autonomy:status -->\n\n" +
    "### [g-1] One\n- **状态**: on-track <!-- goal-status -->\n\n" +
    midNonGoal +
    "### [g-2] Two\n- **状态**: on-track <!-- goal-status -->\n" +
    suffix;

  const added = addGoalInOverviewMarkdown(doc, {
    projectKey: "alpha",
    projectLabel: "Alpha",
    goalId: "g-3",
    title: "Three",
  });
  assert.equal(added.ok, true);
  if (!added.ok) return;
  assert.ok(added.content.startsWith(prefix));
  assert.ok(added.content.includes(midNonGoal));
  assert.ok(added.content.endsWith(suffix));

  const updated = updateGoalInOverviewMarkdown(added.content, {
    projectKey: "alpha",
    goalId: "g-1",
    title: "One Revised",
    note: "Updated note",
  });
  assert.equal(updated.ok, true);
  if (!updated.ok) return;
  assert.ok(updated.content.startsWith(prefix));
  assert.ok(updated.content.includes(midNonGoal));
  assert.ok(updated.content.endsWith(suffix));

  const reord = reorderGoalsInOverviewMarkdown(updated.content, {
    projectKey: "alpha",
    orderedGoalIds: ["g-3", "g-1", "g-2"],
  });
  assert.equal(reord.ok, true);
  if (!reord.ok) return;
  assert.ok(reord.content.startsWith(prefix));
  assert.ok(reord.content.includes(midNonGoal));
  assert.ok(reord.content.endsWith(suffix));

  const delFinal = deleteGoalInOverviewMarkdown(reord.content, {
    projectKey: "alpha",
    goalId: "g-3",
  });
  assert.equal(delFinal.ok, true);
  if (!delFinal.ok) return;
  assert.ok(delFinal.content.startsWith(prefix));
  assert.ok(delFinal.content.includes(midNonGoal));
  assert.ok(delFinal.content.endsWith(suffix));
});

test("formatOverviewGoalItemCount omits zero/done/dropped-only goals and renders restrained active counts", () => {
  assert.equal(formatOverviewGoalItemCount([]), null);
  assert.equal(formatOverviewGoalItemCount([{ status: "dropped" }]), null);
  assert.equal(formatOverviewGoalItemCount([{ status: "done" }]), null);
  assert.equal(
    formatOverviewGoalItemCount([{ status: "done" }, { status: "dropped" }]),
    null,
  );
  assert.equal(
    formatOverviewGoalItemCount([{ status: "open" }, { status: "done" }, { status: "dropped" }]),
    "1 项",
  );
  assert.equal(
    formatOverviewGoalItemCount([{ status: "in-progress" }, { status: "in-progress" }]),
    "2 进行中",
  );
  assert.equal(
    formatOverviewGoalItemCount([
      { status: "in-progress" },
      { status: "open" },
      { status: "done" },
      { status: "dropped" },
    ]),
    "1 进行中 · 共 2 项",
  );
});

test("formatQuickCaptureReceipt distinguishes scheduled zero-wakeup, immediate, in-progress claimed, and closed receipt states", () => {
  const scheduledPending = formatQuickCaptureReceipt(
    {
      id: "cap-1",
      text: "Review release checklist",
      status: "pending",
      createdAt: "2026-12-20T12:00:00Z",
    },
    "scheduled",
  );
  assert.ok(scheduledPending.includes("每日定时统一处理"));
  assert.ok(!scheduledPending.includes("自动归类"));

  const immediatePending = formatQuickCaptureReceipt(
    {
      id: "cap-2",
      text: "Review release checklist",
      status: "pending",
      createdAt: "2026-12-20T12:00:00Z",
    },
    "immediate",
  );
  assert.ok(immediatePending.includes("自动归类"));

  const claimedInProgress = formatQuickCaptureReceipt(
    {
      id: "cap-claimed",
      text: "Review release checklist",
      status: "queued",
      createdAt: "2026-12-20T12:00:00Z",
      receiptSummary: "Assistant 待处理",
    },
    "scheduled",
  );
  assert.ok(claimedInProgress.includes("处理中 · Assistant 待处理"));
  assert.ok(!claimedInProgress.includes("已处理"));

  const processedJournal = formatQuickCaptureReceipt(
    {
      id: "cap-3",
      text: "Review release checklist",
      status: "triaged",
      createdAt: "2026-12-20T12:00:00Z",
      receiptSummary: "已归入 Workflow",
    },
    "scheduled",
  );
  assert.ok(processedJournal.includes("已处理"));
  assert.ok(processedJournal.includes("已归入 Workflow"));
});

test("findMarkdownSection ignores indented --- inside YAML block scalars and targets the real section", () => {
  const doc = [
    "---",
    "title: Notes",
    "summary: |",
    "  ---",
    "  ## Vision",
    "  Not real frontmatter end",
    "---",
    "",
    "## Vision",
    "Real vision body.",
    "",
  ].join("\n");

  const found = findMarkdownSection(doc, "## Vision");
  assert.equal(found.status, "found");
  if (found.status !== "found") return;
  assert.equal(found.body.trim(), "Real vision body.");

  const spliced = spliceMarkdownSectionBody(doc, "## Vision", "Updated vision body.");
  assert.equal(spliced.ok, true);
  if (!spliced.ok) return;
  assert.ok(spliced.content.includes("summary: |\n  ---\n  ## Vision\n  Not real frontmatter end\n---"));
  assert.ok(spliced.content.includes("## Vision\nUpdated vision body."));
});

const FEEDBACK_DOC = [
  "## Alpha <!-- project:alpha -->",
  "- **自主状态**: active · 正常推进 <!-- autonomy:status -->",
  "",
  "### [g-1] Goal One",
  "- **状态**: on-track <!-- goal-status -->",
  '- [v-1] [dropped] Visual one <!-- meta:{"origin":"agent","autonomy":"manual","kind":"proposal","category":"视觉","track":"spark","outcome":"low_quality_noise","settledAt":"2026-12-20T08:00:00Z"} -->',
  '- [v-2] [dropped] Visual two <!-- meta:{"origin":"agent","autonomy":"manual","kind":"proposal","category":" 视觉 ","outcome":"low_quality_noise","settledAt":"2026-12-20T09:00:00Z"} -->',
  '- [p-1] [dropped] Perf one <!-- meta:{"origin":"agent","autonomy":"manual","kind":"proposal","category":"性能","outcome":"low_quality_noise","settledAt":"2026-12-20T10:00:00Z"} -->',
  '- [old-1] [dropped] Legacy dropped <!-- meta:{"origin":"agent","autonomy":"auto","kind":"proposal","outcome":"dropped","settledAt":"2026-12-20T11:00:00Z"} -->',
  '- [old-2] [done] Legacy reverted <!-- meta:{"origin":"agent","autonomy":"auto","kind":"task","outcome":"reverted","settledAt":"2026-12-20T12:00:00Z"} -->',
  "",
].join("\n");

test("proposal feedback round-trips through Markdown and legacy outcomes stay readable", () => {
  const items = parseOverviewMarkdown(FEEDBACK_DOC).projects[0]!.goals[0]!.items;
  assert.deepEqual(
    items.map((it) => [it.outcome, it.category, it.track]),
    [
      ["low_quality_noise", "视觉", "spark"],
      ["low_quality_noise", "视觉", undefined],
      ["low_quality_noise", "性能", undefined],
      ["dropped", undefined, undefined],
      ["reverted", undefined, undefined],
    ],
  );
  for (const outcome of ["adopted", "adjusted", "dropped", "reverted", "not_adopted", "spark", "low_quality_noise"] as const) {
    const line = formatExecutionItemLine({ ...items[0]!, outcome });
    const reparsed = parseOverviewMarkdown(`## A <!-- project:a -->\n### [g-1] G\n${line}\n`).projects[0]!.goals[0]!.items[0]!;
    assert.deepEqual(
      [reparsed.outcome, reparsed.category, reparsed.track, reparsed.title],
      [outcome, "视觉", "spark", "Visual one"],
    );
  }
});

const settledItem = (
  n: number,
  outcome: ExecutionItemOutcome,
  extra: { category?: string; kind?: "proposal" | "task" } = {},
) => ({
  id: `s-${n}`,
  status: "dropped" as const,
  origin: "agent" as const,
  autonomy: "auto" as const,
  kind: extra.kind ?? ("proposal" as const),
  category: extra.category,
  outcome,
  settledAt: new Date(Date.UTC(2026, 11, 20, 0, n)).toISOString(),
});

test("declining or keeping proposals never brakes a project or a class (property)", () => {
  fc.assert(
    fc.property(
      fc.array(
        fc.tuple(
          fc.constantFrom("not_adopted" as const, "spark" as const, "dropped" as const),
          fc.constantFrom("视觉", "性能", undefined),
        ),
        { maxLength: 20 },
      ),
      (rows) => {
        const items = rows.map(([outcome, category], n) => settledItem(n, outcome, { category }));
        assert.deepEqual(computeProjectAutonomyBrake(items), { tripped: false, consecutiveNegative: 0 });
        assert.deepEqual(computePausedProposalClasses(items), []);
      },
    ),
  );
});

test("low-quality noise pauses only its own class and never the project (property)", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("视觉", "性能", "文案", undefined), { maxLength: 20 }),
      (categories) => {
        const items = categories.map((category, n) => settledItem(n, "low_quality_noise", { category }));
        assert.equal(computeProjectAutonomyBrake(items).tripped, false);
        const expected = ["视觉", "性能", "文案", undefined]
          .filter((category) => categories.filter((c) => c === category).length >= 2)
          .map((category) => category ?? "未分类");
        assert.deepEqual(
          computePausedProposalClasses(items).map((c) => c.category).sort(),
          expected.sort(),
        );
      },
    ),
  );
});

test("project and class streaks read only the signals that belong to them", () => {
  // Declined proposals between two regressions must not hide the regressions.
  assert.equal(
    computeProjectAutonomyBrake([
      settledItem(1, "reverted", { kind: "task" }),
      settledItem(2, "not_adopted"),
      settledItem(3, "low_quality_noise"),
      settledItem(4, "reverted", { kind: "task" }),
    ]).tripped,
    true,
  );
  assert.equal(
    computeProjectAutonomyBrake([
      settledItem(1, "reverted", { kind: "task" }),
      settledItem(2, "adopted", { kind: "task" }),
      settledItem(3, "reverted", { kind: "task" }),
    ]).tripped,
    false,
  );
  // A plain decline neither forgives nor worsens a noise streak; kept or adopted work ends it.
  const noiseAround = (middle: ExecutionItemOutcome) =>
    computePausedProposalClasses([
      settledItem(1, "low_quality_noise", { category: "Visual" }),
      settledItem(2, middle, { category: "visual" }),
      settledItem(3, "low_quality_noise", { category: "visual " }),
    ]).length;
  assert.equal(noiseAround("not_adopted"), 1);
  assert.equal(noiseAround("spark"), 0);
  assert.equal(noiseAround("adopted"), 0);
});

test("restoring one class leaves other classes, the project brake and every other byte alone", () => {
  const doc = FEEDBACK_DOC.replace('"category":"性能"', '"category":"视觉"');
  const before = parseOverviewMarkdown(doc).projects[0]!;
  const beforeItems = before.goals.flatMap((g) => g.items);
  assert.deepEqual(computePausedProposalClasses(beforeItems, before.categoryResets), [
    { category: "视觉", consecutiveNoise: 3 },
  ]);

  const first = resetProposalClassInOverviewMarkdown(doc, {
    projectKey: "alpha",
    category: "视觉",
    resetAt: "2026-12-20T09:30:00.000Z",
  });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  const added = first.content.split("\n").filter((line) => !doc.split("\n").includes(line));
  assert.equal(added.length, 1);
  assert.equal(first.content.replace(`${added[0]}\n`, ""), doc);

  const after = parseOverviewMarkdown(first.content).projects[0]!;
  assert.equal(after.autonomyState, "active");
  assert.equal(after.autonomyNote, "正常推进");
  assert.equal(after.brakeResetAt, undefined);
  assert.deepEqual(computePausedProposalClasses(after.goals.flatMap((g) => g.items), after.categoryResets), []);

  const second = resetProposalClassInOverviewMarkdown(first.content, {
    projectKey: "alpha",
    category: "性能",
    resetAt: "2026-12-21T00:00:00.000Z",
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.deepEqual(parseOverviewMarkdown(second.content).projects[0]!.categoryResets, {
    视觉: "2026-12-20T09:30:00.000Z",
    性能: "2026-12-21T00:00:00.000Z",
  });
  assert.equal(second.content.split("\n").length, first.content.split("\n").length);
});
