import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as fc from "fast-check";
import * as store from "../server/store";
import { CANVAS_FILE, MANIFEST_FILE, TRASH_DIR } from "../shared/design";

const slug = "landing";
const at = 1_700_000_000_000;
type Design = { designId: string; title: string };
type Model = { live?: Design; trash: Map<string, Design> };
type System = { root: string; scheduler: fc.Scheduler; orders: Set<string> };
type Command = fc.AsyncCommand<Model, System>;

async function checkDesign(directory: string, expected: Design) {
  const manifest = JSON.parse(await readFile(join(directory, MANIFEST_FILE), "utf8"));
  assert.deepEqual({ designId: manifest.designId, title: manifest.title }, expected);
  assert.equal(await readFile(join(directory, "page.html"), "utf8"), expected.designId);
}

async function checkState(model: Model, root: string) {
  const canvas = JSON.parse(await readFile(join(root, CANVAS_FILE), "utf8"));
  if (model.live) {
    await checkDesign(join(root, slug), model.live);
    assert.equal(canvas.removed?.[slug], undefined);
    assert.equal(canvas.agents[slug].agentId, model.live.designId);
  } else {
    assert.equal((await readdir(root)).includes(slug), false);
    const last = [...model.trash.values()].at(-1)!;
    assert.deepEqual(canvas.removed[slug], { designId: last.designId, at });
    assert.equal(canvas.agents?.[slug], undefined);
  }
}

const create: Command = {
  toString: () => "create",
  check: (model) => !model.live,
  async run(model, { root }) {
    const designId = `d-landing${model.trash.size}`;
    const title = `Version ${model.trash.size}`;
    await store.createDesign(root, slug, {
      version: 1, designId, title, kind: "prototype",
      artboards: [{ id: "page", file: "page.html", title: "Page", width: 800 }],
    }, new Map([["page.html", designId]]));
    const created = await store.readCanvasFileStrict(root);
    assert.equal(created?.removed?.[slug], undefined);
    assert.equal(created?.agents?.[slug], undefined);
    await store.rememberDesignAgent(root, slug, designId);
    model.live = { designId, title };
    await checkState(model, root);
  },
};

function rename(title: string): Command {
  return {
    toString: () => `rename(${title})`,
    check: (model) => !!model.live,
    async run(model, { root }) {
      await store.renameDesign(root, slug, title);
      model.live!.title = title;
      await checkState(model, root);
    },
  };
}

function race(other: "rename" | "trash"): Command {
  return {
    toString: () => `trash vs ${other}`,
    check: (model) => !!model.live,
    async run(model, { root, scheduler, orders }) {
      // Gate invocation, not completion. Both writers queue behind an independent holder.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const held = store.withDesignLock(root, slug, () => gate);
      const started: string[] = [];
      const writes = (["trash", other] as const).map((op) =>
        scheduler.schedule(Promise.resolve(), op).then(async () => {
          started.push(op);
          return op === "trash" ? store.trashDesign(root, slug, at) : store.renameDesign(root, slug, "Edited");
        }),
      );
      const finished = Promise.allSettled(writes);
      try {
        await scheduler.waitNext(2);
        assert.equal(started.length, 2);
      } finally {
        release();
        await held;
      }
      const results = await finished;
      orders.add(started.join(","));
      const saved = results.filter((r) => r.status === "fulfilled" && "trashedTo" in r.value);
      assert.equal(saved.length, 1);
      const removed = saved[0]!;
      assert.ok(removed.status === "fulfilled" && "trashedTo" in removed.value);
      const path = removed.value.trashedTo;
      assert.equal(model.trash.has(path), false);
      if (started[0] === "rename") {
        assert.deepEqual(await writes[1], { title: "Edited" });
        model.live!.title = "Edited";
      } else {
        const rejected = results.filter((r) => r.status === "rejected");
        assert.equal(rejected.length, 1);
        assert.match(String(rejected[0]!.reason), other === "rename" ? /is missing/ : /No design/);
      }
      model.trash.set(path, model.live!);
      delete model.live;
      await store.rememberDesignAgent(root, slug, "late");
      await checkState(model, root);
    },
  };
}

test("concurrent trash, rename and same-second recreation keep each design and its chat separate", async () => {
  const orders = new Set<string>();
  const commands = fc.commands([
    fc.constant(create), fc.constant(race("trash")), fc.constant(race("rename")),
    fc.nat(100).map((id) => rename(`Page ${id}`)),
  ], { maxCommands: 12 });
  await fc.assert(fc.asyncProperty(fc.scheduler(), commands, async (scheduler, steps) => {
    const root = await mkdtemp(join(tmpdir(), "design-lifecycle-"));
    try {
      const model: Model = { trash: new Map() };
      await fc.asyncModelRun(() => ({ model, real: { root, scheduler, orders } }),
        [create, race("rename"), create, ...steps, race("trash")]);
      assert.equal((await readdir(join(root, TRASH_DIR))).length, model.trash.size);
      for (const [path, original] of model.trash) await checkDesign(join(root, path), original);
      assert.equal(scheduler.count(), 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }), { seed: 17491, numRuns: 32 });
  assert.deepEqual(orders, new Set(["rename,trash", "trash,rename", "trash,trash"]));
});
