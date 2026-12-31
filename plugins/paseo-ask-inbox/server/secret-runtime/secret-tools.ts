import {
  defineAgentTool,
  type AgentToolDefinition,
  type PluginHandlerContext,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  MAX_SECRET_FIELD_LABEL_CHARS,
  SECRET_FIELD_NAME_RE,
  parseSecretRequestUrl,
  truncateSecretDisplay,
  type PendingSecretRequest,
} from "../../shared/secret-request";
import type { BwsSecretProvider } from "./bws-provider";
import { executeWithEphemeralGrant } from "./exec-with-secret";
import type { SecretMetaContext, SecretRuntimeStore } from "./secret-store";

type ServerPaseo = PluginHandlerContext["paseo"];

export const REQUEST_SECRET_TOOL_NAME = "request_secret";
export const RUN_WITH_SECRET_TOOL_NAME = "run_with_secret";

export const SECRET_RUNTIME_GUIDANCE = [
  "Never ask the user to paste passwords, API keys, tokens, or OTP codes into chat.",
  `For one-shot secrets (API keys, tokens, OTPs), call \`${REQUEST_SECRET_TOOL_NAME}\` with kind=\"secret\", then end your turn and wait for the follow-up message containing a single-use \`grantId\`, then execute via \`${RUN_WITH_SECRET_TOOL_NAME}\` using structured argv (no shell).`,
  `For interactive terminal prompts that do not support SUDO_ASKPASS, omit \`cwd\` (or stay inside your current workspace) when calling \`create_terminal\` so the terminal stays visible in this workspace, then call \`${REQUEST_SECRET_TOOL_NAME}\` with kind=\"terminal-input\" and that \`terminalId\`.`,
  "For `sudo`, run normal `sudo <command>` in your native shell; Paseo handles authorization out-of-band.",
].join(" ");

const requestSecretInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("secret").default("secret"),
    label: z.string().trim().min(1).max(120).describe("Short card title shown to the user."),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .describe("Brief explanation of why this secret is needed."),
    fields: z
      .array(
        z.object({
          name: z
            .string()
            .trim()
            .regex(SECRET_FIELD_NAME_RE)
            .describe("Short identifier such as STRIPE_API_KEY."),
          label: z.string().trim().min(1).max(80).optional(),
          placeholder: z.string().trim().max(120).optional(),
          sensitive: z.boolean().optional().default(true),
        }),
      )
      .min(1)
      .max(6)
      .optional()
      .describe("One to six fields to collect in a single card. Defaults to one SECRET field."),
    allowBws: z
      .boolean()
      .optional()
      .default(true)
      .describe("Allow the user to authorize a read-only Bitwarden Secrets Manager entry."),
    url: z
      .string()
      .trim()
      .max(1024)
      .optional()
      .describe("Optional http(s) URL where the user can find or issue the secret."),
  }),
  z.object({
    kind: z.literal("terminal-input"),
    terminalId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .describe("Active Paseo terminal ID belonging to your current workspace."),
    label: z.string().trim().min(1).max(120).describe("Short card title shown to the user."),
    reason: z
      .string()
      .trim()
      .min(1)
      .max(320)
      .describe("Brief explanation of what prompt is waiting in the terminal."),
    appendEnter: z
      .boolean()
      .optional()
      .default(true)
      .describe("Whether to append Enter (CR) after sending the input."),
  }),
]);

const runWithSecretInputSchema = z.object({
  grantId: z
    .string()
    .trim()
    .min(1)
    .max(96)
    .describe("Single-use grantId returned after the user approved request_secret or /secret."),
  command: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .describe("Executable name or absolute path run directly with shell=false."),
  args: z
    .array(z.string().max(4096))
    .max(128)
    .optional()
    .default([])
    .describe("Structured argv array passed directly to the executable."),
  envMap: z
    .record(z.string().trim().min(1).max(80), z.string().trim().regex(SECRET_FIELD_NAME_RE))
    .optional()
    .describe("Optional mapping of target environment variable name -> granted field name."),
  extraEnv: z
    .record(z.string().trim().min(1).max(80), z.string().max(4096))
    .optional()
    .describe("Optional non-secret environment variables for the child process."),
  stdinField: z
    .string()
    .trim()
    .regex(SECRET_FIELD_NAME_RE)
    .optional()
    .describe("Optional granted field name piped directly to child stdin."),
  timeoutMs: z.number().int().min(1_000).max(120_000).optional(),
});

export interface SecretToolsDeps {
  readonly store: SecretRuntimeStore;
  readonly bwsProvider: BwsSecretProvider;
  readonly resolveAgentMeta: (
    agentId: string,
    paseo: ServerPaseo,
    preloadedAgent?: {
      readonly id: string;
      readonly title?: string | null;
      readonly workspaceId?: string | null;
      readonly provider?: string | null;
      readonly cwd?: string | null;
      readonly labels?: Readonly<Record<string, string>> | null;
      readonly metadata?: Readonly<Record<string, unknown>> | null;
    },
  ) => Promise<SecretMetaContext>;
  readonly getPendingTtlMs: () => number;
  readonly isEnabled: () => boolean;
  readonly isWorkspaceArchiving?: (workspaceId: string | null | undefined) => boolean;
  readonly isEligibleInteractiveAgent: (agent: {
    readonly id: string;
    readonly background?: boolean;
    readonly archivedAt?: string | null;
    readonly labels?: Readonly<Record<string, string>> | null;
  }) => boolean;
  readonly notifyRequest: (request: PendingSecretRequest) => Promise<void>;
}

export function createSecretRuntimeTools(deps: SecretToolsDeps): {
  readonly requestSecretTool: AgentToolDefinition;
  readonly runWithSecretTool: AgentToolDefinition;
} {
  const requestSecretTool = defineAgentTool({
    name: REQUEST_SECRET_TOOL_NAME,
    title: "Request a secret out-of-band without exposing it to chat",
    description:
      "Show a masked secret input card in the active chat footer and Unified Inbox so the user can supply a one-shot API key/token/code, authorize a Bitwarden Secrets Manager entry, or send input to a workspace terminal without exposing the value to model context. Non-blocking: end your turn immediately and wait for the follow-up message.",
    input: requestSecretInputSchema,
    async execute(input, { agent, paseo }) {
      if (!deps.isEnabled()) {
        return {
          isError: true,
          text: "Secret runtime is disabled in plugin settings.",
        };
      }
      const liveAgent = (await paseo.agents.ref(agent.id).refresh().catch(() => null))?.agent;
      if (!liveAgent || !deps.isEligibleInteractiveAgent(liveAgent)) {
        return {
          isError: true,
          text: "Secret requests are only permitted in active interactive user sessions (not background, archived, or scheduled runs).",
        };
      }
      if (deps.isWorkspaceArchiving?.(liveAgent.workspaceId)) {
        return {
          isError: true,
          text: "Cannot open a secret request while this workspace is being archived.",
        };
      }
      const meta = await deps.resolveAgentMeta(agent.id, paseo, liveAgent);
      const ttlMs = deps.getPendingTtlMs();

      if (input.kind === "terminal-input") {
        if (!liveAgent.workspaceId) {
          return {
            isError: true,
            text: "Terminal input requires an active agent bound to a Paseo workspace.",
          };
        }
        const listed = await paseo.terminals.list({ workspaceId: liveAgent.workspaceId });
        const target = listed.entries.find((t) => t.id === input.terminalId);
        if (!target) {
          const available =
            listed.entries.length > 0
              ? `Available workspace terminals: ${listed.entries
                  .slice(0, 8)
                  .map((t) => `"${t.id}"${t.name ? ` (${t.name})` : ""}`)
                  .join(", ")}. Pass one of these terminalId values, or call create_terminal (without cwd) to open a new terminal in this workspace.`
              : "No live terminals exist in this workspace yet. Call create_terminal (without cwd) inside this workspace first, then retry with the returned terminalId.";
          return {
            isError: true,
            text: `Terminal "${input.terminalId}" was not found in your current workspace. ${available}`,
          };
        }
        const request = deps.store.createTerminalInputRequest(meta, {
          terminalId: target.id,
          terminalName: target.name || target.id,
          label: input.label,
          reason: input.reason,
          appendEnter: input.appendEnter ?? true,
          ttlMs,
        });
        await deps.notifyRequest(request);
        return {
          text: `Masked terminal-input card posted for terminal "${target.name}" (requestId: ${request.requestId}). End your turn now and wait for the user to submit or decline.`,
          structuredContent: {
            requestId: request.requestId,
            kind: "terminal-input",
            terminalId: target.id,
            terminalName: target.name,
            status: "pending",
          },
        };
      }

      let safeUrl: string | undefined;
      if (input.url) {
        const parsedUrl = parseSecretRequestUrl(input.url);
        if (!parsedUrl) {
          return {
            isError: true,
            text: 'Optional url must be a valid http:// or https:// URL (for example "https://example.com/settings/tokens"), or omit url.',
          };
        }
        safeUrl = parsedUrl;
      }

      const normalizedFields =
        input.fields && input.fields.length > 0
          ? input.fields.map((field) => ({
              name: field.name,
              label: truncateSecretDisplay(
                field.label?.trim() || field.name,
                MAX_SECRET_FIELD_LABEL_CHARS,
              ),
              ...(field.placeholder ? { placeholder: field.placeholder } : {}),
              sensitive: field.sensitive ?? true,
            }))
          : [
              {
                name: "SECRET",
                label: truncateSecretDisplay(input.label, MAX_SECRET_FIELD_LABEL_CHARS),
                sensitive: true,
              },
            ];

      const seenNames = new Set<string>();
      const duplicates = new Set<string>();
      for (const f of normalizedFields) {
        if (seenNames.has(f.name)) {
          duplicates.add(f.name);
        }
        seenNames.add(f.name);
      }
      if (duplicates.size > 0) {
        return {
          isError: true,
          text: `Duplicate secret field name(s): ${Array.from(duplicates)
            .map((name) => `"${name}"`)
            .join(", ")}. Each entry in fields must have a unique name (for example [{ name: "API_KEY", label: "API Key" }]).`,
        };
      }

      const request = deps.store.createSecretRequest(meta, {
        label: input.label,
        reason: input.reason,
        fields: normalizedFields,
        allowBws: input.allowBws ?? true,
        ...(safeUrl ? { url: safeUrl } : {}),
        ttlMs,
      });
      await deps.notifyRequest(request);

      return {
        text: `Masked secret request "${input.label}" is pending user input in the chat footer and Inbox (requestId: ${request.requestId}). End your turn now and wait for the follow-up message carrying a single-use grantId.`,
        structuredContent: {
          requestId: request.requestId,
          kind: "secret",
          fieldNames: normalizedFields.map((f) => f.name),
          status: "pending",
        },
      };
    },
  });

  const runWithSecretTool = defineAgentTool({
    name: RUN_WITH_SECRET_TOOL_NAME,
    title: "Run a structured command with an approved one-shot secret grant",
    description:
      "Consume a single-use grantId produced by request_secret or /secret and execute a command directly (shell=false, structured argv) with the secret injected into env and/or stdin. All stdout/stderr is scrubbed for raw and encoded secret variants before returning.",
    input: runWithSecretInputSchema,
    async execute(input, { agent }) {
      if (!deps.isEnabled()) {
        return {
          isError: true,
          text: "Secret runtime is disabled in plugin settings.",
        };
      }
      const grant = deps.store.consumeGrant(agent.id, input.grantId);
      if (!grant) {
        return {
          isError: true,
          text: `Secret grant "${input.grantId}" was not found, belongs to another agent, was already consumed, or expired. Pass the exact single-use grantId from the latest follow-up message, or call request_secret again to obtain a fresh grant.`,
        };
      }
      try {
        const result = await executeWithEphemeralGrant(
          grant,
          {
            command: input.command,
            args: input.args ?? [],
            cwd: agent.cwd,
            ...(input.envMap ? { envMap: input.envMap } : {}),
            ...(input.extraEnv ? { extraEnv: input.extraEnv } : {}),
            ...(input.stdinField ? { stdinField: input.stdinField } : {}),
            ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
          },
          deps.bwsProvider,
        );
        return {
          text: JSON.stringify(result),
          structuredContent: result,
        };
      } catch (err) {
        return {
          isError: true,
          text: err instanceof Error ? err.message : "Failed to run command with secret grant.",
        };
      }
    },
  });

  return { requestSecretTool, runWithSecretTool };
}
