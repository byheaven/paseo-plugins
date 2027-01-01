import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { saveDesignAsset, validateImageUpload } from "../server/assets";
import { getCachedCover, getCachedCoverDataUrl } from "../server/cover-cache";
import { prepareHtmlForPngExport } from "../server/inline";
import { renderPage, resolveRenderer } from "../server/png-renderer";
import { renderArtboardToPng, resolveRenderBudget } from "../server/png-export";
import * as store from "../server/store";

/** Builds a minimal valid 1x1 PNG buffer with controllable IHDR width/height. */
function makePng(width = 16, height = 16): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dc-assets-png-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("local image upload validation & atomic patching (P1 + Red-Team #2 & #6)", () => {
  test("validates PNG/GIF raster images and rejects fake magic bytes, oversized dimensions, and SVG", () => {
    expect(validateImageUpload("image/png", makePng(640, 480))).toEqual({ ext: ".png" });
    expect(() => validateImageUpload("image/png", Buffer.from("not a png"))).toThrow(/Invalid or corrupted/);
    expect(() => validateImageUpload("image/png", makePng(9000, 100))).toThrow(/exceed 8192px/);
    expect(() => validateImageUpload("image/png", makePng(7000, 7000))).toThrow(/32MP/);
    expect(() => validateImageUpload("application/pdf", Buffer.from("%PDF"))).toThrow(/Unsupported image type/);
    expect(() => validateImageUpload("image/svg+xml", Buffer.from("<svg></svg>"))).toThrow(/Unsupported image type/);
  });

  test("refuses writing into a symlinked assets/ directory", async () => {
    const designDir = path.join(root, "demo");
    const outside = path.join(root, "outside");
    await mkdir(designDir, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(designDir, "assets"));

    await expect(saveDesignAsset(designDir, "photo.png", "image/png", makePng())).rejects.toThrow(/symlink/);
    expect(await readdir(outside)).toEqual([]);
  });

  test("uploads, inserts, undoes, replaces, and rejects stale source hash without leaving orphan asset files", async () => {
    const dir = path.join(root, "card");
    await mkdir(dir, { recursive: true });
    await writeFile(
      path.join(dir, "design.json"),
      JSON.stringify({
        version: 1,
        title: "Card",
        kind: "prototype",
        artboards: [{ id: "main", title: "Main", file: "main.html", width: 400 }],
      }),
    );
    await writeFile(
      path.join(dir, "main.html"),
      '<!doctype html><html><body><img data-dc-id="hero-img" src="old.png" alt="old"></body></html>',
    );

    const view0 = await store.viewDesign(root, "card");
    const initialSource = view0.artboards[0]!.source;

    // 1. Insert new image
    const inserted = await store.uploadAsset(root, "card", {
      fileName: "Banner Photo.png",
      mimeType: "image/png",
      data: makePng(320, 180),
      artboardId: "main",
      mode: "insert",
      position: { x: 24, y: 48 },
      expected: initialSource,
    });
    expect(inserted.assetPath).toMatch(/^assets\/banner-photo-[0-9a-f]{8}\.png$/);
    expect(inserted.dcId).toMatch(/^img-[0-9a-f]{8}$/);
    expect(await readFile(path.join(dir, "main.html"), "utf8")).toContain(inserted.assetPath);

    // 2. Stale expected hash triggers ConflictError AND cleans up the orphaned new asset file!
    const assetsBeforeConflict = await readdir(path.join(dir, "assets"));
    await expect(
      store.uploadAsset(root, "card", {
        fileName: "stale.png",
        mimeType: "image/png",
        data: makePng(100, 100),
        artboardId: "main",
        mode: "insert",
        expected: initialSource,
      }),
    ).rejects.toThrow(store.ConflictError);
    expect(await readdir(path.join(dir, "assets"))).toEqual(assetsBeforeConflict);

    // 2b. Missing expected hash fails BEFORE writing any asset file (zero orphan files)
    const assetsBeforeMissingExpected = await readdir(path.join(dir, "assets"));
    await expect(
      store.uploadAsset(root, "card", {
        fileName: "no-hash.png",
        mimeType: "image/png",
        data: makePng(100, 100),
        artboardId: "main",
        mode: "insert",
      }),
    ).rejects.toThrow(/Expected artboard source hash/);
    expect(await readdir(path.join(dir, "assets"))).toEqual(assetsBeforeMissingExpected);

    // 3. Undo inserted image via removeInsertedImage
    const undone = await store.removeInsertedImage(root, "card", "main", inserted.dcId!, inserted.source!);
    expect(await readFile(path.join(dir, "main.html"), "utf8")).not.toContain(inserted.dcId!);

    // 4. Replace existing <img data-dc-id="hero-img">
    const replaced = await store.uploadAsset(root, "card", {
      fileName: "avatar.png",
      mimeType: "image/png",
      data: makePng(128, 128),
      artboardId: "main",
      mode: "replace",
      targetDcId: "hero-img",
      expected: undone.source,
    });
    expect(replaced.dcId).toBe("hero-img");
    expect(await readFile(path.join(dir, "main.html"), "utf8")).toContain(`src="${replaced.assetPath}"`);
  });
});

describe("PNG export isolation & budget (P1 + Red-Team #6)", () => {
  test("strips scripts, iframes, meta refresh, and inline handlers, and adds offline script-free CSP", () => {
    const raw =
      '<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.test"></head><body onload="alert(1)"><h1 onclick="boom()">Hi</h1><script>document.body.innerHTML="PWNED"</script><iframe src="https://evil.test"></iframe></body></html>';
    const safe = prepareHtmlForPngExport(raw);
    expect(safe).not.toContain("<script");
    expect(safe).not.toContain("<iframe");
    expect(safe).not.toContain("refresh");
    expect(safe).not.toContain("evil.test");
    expect(safe).not.toContain("onload=");
    expect(safe).not.toContain("onclick=");
    expect(safe).toContain("script-src 'none'");
    expect(safe).toContain("connect-src 'none'");
  });

  test("Chrome exit diagnostics omit private stderr, arguments and executable", async () => {
    const executable = path.join(root, "private-browser");
    await writeFile(executable, "#!/bin/sh\necho private-stderr >&2\nexit 17\n", { mode: 0o700 });
    const error = await renderPage({ kind: "chrome", executable }, {
      html: "<p>test</p>", width: 400, height: 300, scale: 1, timeout: 3000, maxBytes: 1024,
    }).catch(error => error);
    expect(error.renderError).toEqual({ category: "process_exit", stage: "capture", exitCode: 17 });
    expect(JSON.stringify(error) + error.message).not.toContain("private-");
  });

  test("steps oversized 2x artboards down to 1x to stay within 64MP budget", () => {
    expect(resolveRenderBudget(1440, 900, 2)).toEqual({ width: 1440, height: 900, scale: 2, scaleClamped: false });
    expect(resolveRenderBudget(4096, 6000, 2)).toEqual({ width: 4096, height: 6000, scale: 1, scaleClamped: true });
  });

  test(
    "renders a valid PNG with HTTP CSP when a renderer is available on the host",
    async () => {
      if (!(await resolveRenderer())) return;
      const html =
        '<!doctype html><html><head><style>body{margin:0;background:#1e293b;color:#fff;font:24px sans-serif;padding:24px}</style></head><body><h1>PNG OK</h1><script>document.body.style.background="red";</script></body></html>';
      const rendered = await renderArtboardToPng({
        inlinedHtml: html,
        width: 390,
        height: 200,
        scale: 2,
      });
      // PNG magic header
      expect(rendered.png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
      expect(rendered.png.readUInt32BE(16)).toBe(780); // 390 * 2x
      expect(rendered.png.readUInt32BE(20)).toBe(400); // 200 * 2x
    },
    35_000,
  );
});

// Some host renderers accept one job at a time. Keep both real rendering tests in the same worker.
describe("cover-cache: symlink safety, true-viewport cover rendering, and disk caching", () => {
  test(
    "renders cover PNG, caches to disk, and reads cached covers without a native browser",
    async () => {
      const renderer = await resolveRenderer();
      if (!renderer) return;
      const fakeHome = path.join(root, "paseo-home");
      await mkdir(fakeHome, { recursive: true });

      const html =
        '<!doctype html><html><head><style>body{margin:0;background:#1e293b;color:#fff;font:32px sans-serif;padding:40px}</style></head><body><h1>Cover OK</h1></body></html>';
      const first = await getCachedCoverDataUrl({
        storageRoot: path.join(root, "storage"),
        slug: "demo",
        artboardId: "overview",
        version: "ver-1",
        inlinedHtml: html,
        width: 1440,
        height: 900,
        paseoHome: fakeHome,
      });
      expect(first).toMatch(/^data:image\/png;base64,/);

      const second = await getCachedCoverDataUrl({
        storageRoot: path.join(root, "storage"),
        slug: "demo",
        artboardId: "overview",
        version: "ver-1",
        inlinedHtml: html,
        width: 1440,
        height: 900,
        paseoHome: fakeHome,
        chromeBinary: null,
      });
      expect(second).toBe(first);

      const third = await getCachedCover({
        storageRoot: path.join(root, "storage"),
        slug: "demo",
        artboardId: "overview",
        version: "ver-2",
        inlinedHtml: html,
        width: 1440,
        height: 900,
        paseoHome: fakeHome,
        chromeBinary: null,
      });
      if (renderer.kind === "host") expect(third.dataUrl).toMatch(/^data:image\/png;base64,/);
      else expect(third).toMatchObject({ dataUrl: null, renderError: { category: "unavailable", stage: "resolve" } });
    },
    25_000,
  );
});
