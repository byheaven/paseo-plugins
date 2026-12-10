import * as PluginClient from "@getpaseo/plugin/client";
import type {
  PluginActionHandler,
  PluginActionHandlerOptions,
  PluginActionScope,
  PluginActionScopeOptions,
} from "@getpaseo/plugin/client";
import * as PluginUi from "@getpaseo/plugin/client/ui";
import type { ComponentType } from "react";

type ActionScopeFn = (
  name: string,
  options?: PluginActionScopeOptions,
) => PluginActionScope | null;

type ActionHandlerFn = (
  action: string,
  handler: PluginActionHandler,
  options?: PluginActionHandlerOptions,
) => void;

const clientExports = PluginClient as unknown as {
  useActionScope?: ActionScopeFn;
  useActionHandler?: ActionHandlerFn;
};

const uiExports = PluginUi as unknown as {
  Shortcut?: ComponentType<{ action: string }>;
};

const hostUseActionScope =
  typeof clientExports.useActionScope === "function" ? clientExports.useActionScope : null;

const hostUseActionHandler =
  typeof clientExports.useActionHandler === "function" ? clientExports.useActionHandler : null;

const HostShortcut = typeof uiExports.Shortcut === "function" ? uiExports.Shortcut : null;

export const ASK_INBOX_ACTIONS = {
  open: "open",
  next: "inbox.next",
  prev: "inbox.prev",
  toggleChat: "inbox.chat",
  openAgent: "inbox.open",
} as const;

export function supportsHostActions(): boolean {
  return hostUseActionScope !== null && hostUseActionHandler !== null;
}

export function useOptionalActionScope(
  name: string,
  options?: PluginActionScopeOptions,
): PluginActionScope | null {
  if (!hostUseActionScope) return null;
  return hostUseActionScope(name, options);
}

export function useOptionalActionHandler(
  action: string,
  handler: PluginActionHandler,
  options?: PluginActionHandlerOptions,
): void {
  if (!hostUseActionHandler) return;
  hostUseActionHandler(action, handler, options);
}

export function OptionalShortcut({ action }: { action: string }) {
  if (!HostShortcut) return null;
  return <HostShortcut action={action} />;
}
