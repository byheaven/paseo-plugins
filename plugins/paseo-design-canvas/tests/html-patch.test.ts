import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  findByDcId,
  insertImageElement,
  removeImageElementByDcId,
  replaceText,
  scanStartTags,
  setInlineStyle,
  setTagAttribute,
  splitDeclarations,
} from "../server/html-patch";
import * as store from "../server/store";

function move(html: string, dcId: string, properties: Record<string, string>): string {
  const [tag] = findByDcId(html, dcId);
  if (!tag) throw new Error(`no ${dcId}`);
  return setInlineStyle(html, tag, properties);
}

describe("scanning start tags", () => {
  test("ignores tags inside comments, scripts and styles, and handles > inside quoted values", () => {
    const html = `<!-- <div data-dc-id="a"> -->
<script>const s = '<div data-dc-id="a">';</script>
<style>.x > .y { content: "<p>"; }</style>
<div title="1 > 0" data-dc-id="a" class=card>hi</div>`;
    const tags = findByDcId(html, "a");
    expect(tags).toHaveLength(1);
    expect(html.slice(tags[0]!.start, tags[0]!.end)).toBe('<div title="1 > 0" data-dc-id="a" class=card>');
  });

  test("reads unquoted, single-quoted and boolean attributes", () => {
    const [tag] = scanStartTags("<input disabled value='a b' data-dc-id=x>");
    expect(tag?.attributes.map((attr) => [attr.name, attr.value, attr.quote])).toEqual([
      ["disabled", "", ""],
      ["value", "a b", "'"],
      ["data-dc-id", "x", ""],
    ]);
  });

  test("splits declarations but not inside url() or quotes", () => {
    expect(splitDeclarations(`color: red; background: url("a;b.png"); content: ';'`)).toEqual([
      "color: red",
      'background: url("a;b.png")',
      "content: ';'",
    ]);
  });
});

describe("rewriting style, attributes, text and images", () => {
  test("adds a style attribute and leaves the rest of the file untouched", () => {
    const html = '<main>\n  <button data-dc-id="cta" class="big">Buy</button>\n</main>\n';
    expect(move(html, "cta", { translate: "12px -8px" })).toBe(
      '<main>\n  <button data-dc-id="cta" class="big" style="translate: 12px -8px">Buy</button>\n</main>\n',
    );
  });

  test("replaces an existing property and keeps the others in place", () => {
    const html = `<div data-dc-id="card" style='color: red; translate: 1px 1px; padding: 4px'></div>`;
    expect(move(html, "card", { translate: "20px 0px" })).toBe(
      `<div data-dc-id="card" style='color: red; padding: 4px; translate: 20px 0px'></div>`,
    );
  });

  test("an empty value removes the property, and the attribute when nothing is left", () => {
    const html = '<div data-dc-id="card" style="translate: 3px 4px">x</div>';
    expect(move(html, "card", { translate: "" })).toBe('<div data-dc-id="card">x</div>');
  });

  test("setTagAttribute replaces src on an img tag cleanly", () => {
    const html = '<img data-dc-id="hero-img" src="old.png" alt="Hero">';
    const [tag] = findByDcId(html, "hero-img");
    expect(setTagAttribute(html, tag!, "src", "assets/new-1234.png")).toBe(
      '<img data-dc-id="hero-img" src="assets/new-1234.png" alt="Hero">',
    );
  });

  test("insertImageElement and removeImageElementByDcId round-trip cleanly before </body>", () => {
    const base = "<!doctype html><html><body><main>Hi</main></body></html>";
    const inserted = insertImageElement(base, {
      dcId: "img-a1b2",
      src: "assets/photo-a1b2.png",
      alt: "Photo",
      x: 42,
      y: 88,
    });
    expect(inserted).toContain('data-dc-id="img-a1b2"');
    expect(inserted).toContain('src="assets/photo-a1b2.png"');
    expect(inserted.indexOf("img-a1b2")).toBeLessThan(inserted.indexOf("</body>"));
    const removed = removeImageElementByDcId(inserted, "img-a1b2");
    expect(removed).toBe(base);
  });

  test("insertImageElement ignores </body> inside scripts or comments and setInlineStyle escapes conflicting quotes", () => {
    const base = '<!doctype html><html><body><!-- </body> --><script>const s = "</body>";</script><h1>Hi</h1></body></html>';
    const inserted = insertImageElement(base, {
      dcId: "img-1",
      src: "assets/pic.png",
      alt: "Pic",
    });
    expect(inserted).toContain('<script>const s = "</body>";</script>');
    expect(inserted.lastIndexOf("img-1")).toBeGreaterThan(inserted.indexOf("<h1>Hi</h1>"));
    expect(inserted.lastIndexOf("img-1")).toBeLessThan(inserted.lastIndexOf("</body>"));
    expect(removeImageElementByDcId(inserted, "img-1")).toBe(base);

    const unquoted = '<div data-dc-id="bg" style=background:url("a.png")>x</div>';
    const styled = move(unquoted, "bg", { translate: "10px 20px" });
    expect(styled).toBe('<div data-dc-id="bg" style="background:url(&quot;a.png&quot;); translate: 10px 20px">x</div>');
    const [reparsed] = findByDcId(styled, "bg");
    expect(reparsed?.attributes.find((a) => a.name === "style")?.value).toBe(
      "background:url(&quot;a.png&quot;); translate: 10px 20px",
    );

    const singleQuoted = `<div data-dc-id="sq" style='color: red'>x</div>`;
    expect(move(singleQuoted, "sq", { "font-family": "'Inter', sans-serif" })).toBe(
      `<div data-dc-id="sq" style='color: red; font-family: &#39;Inter&#39;, sans-serif'>x</div>`,
    );
  });

  test("replaceText updates only the edited substring and preserves surrounding entities", () => {
    const html = '<body><h1 data-dc-id="title">Price &amp; Plan</h1></body>';
    const next = replaceText(html, { dcId: "title", path: [], index: 0 }, "Price & Plan", "Price & Pro");
    expect(next).toBe('<body><h1 data-dc-id="title">Price &amp; Pro</h1></body>');
  });
});

describe("moving and text editing in a storage root", () => {
  let storageRoot: string;
  beforeEach(async () => {
    storageRoot = await mkdtemp(path.join(tmpdir(), "design-move-"));
    const dir = path.join(storageRoot, "pricing");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "P",
        kind: "prototype",
        artboards: [{ id: "desktop", title: "D", file: "desktop.html", width: 800 }],
      }),
    );
    await writeFile(path.join(dir, "desktop.html"), '<p data-dc-id="a">A</p><p data-dc-id="dup">1</p><p data-dc-id="dup">2</p>');
  });
  afterEach(async () => {
    await rm(storageRoot, { recursive: true, force: true });
  });

  const source = async () => (await store.viewDesign(storageRoot, "pricing")).artboards[0]!.source;

  test("writes the move and returns the new hash, then refuses a stale one", async () => {
    const before = await source();
    const result = await store.moveElement(storageRoot, "pricing", "desktop", "a", { translate: "5px 6px" }, before);
    expect(await readFile(path.join(storageRoot, "pricing", "desktop.html"), "utf8")).toContain('style="translate: 5px 6px"');
    expect(result.source).toBe(await source());
    await expect(
      store.moveElement(storageRoot, "pricing", "desktop", "a", { translate: "0px 0px" }, before),
    ).rejects.toThrow(store.ConflictError);
  });

  test("refuses ids that are missing or shared", async () => {
    const current = await source();
    await expect(store.moveElement(storageRoot, "pricing", "desktop", "nope", { translate: "1px 1px" }, current)).rejects.toThrow(/No element/);
    await expect(store.moveElement(storageRoot, "pricing", "desktop", "dup", { translate: "1px 1px" }, current)).rejects.toThrow(/2 elements share/);
  });

  test("pins an artboard and returns it to the automatic layout", async () => {
    await store.moveArtboard(storageRoot, "pricing", "desktop", { x: 120.4, y: -30 });
    expect((await store.readManifest(storageRoot, "pricing")).manifest?.artboards[0]).toMatchObject({ x: 120, y: -30 });
    await store.moveArtboard(storageRoot, "pricing", "desktop", null);
    expect((await store.readManifest(storageRoot, "pricing")).manifest?.artboards[0]).not.toHaveProperty("x");
  });
});
