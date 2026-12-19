import assert from "node:assert/strict";
import test from "node:test";
import { residentBot } from "./bot-identity";
import { parseDailyBoard } from "./daily-board";
import { shortHostLabel } from "./inbox-snapshot";
import {
  classifyBusinessProject,
  findMatchingProjectRule,
  isTruncatedPromptTitle,
} from "./project-classifier";
import { projectGroupRuleSchema } from "./settings";

test("classifyBusinessProject defaults to generic repo and bot grouping with zero config", () => {
  const repoGroup = classifyBusinessProject({
    cwd: "/Users/demo/workspace/alpha-app",
    projectName: "alpha-app",
    agentTitle: "Fix login",
  });
  assert.deepEqual(repoGroup, { key: "repo:alpha-app", label: "alpha-app", order: 100 });

  const botGroup = classifyBusinessProject({
    bot: residentBot({ metadata: { "personal-assistants.bot-id": "primary" } }),
    agentTitle: "Companion",
  });
  assert.deepEqual(botGroup, { key: "bot:primary", label: "Companion", order: 45 });

  const topicChat = classifyBusinessProject({
    bot: residentBot({ labels: { "paseo-bots.bot": "r" } }),
    agentTitle: "Fix login",
    workspaceTitle: "Researcher",
  });
  assert.deepEqual(topicChat, { key: "bot/paseo-bots:r", label: "Researcher", order: 45 });

  const managedNamed = classifyBusinessProject({
    cwd: "/sandbox/managed/wks_01abc",
    projectName: null,
    workspaceTitle: "Managed Scratch",
    agentTitle: "Scratch Task",
  });
  assert.deepEqual(managedNamed, { key: "repo:managed scratch", label: "Managed Scratch", order: 100 });

  const managedUntitled = classifyBusinessProject({
    cwd: "/sandbox/managed/wks_02def",
    projectName: null,
    workspaceTitle: null,
    agentTitle: "Scratch Task",
  });
  assert.deepEqual(managedUntitled, { key: "repo:无项目", label: "无项目", order: 100 });
});

test("classifyBusinessProject applies configured projectRules in order and preserves botMatch", () => {
  const rules = [
    projectGroupRuleSchema.parse({
      key: "alpha",
      label: "Alpha",
      order: 10,
      repoNames: ["alpha-app"],
      pathFragments: ["/alpha-app"],
      keywords: ["alpha"],
      botMatch: "AlphaBot",
    }),
    projectGroupRuleSchema.parse({
      key: "ops",
      label: "Ops",
      order: 20,
      matchPrimaryBot: true,
      keywords: ["daily-ops"],
    }),
  ];

  const byRepo = classifyBusinessProject({
    cwd: "/Users/demo/alpha-app",
    agentTitle: "Release check",
    rules,
  });
  assert.deepEqual(byRepo, { key: "alpha", label: "Alpha", order: 10 });

  const matchedRule = findMatchingProjectRule({
    cwd: "/Users/demo/alpha-app",
    agentTitle: "Release check",
    rules,
  });
  assert.equal(matchedRule?.botMatch, "AlphaBot");

  for (const metadata of [
    { "personal-assistants.bot-id": "primary" },
    { "bot-identity.id": "acme:42", "bot-identity.primary": true },
  ]) {
    const primaryBot = classifyBusinessProject({
      bot: residentBot({ metadata }),
      agentTitle: "Main Assistant",
      rules,
    });
    assert.deepEqual(primaryBot, { key: "ops", label: "Ops", order: 20 });
  }
  const unrelatedId = residentBot({ metadata: { "bot-identity.id": "primary" } });
  assert.equal(classifyBusinessProject({ bot: unrelatedId, agentTitle: "Other", rules }).key, "bot/custom:primary");

  const paCustomLike = classifyBusinessProject({
    bot: residentBot({ metadata: { "personal-assistants.bot-id": "custom:lead" } }),
    agentTitle: "PA",
  });
  const customLead = classifyBusinessProject({
    bot: residentBot({ metadata: { "bot-identity.id": "lead" } }),
    agentTitle: "Custom",
  });
  assert.notEqual(paCustomLike.key, customLead.key);

  // ASCII keyword uses word boundaries so "alphabet" does not falsely match "alpha".
  const nonMatch = classifyBusinessProject({
    cwd: "/Users/demo/other",
    agentTitle: "Alphabet sorting",
    rules,
  });
  assert.equal(nonMatch.key, "repo:other");
});

test("isTruncatedPromptTitle respects generic Follow/Read prefixes and configured path markers", () => {
  assert.equal(isTruncatedPromptTitle("Read and follow /tmp/routine.md"), true);
  assert.equal(isTruncatedPromptTitle("Normal title"), false);
  assert.equal(isTruncatedPromptTitle("notes/routines/daily.md", ["/routines/"]), true);
});

test("shortHostLabel trims optional configured prefix without hardcoding user names", () => {
  assert.equal(shortHostLabel("Studio Mac"), "Studio Mac");
  assert.equal(shortHostLabel("Alice's Mac", "Alice's "), "Mac");
  assert.equal(shortHostLabel("alice's Mini", "Alice's"), "Mini");
  assert.equal(shortHostLabel("Alice's ", "Alice's "), "Alice's");
});

test("parseDailyBoard extracts subject label generically for any bot or project name", () => {
  const sample = `# 今日看板 · Nova（2026-12-08）
一切正常

## 待你处理
- **确认发布**：等待拍板

## 昨日成果
- **构建通过**：全部单测绿灯

## 正在跑
- 监控巡检`;

  const board = parseDailyBoard(sample);
  assert.ok(board);
  assert.equal(board.subjectLabel, "Nova");
  assert.equal(board.title, "Nova 今日看板");
});
