import { describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalAccountFamilyDir,
  defaultIsolatedAccountRelativePath,
  deriveAccountSlotSlug,
} from "../shared/provider-family";
import { manageProviderProfileInputSchema } from "../shared/rpc";
import { selectPoolWindows } from "../shared/routing-engine";
import {
  inspectAntigravityIsolatedHome,
  parseAntigravityUsagePayload,
} from "./engine-profile-probes";
import {
  assertIsolatedDirUniqueAcrossProviders,
  extractAntigravityIsolatedHome,
  resolveConfinedIsolatedDir,
} from "./isolated-home-guard";

describe("unified ~/.ai-accounts path derivation & H1/H2 confinement", () => {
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

  it("blocks POSIX backslashes, uppercase reserved dirs, 0777 existing dirs, symlinks, and traversal", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-accounts-test-"));
    try {
      const resolved = await resolveConfinedIsolatedDir(undefined, "codex", "codex-work", fakeHome);
      expect(resolved).toBe(join(fakeHome, ".ai-accounts", "codex", "work"));

      await expect(
        resolveConfinedIsolatedDir("/tmp/outside", "codex", "codex-work", fakeHome),
      ).rejects.toThrow("用户主目录下");

      await expect(
        resolveConfinedIsolatedDir("~/.CODEX/sub", "codex", "codex-work", fakeHome),
      ).rejects.toThrow("保留目录");

      await expect(
        resolveConfinedIsolatedDir("~/.GIT/sub", "codex", "codex-work", fakeHome),
      ).rejects.toThrow("保留目录");

      await expect(
        resolveConfinedIsolatedDir("~/.paseo/accounts/work", "codex", "codex-work", fakeHome),
      ).rejects.toThrow("保留目录");

      if (process.platform !== "win32") {
        await expect(
          resolveConfinedIsolatedDir("~/.ai-accounts\\escape/sub", "codex", "codex-work", fakeHome),
        ).rejects.toThrow("反斜杠");

        const looseEmpty = join(fakeHome, ".ai-accounts", "codex", "loose");
        await mkdir(looseEmpty, { recursive: true });
        await chmod(looseEmpty, 0o777);
        await expect(
          resolveConfinedIsolatedDir("~/.ai-accounts/codex/loose", "codex", "codex-loose", fakeHome),
        ).rejects.toThrow("0700");
      }

      const nonEmpty = join(fakeHome, ".ai-accounts", "codex", "existing");
      await mkdir(nonEmpty, { recursive: true, mode: 0o700 });
      await chmod(nonEmpty, 0o700);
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

  it("blocks duplicate or overlapping isolated directories across empty slots (H2) & rejects invalid RPC schemas", async () => {
    const providers = {
      "claude-api": {
        extends: "claude",
        env: { CLAUDE_CONFIG_DIR: "/Users/example/.ai-accounts/claude/api" },
      },
    };
    await expect(
      assertIsolatedDirUniqueAcrossProviders(providers, "/Users/example/.ai-accounts/claude/api"),
    ).rejects.toThrow("冲突或重叠");
    await expect(
      assertIsolatedDirUniqueAcrossProviders(providers, "/Users/example/.ai-accounts/claude/api/nested"),
    ).rejects.toThrow("冲突或重叠");

    // Trailing hyphen ID rejected
    expect(
      manageProviderProfileInputSchema.safeParse({
        action: "create",
        id: "claude-work-",
        extendsProvider: "claude",
        label: "Claude Work",
        kind: "subscription_isolated",
      }).success,
    ).toBe(false);

    // Antigravity api_key rejected at schema level (M6)
    expect(
      manageProviderProfileInputSchema.safeParse({
        action: "create",
        id: "better-paseo-antigravity-work",
        extendsProvider: "better-paseo-antigravity",
        label: "AGY Work",
        kind: "api_key",
        apiKey: "sk-test",
      }).success,
    ).toBe(false);
  });
});

describe("Antigravity real isolation helpers (H3/H5/M3)", () => {
  it("requires forced file storage, honors last --gemini-dir, rejects default home & custom --app-data-dir", () => {
    const fakeHome = "/Users/example";
    expect(
      extractAntigravityIsolatedHome(
        [
          "agy",
          "--settings",
          '{"useG1Credits":false}',
          "acp",
          "--disable-telemetry",
          "--gemini-dir",
          "/Users/example/.ai-accounts/antigravity/first/.gemini",
          "--gemini-dir",
          "/Users/example/.ai-accounts/antigravity/work/.gemini",
          "--app-data-dir",
          "antigravity-cli",
        ],
        { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
        fakeHome,
      ),
    ).toBe("/Users/example/.ai-accounts/antigravity/work");

    // Missing AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 -> rejected (H3)
    expect(
      extractAntigravityIsolatedHome(
        ["agy", "acp", "--gemini-dir=/Users/example/.ai-accounts/antigravity/alt/.gemini"],
        {},
        fakeHome,
      ),
    ).toBeNull();

    // Pointing at default ~/.gemini -> rejected (H3)
    expect(
      extractAntigravityIsolatedHome(
        ["agy", "acp", "--gemini-dir", "/Users/example/.gemini", "--app-data-dir", "antigravity-cli"],
        { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
        fakeHome,
      ),
    ).toBeNull();

    // Custom --app-data-dir mismatch -> rejected (H3)
    expect(
      extractAntigravityIsolatedHome(
        [
          "agy",
          "acp",
          "--gemini-dir",
          "/Users/example/.ai-accounts/antigravity/work/.gemini",
          "--app-data-dir",
          "custom-dir",
        ],
        { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" },
        fakeHome,
      ),
    ).toBeNull();

    // Dead GEMINI_HOME / ANTIGRAVITY_HOME env vars alone do NOT isolate native agy CLI.
    expect(
      extractAntigravityIsolatedHome(
        ["agy", "acp"],
        {
          GEMINI_HOME: "/Users/example/.ai-accounts/antigravity/work",
          ANTIGRAVITY_HOME: "/Users/example/.ai-accounts/antigravity/work",
        },
        fakeHome,
      ),
    ).toBeNull();
  });

  it("ignores settings.json & symlinks, recognizes real agy token files without claiming authenticated (H3/H5)", async () => {
    const fakeHome = await mkdtemp(join(tmpdir(), "sr-agy-home-"));
    try {
      const accountDir = join(fakeHome, ".ai-accounts", "antigravity", "work");
      expect(await inspectAntigravityIsolatedHome(accountDir, fakeHome)).toEqual({
        hasIsolatedCredentials: false,
        authStatus: "unauthenticated",
      });

      const appData = join(accountDir, ".gemini", "antigravity-cli");
      await mkdir(appData, { recursive: true, mode: 0o700 });
      await chmod(accountDir, 0o700);
      await chmod(appData, 0o700);
      await writeFile(join(appData, "settings.json"), '{"theme":"dark"}', "utf8");
      await writeFile(join(appData, "installation_id"), "abc", "utf8");
      expect(await inspectAntigravityIsolatedHome(accountDir, fakeHome)).toEqual({
        hasIsolatedCredentials: false,
        authStatus: "unauthenticated",
      });

      // Unified session token file (agy 1.5.31) triggers probe eligibility, keeping authStatus="unknown"
      // until a live probe confirms authentication (never auto-routed as authenticated on disk alone).
      await writeFile(join(appData, "antigravity-oauth-token-unified-session"), "token-bytes", "utf8");
      expect(await inspectAntigravityIsolatedHome(accountDir, fakeHome)).toEqual({
        hasIsolatedCredentials: true,
        authStatus: "unknown",
      });

      // Overly permissive directory mode (0755) must be rejected by unified private-dir check.
      await chmod(accountDir, 0o755);
      expect(await inspectAntigravityIsolatedHome(accountDir, fakeHome)).toEqual({
        hasIsolatedCredentials: false,
        authStatus: "unauthenticated",
        unsafePath: true,
      });
      await chmod(accountDir, 0o700);

      // Replaced symlink directory must be rejected (H3)
      const outside = await mkdtemp(join(tmpdir(), "sr-agy-outside-"));
      try {
        await writeFile(join(outside, "antigravity-oauth-token"), "stolen", "utf8");
        const symlinkedAccount = join(fakeHome, ".ai-accounts", "antigravity", "evil");
        await mkdir(join(symlinkedAccount, ".gemini"), { recursive: true });
        await symlink(outside, join(symlinkedAccount, ".gemini", "antigravity-cli"));
        expect(await inspectAntigravityIsolatedHome(symlinkedAccount, fakeHome)).toEqual({
          hasIsolatedCredentials: false,
          authStatus: "unauthenticated",
          unsafePath: true,
        });
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    } finally {
      await rm(fakeHome, { recursive: true, force: true });
    }
  });

  it("validates status/command/num_turns, ignores unknown periods, and never cross-borrows Gemini/3p pools (M3)", () => {
    // Error report ignored
    expect(
      parseAntigravityUsagePayload({
        status: "ERROR",
        num_turns: 0,
        command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9 }] }] } },
      }).windows,
    ).toEqual([]);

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
                {
                  id: "gemini-monthly",
                  window: "monthly",
                  remaining_fraction: 0.5,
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
                  disabled: true,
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
    ]);

    // When 3p buckets are disabled/absent, a Claude candidate MUST NOT borrow Gemini quota!
    const partnerWindows = selectPoolWindows(
      "better-paseo-antigravity",
      "claude-opus-5-5",
      parsed.windows,
      "better-paseo-antigravity",
    );
    expect(partnerWindows).toEqual({ weekly: null, session: null });
  });
});
