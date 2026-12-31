import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", ["-C", cwd, ...identity, ...args])).stdout.trim();
}

export async function put(dir: string, file: string, content: string | Buffer): Promise<void> {
  const target = path.join(dir, file);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

type SourceFiles = Record<string, string>;

async function commit(repo: string, files: SourceFiles, message: string): Promise<void> {
  for (const [file, content] of Object.entries(files)) await put(repo, file, content);
  await git(repo, "add", ".");
  await git(repo, "commit", "-m", message);
}

export interface LivingGitFixture {
  repoDir: string;
  upstreamDir: string;
  storageRoot: string;
  paseoHome: string;
  initialCommit: string;
  pushUpstream(files: SourceFiles): Promise<string>;
}

export function useLivingGitFixture(prefix: string, initialFiles: SourceFiles): () => LivingGitFixture {
  let seedRoot: string;
  let initialCommit: string;
  let testRoot: string;
  let fixture: LivingGitFixture;

  beforeAll(async () => {
    seedRoot = await mkdtemp(path.join(os.tmpdir(), prefix + "seed-"));
    const origin = path.join(seedRoot, "origin.git");
    const author = path.join(seedRoot, "author");
    await git(seedRoot, "init", "--bare", "-b", "main", origin);
    await git(seedRoot, "init", "-b", "main", author);
    await commit(author, initialFiles, "initial");
    await git(author, "push", origin, "main");
    initialCommit = await git(author, "rev-parse", "HEAD");
  });

  beforeEach(async () => {
    testRoot = await mkdtemp(path.join(os.tmpdir(), prefix));
    const origin = path.join(testRoot, "origin.git");
    const repoDir = path.join(testRoot, "work");
    const upstreamDir = path.join(testRoot, "teammate");
    // Each test may rewrite its upstream independently, including force-pushing main.
    await cp(path.join(seedRoot, "origin.git"), origin, { recursive: true });
    await git(testRoot, "clone", origin, repoDir);
    await git(testRoot, "clone", origin, upstreamDir);
    fixture = {
      repoDir,
      upstreamDir,
      storageRoot: path.join(testRoot, "storage"),
      paseoHome: path.join(testRoot, "home"),
      initialCommit,
      async pushUpstream(files) {
        await commit(upstreamDir, files, "upstream change");
        await git(upstreamDir, "push", "origin", "main");
        return git(upstreamDir, "rev-parse", "HEAD");
      },
    };
  });

  afterEach(async () => {
    if (testRoot) await rm(testRoot, { recursive: true, force: true });
  });
  afterAll(async () => {
    if (seedRoot) await rm(seedRoot, { recursive: true, force: true });
  });

  return () => fixture;
}
