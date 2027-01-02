import { homedir, tmpdir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

const { PASEO_TEST_ISOLATED, PASEO_TEST_SANDBOX: sandbox } = process.env;
function insideSandbox(path: string | undefined): boolean {
  if (!sandbox || !isAbsolute(sandbox) || !path || !isAbsolute(path)) return false;
  const rel = relative(sandbox, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

if (
  PASEO_TEST_ISOLATED !== "1" ||
  homedir() !== process.env.HOME ||
  tmpdir() !== process.env.TMPDIR ||
  ![
    "HOME", "USERPROFILE", "PASEO_HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
    "XDG_DATA_HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS", "TMPDIR", "TMP", "TEMP",
  ].every(key => insideSandbox(process.env[key]))
) {
  throw new Error(
    "[test-isolation] Refusing un-isolated bun test. Use npm run test:common at the repository root, " +
      "npm test in a plugin, or node scripts/run-isolated-bun-test.mjs -- <args> from the root.",
  );
}
