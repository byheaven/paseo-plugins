import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_ASK_INBOX_CONFIG,
  parseAskInboxConfig,
} from "./settings";

test("parseAskInboxConfig isolates malformed projectOverview without resetting existing settings", () => {
  const parsed = parseAskInboxConfig({
    inlineChatAnnotations: false,
    scrollToLatestReplyTop: false,
    foldLongReplies: false,
    hostLabelStripPrefix: "Work ",
    extraAllowedRoots: ["~/docs"],
    projectRules: [
      {
        key: "alpha",
        label: "Alpha",
        order: 10,
        repoNames: ["alpha-app"],
        pathFragments: ["/alpha"],
        keywords: ["alpha"],
        matchPrimaryBot: false,
        botMatch: "AlphaBot",
      },
    ],
    handoffGuidance: "Keep it simple",
    promptTitlePathMarkers: ["/routines/"],
    projectOverview: {
      enabled: true,
      writeMode: "invalid-mode",
      projects: [{ key: "", label: "Broken" }],
    },
  });

  assert.equal(parsed.inlineChatAnnotations, false);
  assert.equal(parsed.scrollToLatestReplyTop, false);
  assert.equal(parsed.foldLongReplies, false);
  assert.equal(parsed.hostLabelStripPrefix, "Work ");
  assert.deepEqual(parsed.extraAllowedRoots, ["~/docs"]);
  assert.equal(parsed.projectRules.length, 1);
  assert.equal(parsed.projectRules[0]?.key, "alpha");
  assert.equal(parsed.handoffGuidance, "Keep it simple");
  assert.deepEqual(parsed.promptTitlePathMarkers, ["/routines/"]);
  assert.deepEqual(parsed.projectOverview, DEFAULT_ASK_INBOX_CONFIG.projectOverview);
});

test("parseAskInboxConfig validates valid projectOverview including direct and bot-pr vision modes", () => {
  const parsed = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      overviewPath: "~/notes/projects-overview.md",
      capturePath: "~/notes/quick-captures.md",
      captureMatchPrimaryBot: true,
      maxAgentProposalsPerProject: 5,
      projects: [
        {
          key: "product",
          label: "Product",
          order: 1,
          teamRepo: true,
          botMatch: "ProductBot",
          botServerId: "srv-main",
          vision: {
            path: "~/repos/product/docs/vision.md",
            editMode: "bot-pr",
            targetBranch: "main",
          },
          githubSources: [
            {
              id: "product-gh",
              repo: "org/app",
              queries: [
                {
                  id: "ideas",
                  state: "open",
                  labels: ["idea"],
                  excludeLabels: ["wontfix"],
                  itemKind: "idea",
                  autonomy: "manual",
                  limit: 50,
                },
              ],
            },
          ],
        },
      ],
    },
  });

  assert.equal(parsed.projectOverview.enabled, true);
  assert.equal(parsed.projectOverview.writeMode, "primary");
  assert.equal(parsed.projectOverview.projects.length, 1);
  assert.equal(parsed.projectOverview.projects[0]?.vision?.editMode, "bot-pr");
  assert.equal(parsed.projectOverview.projects[0]?.githubSources[0]?.repo, "org/app");
});

test("parseAskInboxConfig rejects malformed github repo strings", () => {
  const parsed = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      overviewPath: "~/notes/overview.md",
      projects: [
        {
          key: "bad",
          label: "Bad",
          githubSources: [
            {
              id: "bad-gh",
              repo: "org/app --search evil",
              queries: [{ id: "q1", state: "open" }],
            },
          ],
        },
      ],
    },
  });

  assert.equal(parsed.projectOverview.enabled, false);
  assert.deepEqual(parsed.projectOverview.projects, []);
});

test("H5 & M3: rejects teamRepo+direct, bot-pr+sectionHeading, duplicate keys, and non-ASCII project keys", () => {
  const teamDirect = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      projects: [
        { key: "team", label: "Team", teamRepo: true, vision: { path: "~/repo/v.md" } },
      ],
    },
  });
  assert.equal(teamDirect.projectOverview.enabled, false);

  const prSection = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      projects: [
        {
          key: "team",
          label: "Team",
          teamRepo: true,
          vision: { path: "~/repo/v.md", editMode: "bot-pr", sectionHeading: "## Vision" },
        },
      ],
    },
  });
  assert.equal(prSection.projectOverview.enabled, false);

  const dupKeys = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      projects: [
        { key: "Alpha", label: "A1" },
        { key: "alpha", label: "A2" },
      ],
    },
  });
  assert.equal(dupKeys.projectOverview.enabled, false);

  const unicodeKey = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      projects: [{ key: "中文项目", label: "中文" }],
    },
  });
  assert.equal(unicodeKey.projectOverview.enabled, false);
});

test("daily note capture settings validate template, timezone, section heading, and scheduled dispatch mode", () => {
  const valid = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      overviewPath: "~/notes/projects-overview.md",
      captureDailyTemplate: "~/notes/daily/{YYYY-MM-DD}.md",
      captureTimeZone: "Asia/Shanghai",
      captureSectionHeading: "## [[quick capture]]",
      captureDispatchMode: "scheduled",
      projects: [],
    },
  });
  assert.equal(valid.projectOverview.enabled, true);
  assert.equal(valid.projectOverview.captureDailyTemplate, "~/notes/daily/{YYYY-MM-DD}.md");
  assert.equal(valid.projectOverview.captureTimeZone, "Asia/Shanghai");
  assert.equal(valid.projectOverview.captureSectionHeading, "## [[quick capture]]");
  assert.equal(valid.projectOverview.captureDispatchMode, "scheduled");
  assert.deepEqual(valid.projectOverview.captureReservedTokens, []);

  const withReserved = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: "~/notes/daily/{YYYY-MM-DD}.md",
      captureReservedTokens: ["reserved-marker:", "intake-tag:"],
      projects: [],
    },
  });
  assert.deepEqual(withReserved.projectOverview.captureReservedTokens, [
    "reserved-marker:",
    "intake-tag:",
  ]);

  // Backwards-compatible default
  const legacy = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      capturePath: "~/notes/quick-captures.md",
      projects: [],
    },
  });
  assert.equal(legacy.projectOverview.enabled, true);
  assert.equal(legacy.projectOverview.captureDispatchMode, "immediate");
  assert.equal(legacy.projectOverview.captureDailyTemplate, "");

  // Rejects template missing {YYYY-MM-DD}
  const missingPlaceholder = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: "~/notes/daily/today.md",
      projects: [],
    },
  });
  assert.equal(missingPlaceholder.projectOverview.enabled, false);

  // Rejects relative template or path traversal
  const traversal = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: "~/notes/../secrets/{YYYY-MM-DD}.md",
      projects: [],
    },
  });
  assert.equal(traversal.projectOverview.enabled, false);

  // Rejects non-markdown template extension
  const nonMd = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: "~/notes/daily/{YYYY-MM-DD}.txt",
      projects: [],
    },
  });
  assert.equal(nonMd.projectOverview.enabled, false);

  // Rejects invalid IANA time zone
  const badTz = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: "~/notes/daily/{YYYY-MM-DD}.md",
      captureTimeZone: "Mars/Olympus_Mons",
      projects: [],
    },
  });
  assert.equal(badTz.projectOverview.enabled, false);

  // Rejects non-ATX captureSectionHeading
  const badHeading = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureDailyTemplate: "~/notes/daily/{YYYY-MM-DD}.md",
      captureSectionHeading: "Quick Capture",
      projects: [],
    },
  });
  assert.equal(badHeading.projectOverview.enabled, false);
});

test("captureAdapterCommand validates executable path safety and requires scheduled dispatch mode", () => {
  const valid = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureAdapterCommand: "~/bin/capture-adapter",
      captureDispatchMode: "scheduled",
      projects: [],
    },
  });
  assert.equal(valid.projectOverview.enabled, true);
  assert.equal(valid.projectOverview.captureAdapterCommand, "~/bin/capture-adapter");

  // Rejects immediate dispatch mode with external adapter
  const immediate = parseAskInboxConfig({
    projectOverview: {
      enabled: true,
      writeMode: "primary",
      captureAdapterCommand: "/usr/local/bin/capture-adapter",
      captureDispatchMode: "immediate",
      projects: [],
    },
  });
  assert.equal(immediate.projectOverview.enabled, false);

  // Rejects relative paths, traversal, or shell/whitespace characters
  for (const badCmd of [
    "capture-adapter",
    "~/bin/../sbin/capture-adapter",
    "/usr/local/bin/capture adapter --flag",
    "/usr/local/bin/adapter;rm",
  ]) {
    const res = parseAskInboxConfig({
      projectOverview: {
        enabled: true,
        writeMode: "primary",
        captureAdapterCommand: badCmd,
        captureDispatchMode: "scheduled",
        projects: [],
      },
    });
    assert.equal(res.projectOverview.enabled, false, `expected reject for ${badCmd}`);
  }
});
