import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalAccountFamilyDir,
  defaultIsolatedAccountRelativePath,
  deriveAccountSlotSlug,
} from "../shared/provider-family";
import {
  extractAntigravityIsolatedHome,
  inspectAntigravityIsolatedHome,
  parseAntigravityUsagePayload,
  resolveConfinedIsolatedDir,
} from "./profile-usage-probe";

describe("unified ~/.ai-accounts path derivation", () => {
  it("maps provider families and strips long plugin prefixes cleanly", () => {
    expect(canonicalAccountFamilyDir("codex")).toBe("codex");
    expect(canonicalAccountFamilyDir("claude")).toBe("claude");
    expect(canonicalAccountFamilyDir("better-paseo-antigravity")).toBe("antigravity");

    expect(deriveAccountSlotSlug("codex", "codex-work")).toBe("work");
    expect(deriveAccountSlotSlug("claude", "claude-api")).toBe("api");
    expect(deriveAccountSlotSlug("better-paseo-antigravity", "better-paseo-antigravity-work")).toBe(
      "work",
    );

    expect(defaultIsolatedAccountRelativePath("codex", "codex-work")).toBe("~/.ai-accounts/codex/work");
    expect(defaultIsolatedAccountRelativePath("claude", "claude-api")).toBe("~/.ai-accounts/claude/api");
    expect(
      defaultIsolatedAccountRelativePath("better-paseo-antigravity", "better-paseo-antigravity-work"),
    ).toBe("~/.ai-accounts/antigravity/work");
  });

  it("confines isolated dirs under home and rejects symlinks, reserved dirs, and non-empty targets", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-accounts-test-"));
    try {
      const resolved = await resolveConfinedIsolatedDir(undefined, "codex", "codex-work", fakeHome);
      expect(resolved).toBe(join(fakeHome, ".ai-accounts", "codex", "work"));

      await expect(
        resolveConfinedIsolatedDir("/tmp/outside", "codex", "codex-work", fakeHome),
      ).rejects.toThrow("用户主目录下");

      await expect(
        resolveConfinedIsolatedDir("~/.codex/sub", "codex", "codex-work", fakeHome),
      ).rejects.toThrow("保留目录");

      await expect(
        resolveConfinedIsolatedDir("~/.paseo/accounts/work", "codex", "codex-work", fakeHome),
      ).rejects.toThrow("保留目录");

      const nonEmpty = join(fakeHome, ".ai-accounts", "codex", "existing");
      await mkdir(nonEmpty, { recursive: true });
      await writeFile(join(nonEmpty, "auth.json"), "{}", "utf8");
      await expect(
        resolveConfinedIsolatedDir("~/.ai-accounts/codex/existing", "codex", "codex-existing", fakeHome),
      ).rejects.toThrow("非空");

      const realTarget = join(fakeHome, "real-dir");
      await mkdir(realTarget, { recursive: true });
      const linkedParent = join(fakeHome, ".ai-accounts", "linked");
      await symlink(realTarget, linkedParent);
      await expect(
        resolveConfinedIsolatedDir("~/.ai-accounts/linked/sub", "codex", "codex-sub", fakeHome),
      ).rejects.toThrow("符号链接");
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });
});

describe("Antigravity real isolation helpers", () => {
  it("extracts isolated account root only from --gemini-dir <root>/.gemini or forced HOME", () => {
    expect(
      extractAntigravityIsolatedHome(
        [
          "agy",
          "--settings",
          '{"useG1Credits":false}',
          "acp",
          "--disable-telemetry",
          "--gemini-dir",
          "/Users/example/.ai-accounts/antigravity/work/.gemini",
          "--app-data-dir",
          "antigravity-cli",
        ],
        { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
      ),
    ).toBe("/Users/example/.ai-accounts/antigravity/work");

    expect(
      extractAntigravityIsolatedHome(
        ["agy", "acp", "--gemini-dir=/Users/example/.ai-accounts/antigravity/alt/.gemini"],
        {},
      ),
    ).toBe("/Users/example/.ai-accounts/antigravity/alt");

    // Dead GEMINI_HOME / ANTIGRAVITY_HOME env vars alone do NOT isolate native agy CLI.
    expect(
      extractAntigravityIsolatedHome(["agy", "acp"], {
        GEMINI_HOME: "/Users/example/.ai-accounts/antigravity/work",
        ANTIGRAVITY_HOME: "/Users/example/.ai-accounts/antigravity/work",
      }),
    ).toBeNull();
  });

  it("requires an actual isolated store file and ignores non-credential startup metadata", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sr-agy-iso-"));
    try {
      expect(await inspectAntigravityIsolatedHome(dir)).toEqual({
        hasIsolatedCredentials: false,
        authStatus: "unauthenticated",
      });

      const appData = join(dir, ".gemini", "antigravity-cli");
      await mkdir(appData, { recursive: true });
      await writeFile(join(appData, "installation_id"), "abc", "utf8");
      await writeFile(join(appData, "cli.log"), "hello", "utf8");
      await writeFile(join(appData, "conversation_summaries.db"), "sqlite", "utf8");
      expect(await inspectAntigravityIsolatedHome(dir)).toEqual({
        hasIsolatedCredentials: false,
        authStatus: "unauthenticated",
      });

      await writeFile(join(appData, "antigravity-oauth-token"), "token-bytes", "utf8");
      expect(await inspectAntigravityIsolatedHome(dir)).toEqual({
        hasIsolatedCredentials: true,
        authStatus: "authenticated",
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("parses real agy --print /usage JSON groups and buckets", () => {
    const payload = {
      status: "SUCCESS",
      num_turns: 0,
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.72,
                  reset_time: "2026-12-20T00:30:07Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.98,
                  reset_time: "2026-12-15T15:33:06Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  window: "weekly",
                  remaining_fraction: 0.85,
                  reset_time: "2026-12-18T13:51:07Z",
                },
              ],
            },
          ],
        },
      },
    };
    const parsed = parseAntigravityUsagePayload(payload);
    expect(parsed.windows.map((w) => [w.id, Math.round(w.remainingPct), w.durationSeconds])).toEqual([
      ["gemini-weekly", 72, 604800],
      ["gemini-5h", 98, 18000],
      ["3p-weekly", 85, 604800],
    ]);
  });
});
