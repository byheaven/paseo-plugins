import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_ASK_INBOX_CONFIG,
  parseAskInboxConfig,
} from "./settings";

test("parseAskInboxConfig isolates malformed projectOverview without resetting existing settings", () => {
  const parsed = parseAskInboxConfig({
    inlineChatAnnotations: false,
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
