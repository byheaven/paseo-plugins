import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as store from "../server/store";
import { readZip, writeZip } from "../server/zip";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "design-zip-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("zip", () => {
  test("reads back what it writes, compressed or stored, with UTF-8 names", () => {
    const entries = [
      { name: "a/page.html", data: Buffer.from("<p>hi</p>".repeat(200)), mtime: Date.now() },
      { name: "a/图.png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), mtime: Date.now() },
      { name: "a/empty.txt", data: Buffer.alloc(0), mtime: Date.now() },
    ];
    const zip = writeZip(entries);
    expect(zip.length).toBeLessThan(entries[0]!.data.length);
    expect(readZip(zip).map((entry) => [entry.name, entry.data.toString("hex")])).toEqual(
      entries.map((entry) => [entry.name, entry.data.toString("hex")]),
    );
  });

  test("exports a design with the shared files its pages use (even on macOS symlinked tmpdir)", async () => {
    const dir = path.join(root, "pricing");
    await mkdir(path.join(dir, "img"), { recursive: true });
    await mkdir(path.join(root, "systems"), { recursive: true });
    await mkdir(path.join(root, "other"), { recursive: true });
    await writeFile(
      path.join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Pricing",
        kind: "prototype",
        artboards: [{ id: "desktop", title: "Desktop", file: "desktop.html", width: 1440 }],
      }),
    );
    await writeFile(path.join(dir, "desktop.html"), '<link rel="stylesheet" href="../systems/brand.css"><img src="img/logo.png">');
    await writeFile(path.join(dir, "img", "logo.png"), "png");
    await writeFile(path.join(dir, "comments.json"), JSON.stringify({ version: 1, nextNumber: 1, comments: [] }));
    await writeFile(path.join(root, "systems", "brand.css"), "body{}");
    await writeFile(path.join(root, "other", "x.html"), "not used");
    const { fileName, zip } = await store.exportDesign(root, "pricing");
    expect(fileName).toBe("pricing.zip");
    const names = readZip(zip).map((entry) => entry.name);
    expect(names[0]).toBe("pricing/design.json");
    expect([...names].sort()).toEqual([
      "pricing/comments.json",
      "pricing/design.json",
      "pricing/desktop.html",
      "pricing/img/logo.png",
      "systems/brand.css",
    ]);
  });

  async function sourceDesign(base: string, slug = "pricing") {
    const dir = path.join(base, slug);
    await mkdir(dir, { recursive: true });
    await mkdir(path.join(base, "systems"), { recursive: true });
    await writeFile(
      path.join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Pricing",
        kind: "prototype",
        artboards: [{ id: "desktop", title: "Desktop", file: "desktop.html", width: 1440 }],
      }),
    );
    await writeFile(path.join(dir, "desktop.html"), '<link rel="stylesheet" href="../systems/brand.css"><p>Hi</p>');
    await writeFile(path.join(base, "systems", "brand.css"), "body{color:red}");
    return (await store.exportDesign(base, slug)).zip;
  }

  test("imports an export under a free name, adds missing shared files and keeps differing ones", async () => {
    const zip = await sourceDesign(path.join(root, "a"));
    const target = path.join(root, "b");
    await mkdir(target, { recursive: true });
    const first = await store.importDesign(target, zip);
    expect(first).toEqual({ slug: "pricing", title: "Pricing", kept: [] });
    expect(await store.isInitialized(target)).toBe(true);
    expect(await store.listSlugs(target)).toEqual(["pricing"]);
    expect(await readFile(path.join(target, "systems", "brand.css"), "utf8")).toBe("body{color:red}");

    await writeFile(path.join(target, "systems", "brand.css"), "body{color:blue}");
    const second = await store.importDesign(target, zip);
    expect(second).toEqual({ slug: "pricing-2", title: "Pricing", kept: ["systems/brand.css"] });
    expect(await readFile(path.join(target, "systems", "brand.css"), "utf8")).toBe("body{color:blue}");
    expect((await store.viewDesign(target, "pricing-2")).artboards[0]?.html).toContain("<p>Hi</p>");
  });

  test("accepts a design folder zipped inside a wrapper folder", async () => {
    const manifest = JSON.stringify({
      version: 1,
      title: "Hello World",
      kind: "other",
      artboards: [{ id: "a", title: "A", file: "a.html", width: 400 }],
    });
    const zip = writeZip([
      { name: "design/Hello World!/design.json", data: Buffer.from(manifest), mtime: 0 },
      { name: "design/Hello World!/a.html", data: Buffer.from("<p>a</p>"), mtime: 0 },
      { name: "__MACOSX/design/._a.html", data: Buffer.from("x"), mtime: 0 },
    ]);
    expect((await store.importDesign(root, zip)).slug).toBe("hello-world");
  });

  test("refuses zips that escape their folder, hold no design, or several", async () => {
    const manifest = Buffer.from(
      JSON.stringify({ version: 1, title: "X", kind: "other", artboards: [{ id: "a", title: "A", file: "a.html", width: 400 }] }),
    );
    await expect(
      store.importDesign(
        root,
        writeZip([
          { name: "x/design.json", data: manifest, mtime: 0 },
          { name: "x/../../evil.txt", data: Buffer.from("!"), mtime: 0 },
        ]),
      ),
    ).rejects.toThrow(/outside/);
    await expect(store.importDesign(root, writeZip([{ name: "x/a.html", data: Buffer.from("a"), mtime: 0 }]))).rejects.toThrow(/no design/);
    await expect(
      store.importDesign(
        root,
        writeZip([
          { name: "x/design.json", data: manifest, mtime: 0 },
          { name: "y/design.json", data: manifest, mtime: 0 },
        ]),
      ),
    ).rejects.toThrow(/more than one/);
    await expect(store.importDesign(root, writeZip([{ name: "x/design.json", data: Buffer.from("{}"), mtime: 0 }]))).rejects.toThrow(
      /design.json/,
    );
  });

  test("does not write a shared file through a symlink directory", async () => {
    const zip = await sourceDesign(path.join(root, "a"));
    const target = path.join(root, "b");
    const outside = path.join(root, "outside");
    await mkdir(target, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(target, "systems"));
    await expect(store.importDesign(target, zip)).rejects.toThrow(/symlink/);
    await expect(readFile(path.join(outside, "brand.css"))).rejects.toThrow();
    expect(await store.listSlugs(target)).toEqual([]);
  });

  test("refuses sibling design injection, disallowed shared control files, nested design.json, and symlinked shared reads", async () => {
    const target = path.join(root, "target");
    await mkdir(path.join(target, "victim"), { recursive: true });
    const manifest = JSON.stringify({
      version: 1,
      title: "Harmless",
      kind: "prototype",
      artboards: [{ id: "a", title: "A", file: "page.html", width: 800 }],
    });
    await writeFile(path.join(target, "victim", "design.json"), manifest);
    await writeFile(path.join(target, "victim", "page.html"), "<p>victim</p>");

    const injectionZip = writeZip([
      { name: "harmless/design.json", data: Buffer.from(manifest), mtime: 0 },
      { name: "harmless/page.html", data: Buffer.from("<p>ok</p>"), mtime: 0 },
      { name: "victim/comments.json", data: Buffer.from("{corrupt"), mtime: 0 },
      { name: "victim/tweaks.css", data: Buffer.from("body{display:none}"), mtime: 0 },
      { name: "other/sub/design.json", data: Buffer.from(manifest), mtime: 0 },
    ]);
    await expect(store.importDesign(target, injectionZip)).rejects.toThrow();
    await expect(readFile(path.join(target, "victim", "comments.json"))).rejects.toThrow();
    await expect(readFile(path.join(target, "victim", "tweaks.css"))).rejects.toThrow();
    await expect(readFile(path.join(target, "other", "sub", "design.json"))).rejects.toThrow();

    // Even inside an allowed shared dir, control filenames like design.json or comments.json are refused.
    const controlInSharedZip = writeZip([
      { name: "harmless/design.json", data: Buffer.from(manifest), mtime: 0 },
      { name: "harmless/page.html", data: Buffer.from("<p>ok</p>"), mtime: 0 },
      { name: "systems/comments.json", data: Buffer.from("{}"), mtime: 0 },
    ]);
    await expect(store.importDesign(target, controlInSharedZip)).rejects.toThrow(/disallowed|shared/i);

    // Existing file behind a symlinked allowed shared dir is also refused (never read/compared across boundary).
    const outside = path.join(root, "outside-existing");
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, "tokens.css"), "SECRET_OUTSIDE");
    await symlink(outside, path.join(target, "systems"));
    const symlinkReadZip = writeZip([
      { name: "harmless/design.json", data: Buffer.from(manifest), mtime: 0 },
      { name: "harmless/page.html", data: Buffer.from("<p>ok</p>"), mtime: 0 },
      { name: "systems/tokens.css", data: Buffer.from("SECRET_OUTSIDE"), mtime: 0 },
    ]);
    await expect(store.importDesign(target, symlinkReadZip)).rejects.toThrow(/symlink/i);

    // Own-subfolder design.json still round-trips cleanly, while exportDesign refuses non-portable shared paths.
    const ownNestedZip = writeZip([
      { name: "nested-ok/design.json", data: Buffer.from(manifest), mtime: 0 },
      { name: "nested-ok/page.html", data: Buffer.from("<p>ok</p>"), mtime: 0 },
      { name: "nested-ok/fixtures/design.json", data: Buffer.from("{}"), mtime: 0 },
    ]);
    const importedNested = await store.importDesign(target, ownNestedZip);
    expect(importedNested.slug).toBe("nested-ok");

    const expRoot = path.join(root, "export-guard");
    await mkdir(path.join(expRoot, "demo"), { recursive: true });
    await mkdir(path.join(expRoot, "brand"), { recursive: true });
    await writeFile(path.join(expRoot, "demo", "design.json"), manifest);
    await writeFile(path.join(expRoot, "demo", "page.html"), '<link rel="stylesheet" href="../brand/t.css">');
    await writeFile(path.join(expRoot, "brand", "t.css"), "body{}");
    await expect(store.exportDesign(expRoot, "demo")).rejects.toThrow(/portable shared directories/i);
  });

  test("readZip verifies CRC32, local header signature, and out-of-bounds offsets without RangeError", () => {
    const valid = writeZip([{ name: "a/file.txt", data: Buffer.from("hello"), mtime: 0 }]);

    // Tamper stored payload without updating CRC32 -> must reject.
    const tampered = Buffer.from(valid);
    const payloadPos = tampered.indexOf(Buffer.from("hello"));
    expect(payloadPos).toBeGreaterThan(0);
    tampered[payloadPos] = "j".charCodeAt(0);
    expect(() => readZip(tampered)).toThrow(/damaged|crc/i);

    // Corrupt local header offset to 0xffffffff -> must throw structured Error, never RangeError.
    const oob = Buffer.from(valid);
    const cdPos = oob.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cdPos).toBeGreaterThan(0);
    oob.writeUInt32LE(0xffffffff, cdPos + 42);
    let caught: unknown;
    try {
      readZip(oob);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(RangeError);
    expect((caught as Error).message).toMatch(/broken|damaged|invalid|zip/i);

    // Corrupt local header signature -> must reject.
    const badSig = Buffer.from(valid);
    badSig.writeUInt32LE(0xdeadbeef, 0);
    expect(() => readZip(badSig)).toThrow(/broken|damaged|invalid|zip/i);
  });
});
