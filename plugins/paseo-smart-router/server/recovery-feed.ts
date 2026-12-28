import type { PluginHandlerContext, PluginSubscriptionContext } from "@getpaseo/plugin/server";

// The directory accepts 200 entries per request. Keep the previous 2,000-agent
// recovery horizon and the page bound for hosts that return short pages.
export async function* recoveryPages(
  paseo: PluginHandlerContext["paseo"],
  { includeBackground }: { includeBackground: boolean },
) {
  let cursor: string | undefined;
  let remaining = 2_000;
  for (let pageCount = 0; pageCount < 20 && remaining > 0; pageCount++) {
    const page = await paseo.agents.list({
      includeBackground,
      page: { limit: Math.min(200, remaining), ...(cursor ? { cursor } : {}) },
    });
    yield page;
    if (!page.pageInfo?.hasMore || !page.pageInfo.nextCursor) return;
    remaining -= page.entries.length;
    cursor = page.pageInfo.nextCursor;
  }
}

export async function streamRecoverySnapshots<T>(
  source: { snapshot(): T; subscribe(listener: () => void): () => void },
  { signal, push }: Pick<PluginSubscriptionContext<T>, "signal" | "push">,
): Promise<void> {
  if (signal.aborted) return;
  let changed = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    changed = true;
    wake?.();
  };
  // Every snapshot is complete. Subscribe before the first push and coalesce
  // changes under backpressure into one fresh snapshot, including removals.
  const unsubscribe = source.subscribe(notify);
  signal.addEventListener("abort", notify);
  try {
    while (!signal.aborted) {
      changed = false;
      await push(source.snapshot());
      if (!changed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
  } finally {
    signal.removeEventListener("abort", notify);
    unsubscribe();
  }
}
