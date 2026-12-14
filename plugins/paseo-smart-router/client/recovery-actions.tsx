import { useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { cancelAutoResumeRpc, cancelErrorRetryRpc, triggerErrorRetryNowRpc } from "../shared/rpc";
import { Button } from "./primitives";
import type { TrackedRecoveryEntry } from "./recovery-model";
import type { Theme } from "./theme";

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function useSingleFlight(): [boolean, (task: () => Promise<void>) => Promise<void>] {
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const run = async (task: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    try {
      await task();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  };
  return [pending, run];
}

export function cancelLabel(entry: TrackedRecoveryEntry, replacing: boolean): string {
  if (replacing) return "已在此接续";
  if (entry.kind === "error-retry") {
    return entry.state.status === "retrying" ? "取消后续重试" : "取消自动重试";
  }
  if (entry.state.mode === "delegated") return "不再等待 Bot";
  return entry.state.status === "resuming" ? "取消后续续跑" : "取消自动续跑";
}

export function CancelRecoveryButton({
  theme,
  compact,
  entry,
  replacementAgentId,
  onDone,
  grow,
}: {
  theme: Theme;
  compact: boolean;
  entry: TrackedRecoveryEntry;
  replacementAgentId?: string;
  onDone(): void;
  grow?: boolean;
}) {
  const cancelQuota = useRpc(cancelAutoResumeRpc);
  const cancelErrorRetry = useRpc(cancelErrorRetryRpc);
  const toast = useToast();
  const [pending, run] = useSingleFlight();
  const label = cancelLabel(entry, replacementAgentId !== undefined);

  const press = () =>
    run(async () => {
      try {
        const input = {
          agentId: entry.agentId,
          jobId: entry.state.jobId,
          ...(replacementAgentId ? { replacementAgentId } : {}),
        };
        const result =
          entry.kind === "error-retry" ? await cancelErrorRetry(input) : await cancelQuota(input);
        if (!result.canceled) {
          toast.show("这次恢复已经结束了", { variant: "info" });
        } else if (replacementAgentId) {
          toast.show("已标记在当前会话接续，原会话不再自动恢复", { variant: "success" });
        } else {
          toast.show(entry.kind === "error-retry" ? "已取消自动重试" : "已取消自动续跑", {
            variant: "success",
          });
        }
        onDone();
      } catch (error) {
        toast.error(`操作没有成功，请重试。${messageOf(error)}`);
      }
    });

  return (
    <Button
      theme={theme}
      compact={compact}
      label={label}
      accessibilityLabel={`${label}：${entry.title}`}
      icon={replacementAgentId ? "CornerDownRight" : undefined}
      busy={pending}
      busyLabel="正在处理…"
      grow={grow}
      onPress={() => void press()}
    />
  );
}

export function RetryNowButton({
  theme,
  compact,
  entry,
  onDone,
  grow,
}: {
  theme: Theme;
  compact: boolean;
  entry: Extract<TrackedRecoveryEntry, { kind: "error-retry" }>;
  onDone(): void;
  grow?: boolean;
}) {
  const triggerNow = useRpc(triggerErrorRetryNowRpc);
  const toast = useToast();
  const [pending, run] = useSingleFlight();

  const press = () =>
    run(async () => {
      try {
        const result = await triggerNow({ agentId: entry.agentId, jobId: entry.state.jobId });
        toast.show(result.triggered ? "已立即重试" : "状态已经变化，无需重试", {
          variant: result.triggered ? "success" : "info",
        });
        onDone();
      } catch (error) {
        toast.error(`立即重试没有成功。${messageOf(error)}`);
      }
    });

  return (
    <Button
      theme={theme}
      compact={compact}
      variant="primary"
      icon="RotateCw"
      label="立即重试"
      accessibilityLabel={`立即重试：${entry.title}`}
      busy={pending}
      busyLabel="正在重试…"
      grow={grow}
      onPress={() => void press()}
    />
  );
}
