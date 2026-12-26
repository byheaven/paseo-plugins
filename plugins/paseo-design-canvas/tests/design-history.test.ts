import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { keepFiles, keepSnapshot, listKeptVersions, MAX_KEPT_VERSIONS, readKeptVersion } from "../server/history";
import type { DesignLocation } from "../server/project-designs";
import * as store from "../server/store";
import {
  captureDesignSnapshot,
  installBundleAtomically,
  recoverInterruptedInstalls,
  SnapshotUnstableError,
} from "../server/sync-bundle";
import { listDesignVersions, restoreDesignVersion } from "../server/versions";
import type { Comment } from "../shared/design";

const DESIGN_ID = "d-atlas00001";
const slug = "atlas";
let storage: string;
let page: string;

beforeEach(async () => {
  storage = await mkdtemp(path.join(tmpdir(), "dc-history-"));
  await store.initCanvas(storage);
  page = path.join(storage, slug, "main.html");
  await mkdir(path.dirname(page));
  const artboards = [{ id: "main", title: "Main", file: "main.html", width: 800 }];
  const manifest = { version: 1, designId: DESIGN_ID, title: "Atlas", kind: "prototype", artboards };
  await writeFile(path.join(storage, slug, "design.json"), JSON.stringify(manifest));
  await write("one");
});

afterEach(() => rm(storage, { recursive: true, force: true }));

const html = (text: string) =>
  `<!doctype html><html><head><link rel="stylesheet" href="../systems/brand.css"></head><body>${text}</body></html>`;
const write = (text: string) => writeFile(page, html(text));
const live = () => readFile(page, "utf8");
const filesWith = async (text: string) =>
  new Map((await captureDesignSnapshot(storage, slug)).files).set("main.html", Buffer.from(html(text)));
const versionsOf = () => ({
  location: { storageRoot: storage } as DesignLocation,
  slug,
  otherFolders: [],
  mirror: null,
});
const keptPages = async () => {
  const kept = await listKeptVersions(storage, slug);
  return Promise.all(kept.map(async ({ id }) => (await readKeptVersion(storage, slug, id)).get("main.html")!.toString()));
};
const comment = (id: string, number: number): Comment => ({
  id,
  number,
  body: id,
  anchor: { artboardId: "main", path: "body", tag: "body", text: "", html: "", rect: { x: 0, y: 0, width: 1, height: 1 } },
  status: "pending",
  createdAt: 1,
});
const writeComments = (...ids: string[]) =>
  writeFile(
    path.join(storage, slug, "comments.json"),
    JSON.stringify({ version: 1, nextNumber: ids.length + 1, comments: ids.map((id, index) => comment(id, index + 1)) }),
  );

describe("nothing an agent or a person made is lost", () => {
  test("every replaced version stays, and going back to one brings its shared styles and comments along", async () => {
    await mkdir(path.join(storage, "systems"));
    const styles = path.join(storage, "systems", "brand.css");
    await writeFile(styles, "body { color: red; }");
    await writeComments("c-first");
    for (let index = 0; index < 14; index += 1) {
      const { contentDigest } = await captureDesignSnapshot(storage, slug);
      await installBundleAtomically(storage, slug, await filesWith(`version ${index}`), {
        mode: "replace-existing",
        expectedExistingDigest: contentDigest,
        keepReplaced: { editedAt: 1_000 + index },
        editedAt: 2_000 + index,
      });
    }
    expect(await listKeptVersions(storage, slug)).toHaveLength(14);

    await unlink(styles);
    await writeComments("c-last");
    const { versions } = await listDesignVersions(versionsOf());
    const first = versions.find(({ editedAt }) => editedAt === 1_000)!;
    await restoreDesignVersion(versionsOf(), first.id, 9_000);
    expect(await live()).toContain("one");
    expect(await readFile(styles, "utf8")).toContain("red");
    const { comments } = await store.readComments(storage, slug);
    expect(comments.map(({ id, number }) => [id, number])).toEqual([
      ["c-last", 1],
      ["c-first", 2],
    ]);
  });

  test("a version that failed to install keeps what an agent saved into it meanwhile", async () => {
    const files = await filesWith("from elsewhere");
    const install = installBundleAtomically(storage, slug, files, {
      mode: "replace-existing",
      afterSwap: async () => {
        await write("the agent's late save");
        throw new Error("no connection");
      },
    });
    await expect(install).rejects.toThrow("no connection");
    expect(await live()).toContain("one");
    expect(await keptPages()).toEqual([html("the agent's late save")]);
  });

  test("an install does not bring back a design that was deleted meanwhile", async () => {
    const files = await filesWith("newer");
    await store.trashDesign(storage, slug, Date.now());
    await expect(installBundleAtomically(storage, slug, files, { mode: "replace-existing" })).rejects.toThrow(SnapshotUnstableError);
    expect(await readdir(storage)).not.toContain(slug);
  });

  test("a design the plugin had moved aside when it stopped is put back, or kept when a newer one took its place", async () => {
    const aside = path.join(storage, `.sync-backup-${slug}-0123abcd`);
    await rename(path.join(storage, slug), aside);
    await recoverInterruptedInstalls(storage);
    expect(await live()).toContain("one");

    await rename(path.join(storage, slug), aside);
    await installBundleAtomically(storage, slug, await readAsFiles(aside, "two"), { mode: "create-new" });
    await recoverInterruptedInstalls(storage);
    expect(await live()).toContain("two");
    expect(await keptPages()).toEqual([html("one")]);
    expect((await readdir(storage)).filter((name) => name.startsWith(".sync-"))).toEqual([]);
  });

  test("a listed version that has changed since is refused instead of restoring something else", async () => {
    const other = await mkdtemp(path.join(tmpdir(), "dc-history-other-"));
    try {
      await store.initCanvas(other);
      await installBundleAtomically(other, slug, await filesWith("other task"), { mode: "create-new" });
      const input = { ...versionsOf(), otherFolders: [{ storageKey: "other-0123456789", storageRoot: other }] };
      const [listed] = (await listDesignVersions(input)).versions;
      await writeFile(path.join(other, slug, "main.html"), html("moved on"));
      await expect(restoreDesignVersion(input, listed!.id, Date.now())).rejects.toThrow("no longer available");
      expect(await live()).toContain("one");
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  test("the versions of a deleted design go to the trash with it, not to the next design of that name", async () => {
    await keepFiles(storage, slug, await filesWith("before"), { editedAt: 2_000, digest: "ab".repeat(32) });
    const { trashedTo } = await store.trashDesign(storage, slug, Date.now());
    expect(await readdir(path.join(storage, `${trashedTo}.history`))).toHaveLength(1);
    const artboards = [{ id: "main", title: "Main", file: "main.html", width: 800 }];
    const manifest = { version: 1 as const, designId: "d-another001", title: "Another", kind: "prototype" as const, artboards };
    await store.createDesign(storage, slug, manifest, new Map([["main.html", html("another")]]));
    expect((await listDesignVersions(versionsOf())).versions).toEqual([]);
  });

  test("only the latest versions stay, and one that was just replaced is among them even when it is old", async () => {
    const keepAt = async (editedAt: number) =>
      keepFiles(storage, slug, await filesWith(`${editedAt}`), { editedAt, digest: createHash("sha256").update(`${editedAt}`).digest("hex") });
    for (let editedAt = 100; editedAt < 100 + MAX_KEPT_VERSIONS + 3; editedAt += 1) await keepAt(editedAt);
    const times = async () => (await listKeptVersions(storage, slug)).map(({ editedAt }) => editedAt);
    expect(await times()).toEqual(Array.from({ length: MAX_KEPT_VERSIONS }, (_, index) => 102 + MAX_KEPT_VERSIONS - index));
    await keepAt(1);
    expect(await times()).toHaveLength(MAX_KEPT_VERSIONS);
    expect((await times()).at(-1)).toBe(1);
  });

  test("a version that looks like the current one is listed only when it has a comment that is gone", async () => {
    const keepNow = async () => keepSnapshot(storage, slug, await captureDesignSnapshot(storage, slug));
    await writeComments("c-first");
    await keepNow();
    await writeComments("c-first", "c-second");
    expect((await listDesignVersions(versionsOf())).versions).toEqual([]);
    await keepNow();
    await writeComments("c-first");
    expect((await listDesignVersions(versionsOf())).versions).toHaveLength(1);
  });

  test("the same content is kept once, under its latest edit", async () => {
    const files = await filesWith("same");
    for (const editedAt of [2_000, 5_000, 3_000]) await keepFiles(storage, slug, files, { editedAt, digest: "ab".repeat(32) });
    expect((await listKeptVersions(storage, slug)).map(({ editedAt }) => editedAt)).toEqual([5_000]);
  });
});

test("an imported copy of a design the project already has is a design of its own", async () => {
  const { zip } = await store.exportDesign(storage, slug);
  const { slug: imported } = await store.importDesign(storage, zip, undefined, new Set([DESIGN_ID]));
  const ids = await Promise.all([slug, imported].map(async (name) => (await captureDesignSnapshot(storage, name)).designId));
  expect(ids[0]).toBe(DESIGN_ID);
  expect(ids[1]).toMatch(/^d-/);
  expect(ids[1]).not.toBe(DESIGN_ID);
});

test("a hidden or half-written file does not make a design look newer", async () => {
  for (const file of ["main.html", "design.json"]) await utimes(path.join(storage, slug, file), 1, 1);
  const before = await store.designUpdatedAt(storage, slug);
  await writeFile(path.join(storage, slug, ".DS_Store"), "x");
  await writeFile(path.join(storage, slug, "main.html.tmp"), "x");
  expect(await store.designUpdatedAt(storage, slug)).toBe(before);
});

async function readAsFiles(folder: string, text: string): Promise<Map<string, Buffer>> {
  return new Map([
    ["design.json", await readFile(path.join(folder, "design.json"))],
    ["main.html", Buffer.from(html(text))],
  ]);
}
