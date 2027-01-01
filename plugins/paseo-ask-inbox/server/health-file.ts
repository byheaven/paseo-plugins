import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export async function writeHealth(dataDir: string, name: string, data: object): Promise<void> {
  const path = join(dataDir, name);
  const temp = path + "." + randomUUID();
  await mkdir(dataDir, { recursive: true });
  try {
    await writeFile(temp, JSON.stringify(data), { mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}
