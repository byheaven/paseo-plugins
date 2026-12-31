import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

let home: string;
let config: string;
let executable: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "canvas-renderer-")));
  config = path.join(home, ".paseo/plugin-settings/paseo-design-canvas/renderer.json");
  executable = path.join(home, "render page");
  await mkdir(path.dirname(config), { recursive: true });
  await writeFile(config, JSON.stringify({ executable }), { mode: 0o600 });
  await writeFile(path.join(home, "native"), '#!/bin/sh\ntouch "$HOME/started"\nexit 1\n', { mode: 0o700 });
});
afterEach(() => rm(home, { recursive: true, force: true }));

// A fresh process binds os.homedir() to a test account without changing the test runner's home.
function run(body: string) {
  return execFileSync(process.execPath, ["-e", `
    import { findChromeBinary, renderArtboardToPng, renderDesignPngZip } from "./server/png-export";
    import { getCachedCoverDataUrl } from "./server/cover-cache";
    import { readZip } from "./server/zip";
    import assert from "node:assert/strict";
    const native = process.env.PASEO_DESIGN_CANVAS_CHROME;
    const artboard = {
      inlinedHtml: "<html><body>fixture<script>undesired()</script></body></html>",
      id: "start", width: 160, height: 120, chromeBinary: native,
    };
    const cover = { ...artboard, storageRoot: process.env.HOME, slug: "demo",
      artboardId: "start", version: "a", width: 1280, height: 800 };
    ${body}
  `], {
    cwd: path.dirname(import.meta.dir),
    env: { ...process.env, HOME: home, PASEO_HOME: path.join(home, "other"),
      PASEO_DESIGN_CANVAS_CHROME: path.join(home, "native") },
    timeout: 10_000,
    encoding: "utf8",
  });
}

test("an approved renderer serves exports, ZIPs and fresh covers through the sanitized HTTP page", async () => {
  await writeFile(executable, String.raw`#!${Bun.which("node")}
const { crc32, deflateSync } = require("node:zlib");
const assert = require("node:assert/strict");
const [url, width, height, scale] = process.argv.slice(2);
assert.equal(process.argv.length, 6);
assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}$/);
fetch(url).then(async res => {
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(res.headers.get("content-security-policy"), /script-src 'none'/);
  assert.match(html, /fixture/);
  assert(!html.includes("undesired"));
  const w = Number(width) * Number(scale), h = Number(height) * Number(scale);
  assert.deepEqual([w,h], html.includes("data-dc-cover-scale") ? [896,560] : [320,240]);
  function chunk(name, data) {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length);
    b.write(name, 4);
    data.copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, -4)), b.length - 4);
    return b;
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  process.stdout.write(Buffer.concat([Buffer.from("89504e470d0a1a0a","hex"),
    chunk("IHDR",ihdr), chunk("IDAT",deflateSync(Buffer.alloc((w+1)*h))), chunk("IEND",Buffer.alloc(0))]));
});
`, { mode: 0o700 });
  run(`
    const result = await renderArtboardToPng(artboard);
    assert.equal(result.png.readUInt32BE(16), 320);
    const { zip } = await renderDesignPngZip({ slug: "demo", artboards: [artboard] });
    assert.deepEqual(readZip(zip)[0].data, result.png);
    const first = await getCachedCoverDataUrl(cover);
    assert.match(first, /^data:image\\/png;base64,/);
    assert.equal(await getCachedCoverDataUrl({ ...cover, chromeBinary: null, version: "b" }), first);
    assert.equal(await findChromeBinary(), null);
  `);
  expect(existsSync(path.join(home, "started"))).toBe(false);
}, 10_000);

const assertNoFallback = () => {
  run(`
    await assert.rejects(renderArtboardToPng(artboard), e =>
      e.message.includes("renderer") && !e.message.includes(process.env.HOME) && !e.message.includes("private detail"));
    assert.equal(await getCachedCoverDataUrl(cover), null);
  `);
  expect(existsSync(path.join(home, "started"))).toBe(false);
};

test("missing, failing and corrupt renderers never fall back or expose diagnostics", async () => {
  assertNoFallback();
  await writeFile(executable, "#!/bin/sh\necho 'private detail' >&2\nexit 1\n", { mode: 0o700 });
  assertNoFallback();
  await writeFile(executable, "#!/bin/sh\necho 'private detail'\n");
  assertNoFallback();
});

test("rejects unsafe configuration before launching any process", async () => {
  await writeFile(executable, '#!/bin/sh\ntouch "$HOME/started"\n', { mode: 0o700 });
  await chmod(config, 0o644);
  assertNoFallback();
  await chmod(config, 0o600);
  await link(config, config + ".link");
  assertNoFallback();
  await rm(config + ".link");
  await rename(config, config + ".target");
  await symlink(config + ".target", config);
  assertNoFallback();
  await rm(config);
  for (const value of ["{", '{"executable":"relative"}']) {
    await writeFile(config, value, { mode: 0o600 });
    assertNoFallback();
  }
});

test("a broken parent symlink does not opt a managed host into native capture", async () => {
  const dir = path.dirname(config);
  await rename(dir, dir + ".saved");
  await symlink(dir + ".missing", dir);
  assertNoFallback();
});

test("rejects a writable renderer or executable directory and indirect executable paths", async () => {
  const bin = path.join(home, "bin");
  const helper = path.join(bin, "helper");
  await mkdir(bin);
  await writeFile(helper, '#!/bin/sh\ntouch "$HOME/started"\n', { mode: 0o700 });
  await symlink(helper, executable);
  assertNoFallback();
  await writeFile(config, JSON.stringify({ executable: helper }));
  await chmod(helper, 0o777);
  assertNoFallback();
  await chmod(helper, 0o700);
  await chmod(bin, 0o777);
  assertNoFallback();
});

test("a workspace cannot opt the daemon in through PASEO_HOME", async () => {
  const other = path.join(home, "other/plugin-settings/paseo-design-canvas");
  await mkdir(other, { recursive: true });
  await rename(config, path.join(other, "renderer.json"));
  run(`
    assert.equal(await findChromeBinary(), native);
    assert.equal(await getCachedCoverDataUrl({ ...cover, chromeBinary: null }), null);
  `);
  expect(existsSync(path.join(home, "started"))).toBe(false);
});
