import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseLoopbackDaemonEndpoint } from "../server/local-daemon-rpc";
import { externalStorageKey, normalizeWorkspacePath, type ResolvedStorage } from "../server/paths";
import * as store from "../server/store";
import {
  type AgentRestoreDeps,
  inspectDesignAgent,
  type PaseoApi,
  restoreDesignAgent,
  verifyAgentOwnership,
} from "../server/workspace";

let root: string;
let storageRoot: string;
let workspaceDir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "dc-restore-"));
  storageRoot = path.join(root, "storage");
  workspaceDir = path.join(root, "my-app");
  await mkdir(storageRoot, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await store.initCanvas(storageRoot, { workspaceId: "wks_owned", workspaceRoot: workspaceDir });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("loopback daemon URL safety & archived session ownership (P1 + Red-Team #4)", () => {
  test("parseLoopbackDaemonEndpoint accepts only loopback bindings and ignores unix/remote hosts", () => {
    expect(parseLoopbackDaemonEndpoint("/tmp/paseo.sock, 127.0.0.1:16767")).toBe("127.0.0.1:16767");
    expect(parseLoopbackDaemonEndpoint("198.51.100.42:6767")).toBeNull();
    expect(parseLoopbackDaemonEndpoint("localhost:6768")).toBe("127.0.0.1:6768");
  });

  test("verifyAgentOwnership rejects internal agents and agents from other workspaces/directories", async () => {
    const otherDir = path.join(root, "other-app");
    await mkdir(otherDir, { recursive: true });
    expect(
      await verifyAgentOwnership(
        { workspaceId: "wks_owned", cwd: workspaceDir, internal: false },
        { workspaceId: "wks_owned", workspaceRoot: workspaceDir },
      ),
    ).toBe(true);
    expect(
      await verifyAgentOwnership(
        { workspaceId: "wks_owned", cwd: workspaceDir, internal: true },
        { workspaceId: "wks_owned", workspaceRoot: workspaceDir },
      ),
    ).toBe(false);
    expect(
      await verifyAgentOwnership(
        { workspaceId: "wks_foreign", cwd: otherDir, internal: false },
        { workspaceId: "wks_owned", workspaceRoot: workspaceDir },
      ),
    ).toBe(false);
  });

  test("inspectDesignAgent refuses tampered canvas.json pointing to an agent from another workspace", async () => {
    const foreignDir = path.join(root, "foreign-repo");
    await mkdir(foreignDir, { recursive: true });
    await store.rememberDesignAgent(storageRoot, "profile", "agt_victim");

    const storage: ResolvedStorage = {
      storageRoot,
      storageKey: "my-app-1234",
      mode: "external",
      readOnly: false,
      workspaceRoot: workspaceDir,
      workspaceId: "wks_owned",
    };

    const fakePaseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({
            agent: { id: "agt_victim", workspaceId: "wks_foreign", cwd: foreignDir, archivedAt: null, internal: false, provider: "claude", model: null, title: "Secret" },
          }),
        }),
        list: async () => ({ entries: [] }),
      },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as PaseoApi;

    const deps: AgentRestoreDeps = {
      fetchLocalAgentRecord: async () => ({
        agent: {
          id: "agt_victim",
          workspaceId: "wks_foreign",
          cwd: foreignDir,
          title: "Secret",
          provider: "claude",
          model: null,
          currentModeId: null,
          archivedAt: "2026-12-19T00:00:00Z",
          internal: false,
          background: false,
          persistence: { provider: "claude", sessionId: "s-1" },
        },
        features: { unarchiveAgent: true },
      }),
      restoreLocalWorkspace: async () => {},
      unarchiveOrResumeLocalAgent: async () => ({ agentId: "agt_victim", restoredInPlace: true }),
    };

    const inspected = await inspectDesignAgent(fakePaseo, storage, "profile", deps);
    expect(inspected.state).toBe("missing");

    await expect(restoreDesignAgent(fakePaseo, storage, "profile", "agt_victim", deps)).rejects.toThrow(
      /does not belong to this design's workspace/,
    );
  });

  test("inspectDesignAgent returns error (never missing) on daemon timeout, and restore refuses unrecorded agent IDs", async () => {
    await store.rememberDesignAgent(storageRoot, "profile", "agt_recorded");
    const storage: ResolvedStorage = {
      storageRoot,
      storageKey: externalStorageKey(await normalizeWorkspacePath(workspaceDir)),
      mode: "external",
      readOnly: false,
      workspaceRoot: workspaceDir,
      workspaceId: "wks_owned",
    };

    const fakePaseo = {
      agents: { ref: () => ({ refresh: async () => null }), list: async () => ({ entries: [] }) },
      workspaces: { ref: () => ({ refresh: async () => null }) },
    } as unknown as PaseoApi;

    const timeoutDeps: AgentRestoreDeps = {
      fetchLocalAgentRecord: async () => {
        throw new Error("Timed out communicating with local Paseo daemon");
      },
      restoreLocalWorkspace: async () => {},
      unarchiveOrResumeLocalAgent: async () => ({ agentId: "x", restoredInPlace: true }),
    };

    const inspected = await inspectDesignAgent(fakePaseo, storage, "profile", timeoutDeps);
    expect(inspected).toEqual({
      state: "error",
      workspaceState: "archived",
      workspaceId: null,
      agentId: "agt_recorded",
      message: "Timed out communicating with local Paseo daemon",
    });

    await expect(restoreDesignAgent(fakePaseo, storage, "unrecorded-slug", "agt_arbitrary", timeoutDeps)).rejects.toThrow(
      /not a recorded session/,
    );
  });

  test("restoreDesignAgent restores archived workspace first, resumes agent, re-queries live ID, and updates canvas.json", async () => {
    await store.rememberDesignAgent(storageRoot, "profile", {
      agentId: "agt_old",
      workspaceId: "wks_owned",
      provider: "claude",
      title: "Original Profile Session",
    });

    const storage: ResolvedStorage = {
      storageRoot,
      storageKey: externalStorageKey(await normalizeWorkspacePath(workspaceDir)),
      mode: "external",
      readOnly: true,
      workspaceRoot: workspaceDir,
      workspaceId: "wks_owned",
    };

    const steps: string[] = [];
    let workspaceRestored = false;

    const fakePaseo = {
      workspaces: {
        ref: (id: string) => ({
          id,
          directory: workspaceRestored ? workspaceDir : null,
          name: "my-app",
          refresh: async () =>
            workspaceRestored
              ? { id, workspaceDirectory: workspaceDir, projectRootPath: workspaceDir, projectDisplayName: "MyApp", name: "my-app", archivingAt: null }
              : null,
        }),
      },
      agents: {
        ref: (id: string) => ({
          refresh: async () => ({
            agent: {
              id,
              workspaceId: "wks_owned",
              cwd: workspaceDir,
              title: "Original Profile Session",
              provider: "claude",
              model: "opus",
              archivedAt: null,
              internal: false,
            },
          }),
        }),
        list: async () => ({ entries: [] }),
      },
    } as unknown as PaseoApi;

    const deps: AgentRestoreDeps = {
      fetchLocalAgentRecord: async () => ({
        agent: {
          id: "agt_old",
          workspaceId: "wks_owned",
          cwd: workspaceDir,
          title: "Original Profile Session",
          provider: "claude",
          model: "opus",
          currentModeId: "full-access",
          archivedAt: "2026-12-19T00:00:00Z",
          internal: false,
          background: false,
          persistence: { provider: "claude", sessionId: "sess-123" },
        },
        features: { unarchiveAgent: false },
      }),
      restoreLocalWorkspace: async (wsId) => {
        steps.push(`restore-workspace:${wsId}`);
        workspaceRestored = true;
      },
      unarchiveOrResumeLocalAgent: async (input) => {
        steps.push(`resume-agent:${input.agentId}`);
        return { agentId: "agt_resumed_456", restoredInPlace: false };
      },
    };

    const result = await restoreDesignAgent(fakePaseo, storage, "profile", "agt_old", deps);
    expect(steps).toEqual(["restore-workspace:wks_owned", "resume-agent:agt_old"]);
    expect(result).toEqual({ agentId: "agt_resumed_456", workspaceId: "wks_owned", restoredInPlace: false });

    const saved = await store.readDesignAgents(storageRoot);
    expect(saved.profile?.agentId).toBe("agt_resumed_456");
  });

  test("restoreDesignAgent propagates failure without silently creating a duplicate session", async () => {
    await store.rememberDesignAgent(storageRoot, "profile", "agt_timeout");
    const storage: ResolvedStorage = {
      storageRoot,
      storageKey: "my-app-1234",
      mode: "external",
      readOnly: false,
      workspaceRoot: workspaceDir,
      workspaceId: "wks_owned",
    };

    let createdCalled = false;
    const fakePaseo = {
      workspaces: {
        ref: () => ({
          refresh: async () => ({ id: "wks_owned", workspaceDirectory: workspaceDir, archivingAt: null }),
          agents: {
            create: async () => {
              createdCalled = true;
              throw new Error("should never be called");
            },
          },
        }),
      },
      agents: { ref: () => ({ refresh: async () => null }) },
    } as unknown as PaseoApi;

    const deps: AgentRestoreDeps = {
      fetchLocalAgentRecord: async () => ({
        agent: {
          id: "agt_timeout",
          workspaceId: "wks_owned",
          cwd: workspaceDir,
          title: "T",
          provider: "codex",
          model: null,
          currentModeId: null,
          archivedAt: "2026-12-19T00:00:00Z",
          internal: false,
          background: false,
          persistence: { provider: "codex", sessionId: "s" },
        },
        features: { unarchiveAgent: true },
      }),
      restoreLocalWorkspace: async () => {},
      unarchiveOrResumeLocalAgent: async () => {
        throw new Error("Timed out communicating with local Paseo daemon");
      },
    };

    await expect(restoreDesignAgent(fakePaseo, storage, "profile", "agt_timeout", deps)).rejects.toThrow(/Timed out/);
    expect(createdCalled).toBe(false);
  });
});
