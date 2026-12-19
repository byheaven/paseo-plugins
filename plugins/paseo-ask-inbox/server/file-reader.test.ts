import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readLinkedFile } from "./file-reader";

test("readLinkedFile allows files inside dynamically registered Paseo projects and extraAllowedRoots while blocking outside, symlinked, and sensitive paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "ask-inbox-file-reader-"));
  const projectDir = join(root, "alpha-app");
  const extraDir = join(root, "extra-docs");
  const outsideDir = join(root, "outside");
  const fakeHome = join(root, "fake-home");
  const pluginDataDir = join(fakeHome, ".paseo", "plugin-data", "personal-assistants", "bots");
  const symlinkedPluginData = join(root, "linked-bots");

  try {
    await mkdir(projectDir, { recursive: true });
    await mkdir(extraDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await mkdir(pluginDataDir, { recursive: true });
    await mkdir(join(projectDir, ".kube"), { recursive: true });
    await mkdir(join(projectDir, ".docker"), { recursive: true });
    await mkdir(join(fakeHome, ".codex"), { recursive: true });
    await mkdir(join(fakeHome, ".claude"), { recursive: true });
    await mkdir(join(fakeHome, ".omp", "agent"), { recursive: true });
    await mkdir(join(fakeHome, ".pi", "agent"), { recursive: true });
    await symlink(pluginDataDir, symlinkedPluginData);

    const notePath = join(projectDir, "notes.md");
    const extraPath = join(extraDir, "guide.md");
    const outsidePath = join(outsideDir, "private.txt");
    const escapeLink = join(projectDir, "escape.txt");
    const botDataPath = join(pluginDataDir, "bot.json");
    const linkedBotDataPath = join(symlinkedPluginData, "bot.json");

    await writeFile(notePath, "# Alpha\nhello\n", "utf8");
    await writeFile(extraPath, "Extra guide\n", "utf8");
    await writeFile(outsidePath, "Outside secret\n", "utf8");
    await writeFile(botDataPath, '{"ok":true}\n', "utf8");
    await symlink(outsidePath, escapeLink);

    const sensitiveFixtures = [
      join(projectDir, ".env"),
      join(projectDir, ".envrc"),
      join(projectDir, "id_dsa"),
      join(projectDir, "id_ed25519_sk"),
      join(projectDir, "server.ppk"),
      join(projectDir, "AuthKey_ABCD1234.p8"),
      join(projectDir, "key.pem.bak"),
      join(projectDir, ".git-credentials"),
      join(projectDir, ".credentials.json"),
      join(projectDir, "credentials"),
      join(projectDir, "service-account.json"),
      join(projectDir, "worker-owner-endpoint.json"),
      join(projectDir, "hosts.json"),
      join(projectDir, "paseo.db"),
      join(projectDir, "paseo.db-wal"),
      join(projectDir, "paseo.db-shm"),
      join(fakeHome, ".paseo", "paseo.db"),
      join(fakeHome, ".paseo", "paseo.db-wal"),
      join(fakeHome, ".paseo", "paseo.db-shm"),
      join(projectDir, ".kube", "config"),
      join(projectDir, ".docker", "config.json"),
      join(fakeHome, ".codex", "auth.json"),
      join(fakeHome, ".claude", ".credentials.json"),
      join(fakeHome, ".omp", "agent", "agent.db"),
      join(fakeHome, ".pi", "agent", "auth.json"),
    ];
    for (const filePath of sensitiveFixtures) {
      await writeFile(filePath, "SECRET_VALUE\n", "utf8");
    }

    const paseo = {
      projects: {
        async list() {
          return {
            projects: [
              { projectRootPath: projectDir, projectDisplayName: "Alpha App" },
              { projectRootPath: fakeHome, projectDisplayName: "Home" },
              { projectRootPath: pluginDataDir, projectDisplayName: "Bot" },
              { projectRootPath: symlinkedPluginData, projectDisplayName: "LinkedBot" },
            ],
          };
        },
      },
    };

    const allowed = await readLinkedFile({ path: notePath }, { paseo });
    assert.equal(allowed.ok, true);
    assert.equal(allowed.relativePath, "Alpha App/notes.md");
    assert.equal(allowed.language, "markdown");
    assert.equal(allowed.content, "# Alpha\nhello\n");

    const fromExtra = await readLinkedFile(
      { path: extraPath },
      { paseo, extraAllowedRoots: [extraDir] },
    );
    assert.equal(fromExtra.ok, true);
    assert.equal(fromExtra.relativePath, "extra-docs/guide.md");

    for (const sensitivePath of sensitiveFixtures) {
      const blocked = await readLinkedFile({ path: sensitivePath }, { paseo });
      assert.equal(blocked.ok, false, `expected sensitive path to be blocked: ${sensitivePath}`);
    }

    const blockedOutside = await readLinkedFile({ path: outsidePath }, { paseo });
    assert.equal(blockedOutside.ok, false);

    const blockedSymlinkEscape = await readLinkedFile({ path: escapeLink }, { paseo });
    assert.equal(blockedSymlinkEscape.ok, false);

    const blockedPluginData = await readLinkedFile(
      { path: botDataPath },
      { paseo, extraAllowedRoots: [pluginDataDir] },
    );
    assert.equal(blockedPluginData.ok, false);

    const blockedLinkedPluginData = await readLinkedFile(
      { path: linkedBotDataPath },
      { paseo, extraAllowedRoots: [symlinkedPluginData] },
    );
    assert.equal(blockedLinkedPluginData.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
