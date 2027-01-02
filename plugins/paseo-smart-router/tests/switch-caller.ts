import type { AgentToolContext } from "@getpaseo/plugin/server";

// The tool caller is a local session even when the conversation being switched lives on a peer.
export function writableCaller(paseo: { agents?: { ref(id: string): unknown }; hosts: unknown }, labels = {}) {
  const agent = { id: "switch-caller", labels, metadata: {}, provider: "codex", background: false };
  return {
    agent,
    signal: new AbortController().signal,
    paseo: {
      ...paseo,
      agents: {
        ...paseo.agents,
        ref: (id: string) => id === agent.id ? { refresh: async () => ({ agent }) } : paseo.agents?.ref(id),
      },
    },
  } as AgentToolContext;
}
