import { randomUUID } from "node:crypto";
import type { AccountStateChangeReason, AccountStateEvent } from "../shared/rpc";

export class HostStateEpochTracker {
  readonly instanceId: string;
  private epoch = 0;
  private readonly now: () => number;
  private readonly listeners = new Set<(event: AccountStateEvent) => void>();
  private disposed = false;

  constructor(options?: { instanceId?: string; now?: () => number }) {
    this.instanceId = options?.instanceId ?? randomUUID();
    this.now = options?.now ?? (() => Date.now());
  }

  currentEpoch(): number {
    return this.epoch;
  }

  snapshot(): AccountStateEvent {
    return {
      instanceId: this.instanceId,
      stateEpoch: this.epoch,
      reason: "snapshot",
      providerId: null,
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  bump(reason: AccountStateChangeReason, providerId?: string | null): AccountStateEvent {
    this.epoch += 1;
    const event: AccountStateEvent = {
      instanceId: this.instanceId,
      stateEpoch: this.epoch,
      reason,
      providerId: providerId ?? null,
      updatedAt: new Date(this.now()).toISOString(),
    };
    if (!this.disposed) {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
        }
      }
    }
    return event;
  }

  subscribe(listener: (event: AccountStateEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
  }
}
