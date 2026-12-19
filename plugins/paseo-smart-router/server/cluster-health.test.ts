import { describe, expect, test } from "bun:test";
import { matchBusyProcessPatterns, matchBusyProcessPatternsDetailed, parseMacVmStatAvailableBytes } from "./cluster-health";

describe("parseMacVmStatAvailableBytes", () => {
  test("conservatively sums free, inactive, and speculative pages excluding purgeable overlap", () => {
    const sample = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                10000.",
      "Pages active:                             200000.",
      "Pages inactive:                           300000.",
      "Pages speculative:                         20000.",
      "Pages throttled:                               0.",
      "Pages wired down:                         150000.",
      "Pages purgeable:                           30000.",
    ].join("\n");

    const bytes = parseMacVmStatAvailableBytes(sample);
    expect(bytes).toBe((10000 + 300000 + 20000) * 16384);
  });

  test("returns null on empty or unparseable output", () => {
    expect(parseMacVmStatAvailableBytes("")).toBeNull();
    expect(parseMacVmStatAvailableBytes("unexpected output")).toBeNull();
  });
});

describe("matchBusyProcessPatterns", () => {
  test("matches configured process regexes case-insensitively and reports invalid regexes", () => {
    const psLines = [
      "/usr/sbin/syslogd",
      "/Users/dev/actions-runner/bin/Runner.Worker spawnclient 152 155",
      "xcodebuild -workspace App.xcworkspace -scheme App archive",
    ];

    const detailed = matchBusyProcessPatternsDetailed(psLines, [
      "Runner\\.Worker",
      "xcodebuild.*archive",
      "[unclosed-regex",
      "nonexistent-tool",
    ]);

    expect(detailed.matches).toEqual(["Runner\\.Worker", "xcodebuild.*archive"]);
    expect(detailed.invalidPatterns).toEqual(["[unclosed-regex"]);
    expect(matchBusyProcessPatterns(psLines, ["Runner\\.Worker"])).toEqual(["Runner\\.Worker"]);
  });

  test("returns empty array when no pattern matches", () => {
    expect(matchBusyProcessPatterns(["node server.js"], ["Runner\\.Worker"])).toEqual([]);
  });
});
