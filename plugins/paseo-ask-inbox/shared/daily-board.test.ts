import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDailyBoardSummary, parseDailyBoard } from "./daily-board";
import { parseReportBlocks } from "./report-blocks";

const CANONICAL_NOVA_BOARD = `# 今日看板 · Nova（2026-12-08）
昨日构建全部绿灯，今日发布清单已整理 [发布清单](file:///Users/demo/notes/daily/2026-12-08.md)

## 待你处理
- **确认下周发布窗口**：选定后即可开始准备镜像，未覆盖的边界已在文档标出 [发布计划](file:///Users/demo/notes/docs/release-plan.md)

## 昨日成果
- **导航栏响应排版已修复**：窄屏不再截断操作按钮，变更已合入主干 [变更记录](file:///Users/demo/notes/docs/changelog.md#L1620-L1640)
- **两份性能压测报告已生成**：冷启动与内存占用基线均已落盘 [压测报告](file:///Users/demo/notes/reports/bench.md) · [GitHub PR](https://github.com/example/toolkit/pull/238)

## 正在跑
- 端到端回归套件 — 正在跑移动端与桌面端基线用例
- 依赖安全审计 — 核对锁文件与许可证清单中

## 旧备忘（无新变化）
- 抽检暗色主题图标对比度（无新变化）
- 评估日志压缩策略（无新变化）
`;

const CALM_ALPHA_BOARD = `# 今日看板 · alpha-app（2026-12-08）

## 待你处理
- 暂无新事项

## 昨日成果
- **搜索索引重建提速上线**：增量刷新耗时下降明显，出问题可一键回退 [PR #2210](https://github.com/example/alpha/pull/2210)

## 正在跑
- 夜间稳定性巡检 — 观察连接重连表现中
`;

const DIGEST_REPORT = `**每日技术摘录 · 2026-12-08**

1. **一句概览**：新增 3 篇，精选 2 篇，归档 1 篇，待阅剩余 18 篇。

### 需要你定
- 暂无

### 值得读
- [Building Reliable Tool Loops](https://example.com/tool-loops)（12 分钟）：拆解多轮工具调用架构。

### 已归档
- [旧版接口公告](https://example.com/old)：已归档备查。
`;

const SUMMARY_REPORT = `## 每日汇总 · 2026-12-07

### 关键指标变化
- 昨日接口延迟平稳，核心队列无积压。

### 后续关注
- 本周继续观察高峰期吞吐表现。
`;

test("parses canonical Nova daily board into three slots, headline links, collapsed reminders, and block matches", () => {
  const blocks = parseReportBlocks(CANONICAL_NOVA_BOARD);
  const board = parseDailyBoard(CANONICAL_NOVA_BOARD, blocks);
  assert.ok(board);
  assert.equal(board.title, "Nova 今日看板");
  assert.equal(board.subjectLabel, "Nova");
  assert.equal(board.dateLabel, "2026-12-08");
  assert.match(board.headline, /昨日构建全部绿灯/);
  assert.equal(board.headlineFileLinks.length, 1);
  assert.equal(board.headlineFileLinks[0]!.label, "发布清单");

  assert.equal(board.needsYou.length, 1);
  assert.equal(board.needsYou[0]!.title, "确认下周发布窗口");
  assert.match(board.needsYou[0]!.detail, /准备镜像/);
  assert.equal(board.needsYou[0]!.fileLinks.length, 1);
  assert.ok(board.needsYou[0]!.blockId);

  assert.equal(board.yesterday.length, 2);
  assert.equal(board.yesterday[0]!.title, "导航栏响应排版已修复");
  assert.equal(board.yesterday[0]!.detail, "窄屏不再截断操作按钮，变更已合入主干");
  assert.equal(board.yesterday[0]!.fileLinks[0]!.lineStart, 1620);
  assert.equal(board.yesterday[1]!.detail, "冷启动与内存占用基线均已落盘");
  assert.equal(board.yesterday[1]!.fileLinks.length, 1);
  assert.equal(board.yesterday[1]!.webLinks.length, 1);
  assert.equal(board.yesterday[1]!.webLinks[0]!.url, "https://github.com/example/toolkit/pull/238");

  assert.equal(board.running.length, 2);
  assert.equal(board.running[0]!.title, "端到端回归套件");
  assert.equal(board.running[0]!.detail, "正在跑移动端与桌面端基线用例");

  assert.equal(board.unchangedReminders.length, 2);
  assert.equal(board.extraSections.length, 0);

  const summary = formatDailyBoardSummary(board);
  assert.match(summary, /待处理 1 · 昨日成果 2 · 正在跑 2/);
  assert.match(summary, /确认下周发布窗口/);
});

test("filters empty sentinel bullets and preserves hyphenated subject names", () => {
  const board = parseDailyBoard(CALM_ALPHA_BOARD);
  assert.ok(board);
  assert.equal(board.subjectLabel, "alpha-app");
  assert.equal(board.title, "alpha-app 今日看板");
  assert.equal(board.needsYou.length, 0);
  assert.equal(board.yesterday.length, 1);
  assert.equal(board.yesterday[0]!.webLinks[0]!.label, "PR #2210");
  assert.equal(board.running.length, 1);
  assert.equal(board.unchangedReminders.length, 0);
  assert.match(formatDailyBoardSummary(board), /^无新待办 · 昨日成果 1 · 正在跑 1/);
});

test("preserves unexpected warning sections instead of silently dropping them", () => {
  const withAlert = `# 今日看板 · Nova（2026-12-08）

## 待你处理
- 暂无

## 昨日成果
- **早报看板上线**：打开收件箱可直接扫完

## 风险与未验证提醒
- 紧凑屏尚未实测，若样式异常可直接一键撤回
`;
  const board = parseDailyBoard(withAlert);
  assert.ok(board);
  assert.equal(board.extraSections.length, 1);
  assert.equal(board.extraSections[0]!.title, "风险与未验证提醒");
  assert.match(board.extraSections[0]!.items[0]!.title, /紧凑屏尚未实测/);
});

test("returns null for non-dashboard digest and summary reports", () => {
  assert.equal(parseDailyBoard(DIGEST_REPORT), null);
  assert.equal(parseDailyBoard(SUMMARY_REPORT), null);
  assert.equal(parseDailyBoard("纯文本回复，没有分栏结构。"), null);
});
