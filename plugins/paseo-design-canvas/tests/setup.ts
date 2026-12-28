import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "bun:test";

// Tests that forget their own home would otherwise write to the designs of whoever runs them.
const home = mkdtempSync(path.join(os.tmpdir(), "dc-test-home-"));
process.env.PASEO_HOME = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));
