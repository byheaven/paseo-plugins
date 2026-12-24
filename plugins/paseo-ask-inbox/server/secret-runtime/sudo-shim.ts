import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const BIN_DIRNAME = "secret-bin";
const SUDO_SHIM_NAME = "sudo";
const ASKPASS_WRAPPER_NAME = "paseo-askpass";
const ASKPASS_HELPER_NAME = "paseo-askpass-helper.cjs";

export interface MaterializedSudoShim {
  readonly binDir: string;
  readonly sudoPath: string;
  readonly askpassPath: string;
  readonly askpassHelperPath: string;
}

function buildSudoShimScript(binDir: string): string {
  // Pure POSIX sh wrapper injected strictly via agent.open.before PATH for interactive Paseo sessions.
  // Never calls itself recursively; passes non-interactive/info flags straight to the real system sudo.
  return `#!/bin/sh
# Managed by paseo-ask-inbox secret runtime (zero user data).
SHIM_DIR=${JSON.stringify(binDir)}

find_real_sudo() {
  old_ifs="$IFS"
  IFS=:
  for dir in $PATH; do
    if [ -n "$dir" ] && [ "$dir" != "$SHIM_DIR" ] && [ -x "$dir/sudo" ]; then
      IFS="$old_ifs"
      printf '%s\\n' "$dir/sudo"
      return 0
    fi
  done
  IFS="$old_ifs"
  if [ -x "/usr/bin/sudo" ]; then
    printf '%s\\n' "/usr/bin/sudo"
    return 0
  fi
  return 1
}

REAL_SUDO="$(find_real_sudo)" || {
  echo "sudo: real sudo executable not found" >&2
  exit 127
}

if [ -z "\${PASEO_SECRET_BROKER_SOCK:-}" ] || [ -z "\${PASEO_SECRET_SESSION_TOKEN:-}" ] || [ -z "\${SUDO_ASKPASS:-}" ]; then
  exec "$REAL_SUDO" "$@"
fi

# Inspect flags before the command to decide pass-through vs -k -A injection.
passthrough=0
has_askpass=0
has_reset_ts=0
has_cmd=0
expect_optarg=0
end_opts=0
for arg in "$@"; do
  if [ "$end_opts" -eq 1 ]; then
    has_cmd=1
    break
  fi
  if [ "$expect_optarg" -eq 1 ]; then
    expect_optarg=0
    continue
  fi
  case "$arg" in
    --)
      end_opts=1
      ;;
    -h|--help|-V|--version|-n|--non-interactive|-S|--stdin|-K|--remove-timestamp)
      passthrough=1
      ;;
    -A|--askpass)
      has_askpass=1
      ;;
    -k|--reset-timestamp)
      has_reset_ts=1
      ;;
    -u|-g|-C|-D|-p|-r|-t|-T|-U|-R|--user|--group|--close-from|--chdir|--host|--prompt|--role|--type|--command-timeout|--other-user|--chroot)
      expect_optarg=1
      ;;
    --*)
      # Long option without required pass-through (e.g. --preserve-env=FOO, --login).
      ;;
    -*)
      rest="\${arg#-}"
      while [ -n "$rest" ]; do
        ch="\${rest%"\${rest#?}"}"
        rest="\${rest#?}"
        case "$ch" in
          n|S|h|V|K)
            passthrough=1
            ;;
          A)
            has_askpass=1
            ;;
          k)
            has_reset_ts=1
            ;;
          u|g|C|D|p|r|t|T|U|R)
            # Option takes an argument; remaining chars in this cluster are its attached value.
            if [ -z "$rest" ]; then
              expect_optarg=1
            fi
            break
            ;;
        esac
      done
      ;;
    *)
      has_cmd=1
      break
      ;;
  esac
done

# Bare \`sudo -k\` (no command) invalidates timestamps directly without prompting.
if [ "$passthrough" -eq 1 ] || { [ "$#" -eq 1 ] && [ "$has_reset_ts" -eq 1 ]; }; then
  exec "$REAL_SUDO" "$@"
fi

NONCE="$(head -c 16 /dev/urandom 2>/dev/null | od -An -tx1 | tr -d ' \\n')"
if [ -z "$NONCE" ]; then
  NONCE="$$\$(date +%s)"
fi

export PASEO_SUDO_REQ_NONCE="$NONCE"
export PASEO_SUDO_ARG_COUNT="$#"
# Join raw argv with a literal ASCII RS (0x1e) byte so backslashes in arguments stay verbatim.
RS="$(printf '\\036')"
JOINED_ARGS=""
first_arg=1
for arg in "$@"; do
  if [ "$first_arg" -eq 1 ]; then
    JOINED_ARGS="$arg"
    first_arg=0
  else
    JOINED_ARGS="\${JOINED_ARGS}\${RS}\${arg}"
  fi
done
export PASEO_SUDO_ARGV_JOINED="$JOINED_ARGS"

# Always exec with -k -A so sudo ignores/skips OS credential timestamps (deferring deterministically
# to the plugin's verified turn-scoped lease & revocation) and receives SIGTERM/SIGINT directly.
if [ "$has_askpass" -eq 1 ] && [ "$has_reset_ts" -eq 1 ]; then
  exec "$REAL_SUDO" "$@"
elif [ "$has_askpass" -eq 1 ]; then
  exec "$REAL_SUDO" -k "$@"
elif [ "$has_reset_ts" -eq 1 ]; then
  exec "$REAL_SUDO" -A "$@"
else
  exec "$REAL_SUDO" -k -A "$@"
fi
`;
}

function buildAskpassWrapperScript(nodeExecPath: string, askpassHelperPath: string): string {
  // POSIX sh launcher quotes nodeExecPath cleanly so packaged macOS Electron paths with spaces
  // (e.g. `Paseo Helper (Plugin)`) execute reliably in Node mode instead of failing kernel shebang parsing.
  return `#!/bin/sh
# Managed by paseo-ask-inbox secret runtime (zero user data).
NODE_BIN=${JSON.stringify(nodeExecPath)}
HELPER_JS=${JSON.stringify(askpassHelperPath)}
exec env ELECTRON_RUN_AS_NODE=1 "$NODE_BIN" "$HELPER_JS" "$@"
`;
}

function buildAskpassHelperScript(): string {
  return `// Managed by paseo-ask-inbox secret runtime. Reads sudo password strictly via local 0600 broker socket.
const { execFileSync } = require("node:child_process");
const net = require("node:net");

const sockPath = process.env.PASEO_SECRET_BROKER_SOCK || "";
const sessionToken = process.env.PASEO_SECRET_SESSION_TOKEN || "";
const nonce = process.env.PASEO_SUDO_REQ_NONCE || "";
const prompt = process.argv[2] || "Password:";

if (!sockPath || !sessionToken || !nonce) {
  process.exit(1);
}

const rawJoined = process.env.PASEO_SUDO_ARGV_JOINED || "";
const commandArgs = rawJoined ? rawJoined.split("\\x1e").filter((s) => s.length > 0) : [];

let parentArgs = "";
try {
  if (process.ppid > 1) {
    parentArgs = execFileSync("/bin/ps", ["-o", "args=", "-p", String(process.ppid)], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  }
} catch {
  // Best-effort kernel parent cross-check; commandArgs still carries exact shim args.
}

const payload = JSON.stringify({
  op: "askpass",
  sessionToken,
  nonce,
  prompt,
  commandArgs,
  parentArgs,
  cwd: process.cwd(),
  pid: process.pid,
  ppid: process.ppid,
});

const conn = net.createConnection({ path: sockPath });
let buf = "";
let done = false;

const finish = (code) => {
  if (done) return;
  done = true;
  try { conn.destroy(); } catch {}
  process.exit(code);
};

conn.setEncoding("utf8");
conn.on("connect", () => {
  conn.write(payload + "\\n");
});
conn.on("data", (chunk) => {
  buf += chunk;
  const idx = buf.indexOf("\\n");
  if (idx === -1) return;
  const line = buf.slice(0, idx).trim();
  buf = "";
  try {
    const res = JSON.parse(line);
    if (res && res.ok === true && typeof res.passwordB64 === "string" && res.passwordB64.length > 0) {
      const pwBuf = Buffer.from(res.passwordB64, "base64");
      try {
        process.stdout.write(pwBuf);
        process.stdout.write("\\n");
      } finally {
        pwBuf.fill(0);
      }
      finish(0);
      return;
    }
  } catch {}
  finish(1);
});
conn.on("error", () => finish(1));
conn.on("close", () => finish(1));
`;
}

async function writeExecutableAtomically(targetPath: string, content: string): Promise<void> {
  try {
    const existingStat = await lstat(targetPath);
    if (!existingStat.isSymbolicLink() && existingStat.isFile()) {
      const current = await readFile(targetPath, "utf8").catch(() => null);
      if (current === content && (existingStat.mode & 0o777) === 0o700) {
        return;
      }
    }
  } catch {
    // File does not exist yet.
  }
  const tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o700, flag: "wx" });
    await chmod(tmpPath, 0o700);
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export async function ensureSudoShimFiles(
  paseoHome: string,
  nodeExecPath = process.execPath,
): Promise<MaterializedSudoShim> {
  const binDir = join(paseoHome, "plugin-data", "paseo-ask-inbox", BIN_DIRNAME);
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  const dirStat = await lstat(binDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlink secret-bin path: ${binDir}`);
  }
  if ((dirStat.mode & 0o777) !== 0o700) {
    await chmod(binDir, 0o700);
  }
  const sudoPath = join(binDir, SUDO_SHIM_NAME);
  const askpassPath = join(binDir, ASKPASS_WRAPPER_NAME);
  const askpassHelperPath = join(binDir, ASKPASS_HELPER_NAME);
  await Promise.all([
    writeExecutableAtomically(sudoPath, buildSudoShimScript(binDir)),
    writeExecutableAtomically(askpassPath, buildAskpassWrapperScript(nodeExecPath, askpassHelperPath)),
    writeExecutableAtomically(askpassHelperPath, buildAskpassHelperScript()),
  ]);
  return { binDir, sudoPath, askpassPath, askpassHelperPath };
}

export function formatSudoCommandDisplay(
  commandArgs: readonly string[],
  parentArgs?: string,
): string {
  const cleanArgs = commandArgs
    .map((arg) => arg.replace(/[\r\n\t]+/g, " ").trim())
    .filter(Boolean);
  if (cleanArgs.length > 0) {
    const joined = cleanArgs.join(" ");
    return joined.length > 600 ? `${joined.slice(0, 597)}...` : joined;
  }
  if (parentArgs) {
    const stripped = parentArgs
      .replace(/^\/?(?:[\w.-]+\/)*sudo\b/i, "")
      .replace(/(?:^|\s)-A(?=\s|$)/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (stripped) {
      return stripped.length > 600 ? `${stripped.slice(0, 597)}...` : stripped;
    }
  }
  return "(privileged command)";
}

export function prependPathEntry(existingPath: string | undefined, binDir: string): string {
  const fallback = process.env.PATH || "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
  const base = existingPath && existingPath.trim().length > 0 ? existingPath : fallback;
  const parts = base.split(":").filter((segment) => segment.length > 0 && segment !== binDir);
  return [binDir, ...parts].join(":");
}
