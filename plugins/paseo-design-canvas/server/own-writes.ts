import path from "node:path";

/** File events can arrive a moment after the write they report. */
const REMEMBER_MS = 5_000;
const writes = new Map<string, number>();

/** Marks a file or folder the plugin itself just wrote, so the watcher does not credit an agent with it. */
export function noteOwnWrite(target: string): void {
  const now = Date.now();
  for (const [key, at] of writes) if (now - at > REMEMBER_MS) writes.delete(key);
  writes.set(path.resolve(target), now);
}

export function isOwnWrite(file: string): boolean {
  for (let current = path.resolve(file); ; current = path.dirname(current)) {
    const at = writes.get(current);
    if (at !== undefined && Date.now() - at <= REMEMBER_MS) return true;
    if (path.dirname(current) === current) return false;
  }
}
