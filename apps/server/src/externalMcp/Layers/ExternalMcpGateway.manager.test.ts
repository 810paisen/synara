import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  OrchestrationCommand,
  OrchestrationProjectShell,
  OrchestrationThread,
  OrchestrationThreadShell,
  ServerProviderStatus,
} from "@synara/contracts";
import { MessageId, ProjectId, TurnId } from "@synara/contracts";
import { Effect, Layer, Option, Stream } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it } from "vitest";

import { AgentGatewayOperationRepositoryLive } from "../../agentGateway/Layers/AgentGatewayOperationRepository.ts";
import { ServerConfig } from "../../config.ts";
import { GitCore } from "../../git/Services/GitCore.ts";
import { OrchestrationEngineService } from "../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../orchestration/Services/ProjectionSnapshotQuery.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import { ProjectionTurnRepository } from "../../persistence/Services/ProjectionTurns.ts";
import { ProviderDiscoveryService } from "../../provider/Services/ProviderDiscoveryService.ts";
import { ProviderHealth } from "../../provider/Services/ProviderHealth.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  ExternalMcpGateway,
  type ExternalMcpGatewayShape,
} from "../Services/ExternalMcpGateway.ts";
import { ExternalMcpService } from "../Services/ExternalMcpService.ts";
import { ExternalMcpRepositoryLive } from "./ExternalMcpRepository.ts";
import { ExternalMcpGatewayLive } from "./ExternalMcpGateway.ts";
import { ExternalMcpServiceLive } from "./ExternalMcpService.ts";

const temporaryDirectories: string[] = [];
const NOW = "2026-07-20T12:00:00.000Z";
const PROJECT_ID = ProjectId.makeUnsafe("project-external-manager");
const TURN_ID = TurnId.makeUnsafe("turn-external-manager");
const CREDENTIAL = "syn_mcp_v1_manager-round-trip-secret";

function projectShell(workspaceRoot: string): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    kind: "project",
    title: "Manager project",
    workspaceRoot,
    defaultModelSelection: null,
    scripts: [],
    isPinned: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function emptyThreadDetail(shell: OrchestrationThreadShell): OrchestrationThread {
  return {
    ...shell,
    deletedAt: null,
    pinnedMessages: [],
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
  };
}

function toolPayload(response: { readonly body?: unknown }): Record<string, unknown> {
  const body = response.body as {
    readonly result?: { readonly content?: ReadonlyArray<{ readonly text: string }> };
  };
  return JSON.parse(body.result?.content?.[0]?.text ?? "{}") as Record<string, unknown>;
}

function callTool(
  gateway: Pick<ExternalMcpGatewayShape, "handlePost">,
  name: string,
  args: Record<string, unknown>,
) {
  return gateway.handlePost({
    authorizationHeader: `Bearer ${CREDENTIAL}`,
    body: {
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: "tools/call",
      params: { name, arguments: args },
    },
  });
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("external MCP manager round-trip", () => {
  it("creates an Antigravity task, lists status, reads the result, and approves a pending request", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "synara-external-manager-"));
    temporaryDirectories.push(baseDir);
    const workspaceRoot = path.join(baseDir, "project");
    const worktreesDir = path.join(baseDir, "worktrees");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(worktreesDir, { recursive: true });

    const project = projectShell(workspaceRoot);
    const threads = new Map<string, OrchestrationThreadShell>();
    const details = new Map<string, OrchestrationThread>();
    const dispatched: OrchestrationCommand[] = [];

    const snapshotLayer = Layer.succeed(ProjectionSnapshotQuery, {
      getShellSnapshot: () =>
        Effect.succeed({
          snapshotSequence: 1,
          projects: [project],
          threads: [...threads.values()],
          updatedAt: NOW,
        }),
      getProjectShellById: (projectId: string) =>
        Effect.succeed(projectId === PROJECT_ID ? Option.some(project) : Option.none()),
      getThreadShellById: (threadId: string) =>
        Effect.succeed(Option.fromNullishOr(threads.get(threadId))),
      getThreadDetailById: (threadId: string) =>
        Effect.succeed(Option.fromNullishOr(details.get(threadId))),
    } as never);

    const engineLayer = Layer.succeed(OrchestrationEngineService, {
      dispatch: (command: OrchestrationCommand) =>
        Effect.sync(() => {
          dispatched.push(command);
          if (command.type === "thread.create") {
            const shell = {
              id: command.threadId,
              projectId: command.projectId,
              title: command.title,
              modelSelection: command.modelSelection,
              runtimeMode: command.runtimeMode,
              interactionMode: command.interactionMode,
              envMode: command.envMode,
              branch: command.branch,
              worktreePath: command.worktreePath,
              workingDirectory: command.worktreePath,
              associatedWorktreePath: command.associatedWorktreePath ?? null,
              associatedWorktreeBranch: command.associatedWorktreeBranch ?? null,
              associatedWorktreeRef: command.associatedWorktreeRef ?? null,
              createBranchFlowCompleted: false,
              isPinned: false,
              parentThreadId: null,
              subagentAgentId: null,
              subagentNickname: null,
              subagentRole: null,
              forkSourceThreadId: null,
              sidechatSourceThreadId: null,
              lastKnownPr: null,
              latestTurn: null,
              latestUserMessageAt: null,
              creationSource: command.creationSource,
              gatewayOperationId: command.gatewayOperationId,
              gatewayOperationIndex: command.gatewayOperationIndex,
              createdAt: command.createdAt,
              updatedAt: command.createdAt,
              archivedAt: null,
              handoff: null,
              session: null,
              hasPendingApprovals: false,
            } as OrchestrationThreadShell;
            threads.set(shell.id, shell);
            details.set(shell.id, emptyThreadDetail(shell));
          }
          if (command.type === "thread.turn.start") {
            const prior = threads.get(command.threadId);
            if (!prior) throw new Error("Turn dispatched before thread creation.");
            const assistantMessageId = MessageId.makeUnsafe("message-manager-result");
            const shell: OrchestrationThreadShell = {
              ...prior,
              latestTurn: {
                turnId: TURN_ID,
                state: "completed",
                requestedAt: command.createdAt,
                startedAt: command.createdAt,
                completedAt: command.createdAt,
                assistantMessageId,
              },
              latestUserMessageAt: command.createdAt,
              updatedAt: command.createdAt,
            };
            threads.set(shell.id, shell);
            details.set(shell.id, {
              ...emptyThreadDetail(shell),
              messages: [
                {
                  id: command.message.messageId,
                  role: "user",
                  text: command.message.text,
                  attachments: [],
                  dispatchMode: command.dispatchMode,
                  dispatchOrigin: command.dispatchOrigin,
                  turnId: TURN_ID,
                  streaming: false,
                  source: "native",
                  createdAt: command.createdAt,
                  updatedAt: command.createdAt,
                },
                {
                  id: assistantMessageId,
                  role: "assistant",
                  text: "Antigravity finished the manager task.",
                  turnId: TURN_ID,
                  streaming: false,
                  source: "native",
                  createdAt: command.createdAt,
                  updatedAt: command.createdAt,
                },
              ],
            });
          }
          return { sequence: dispatched.length };
        }),
    } as never);

    const gitLayer = Layer.succeed(GitCore, {
      withMutation: (_cwd: string, effect: Effect.Effect<unknown, unknown, unknown>) => effect,
      execute: () =>
        Effect.succeed({
          code: 0,
          stdout: "0123456789abcdef0123456789abcdef01234567\n",
          stderr: "",
        }),
      createDetachedWorktree: (input: {
        readonly path?: string;
        readonly ref: string;
        readonly newBranch?: string;
      }) =>
        Effect.succeed({
          worktree: {
            path: input.path ?? path.join(worktreesDir, "generated"),
            ref: input.ref,
            branch: input.newBranch ?? null,
          },
        }),
      recordWorktreeOwnership: (input: {
        readonly path: string;
        readonly branch: string | null;
        readonly token: string;
      }) =>
        Effect.succeed({
          token: input.token,
          gitDir: path.join(baseDir, "git-admin", input.token),
          branch: input.branch,
          head: "0123456789abcdef0123456789abcdef01234567",
        }),
      listBranches: () => Effect.succeed({ isRepo: true, hasOriginRemote: false, branches: [] }),
      verifyWorktreeOwnership: () => Effect.succeed({ verified: true, reason: null }),
      removeWorktree: () => Effect.void,
      deleteBranchIfUnchanged: () => Effect.void,
      readDiffStats: () => Effect.succeed({ additions: 4, deletions: 1, fileCount: 2 }),
    } as never);

    const providerDiscoveryLayer = Layer.succeed(ProviderDiscoveryService, {
      listModels: ({ provider }: { readonly provider: string }) =>
        Effect.succeed({
          models:
            provider === "antigravity"
              ? [{ slug: "gemini-3-pro", name: "Gemini 3 Pro" }]
              : provider === "codex"
                ? [{ slug: "gpt-5.5", name: "GPT-5.5" }]
                : provider === "claudeAgent"
                  ? [{ slug: "claude-opus-4.6", name: "Claude Opus 4.6" }]
                  : [],
          source: "test",
        }),
    } as never);
    const providerStatuses = (["codex", "claudeAgent", "antigravity"] as const).map(
      (provider) =>
        ({
          provider,
          instanceId: provider,
          driver: provider,
          status: "ready",
          available: true,
          authStatus: "authenticated",
          checkedAt: NOW,
        }) as ServerProviderStatus,
    );
    const providerHealthLayer = Layer.succeed(ProviderHealth, {
      getStatuses: Effect.succeed(providerStatuses),
      refresh: Effect.succeed(providerStatuses),
      updateProvider: () => Effect.die("not used"),
      streamChanges: Stream.empty,
    } as never);
    const projectionTurnsLayer = Layer.succeed(ProjectionTurnRepository, {
      getManyWaitSnapshot: () =>
        Effect.succeed({ existingThreadIds: [...threads.keys()], turns: [] }),
    } as never);
    const configLayer = Layer.succeed(ServerConfig, {
      baseDir,
      worktreesDir,
      host: "127.0.0.1",
      publicUrl: undefined,
    } as never);

    const repositoryLayer = ExternalMcpRepositoryLive.pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
    );
    const operationLayer = AgentGatewayOperationRepositoryLive.pipe(
      Layer.provideMerge(SqlitePersistenceMemory),
    );
    const serviceLayer = ExternalMcpServiceLive.pipe(
      Layer.provideMerge(repositoryLayer),
      Layer.provide(snapshotLayer),
      Layer.provide(configLayer),
    );
    const gatewayLayer = ExternalMcpGatewayLive.pipe(
      Layer.provideMerge(serviceLayer),
      Layer.provideMerge(repositoryLayer),
      Layer.provide(snapshotLayer),
      Layer.provide(engineLayer),
      Layer.provide(
        OrchestrationCommandReceiptRepositoryLive.pipe(Layer.provide(SqlitePersistenceMemory)),
      ),
      Layer.provide(gitLayer),
      Layer.provide(providerDiscoveryLayer),
      Layer.provide(providerHealthLayer),
      Layer.provide(ServerSettingsService.layerTest()),
      Layer.provide(projectionTurnsLayer),
      Layer.provide(operationLayer),
      Layer.provide(configLayer),
    );
    const testLayer = Layer.mergeAll(gatewayLayer, serviceLayer, SqlitePersistenceMemory);

    await Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* ExternalMcpService;
        const gateway = yield* ExternalMcpGateway;
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO projection_projects (
            project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at
          ) VALUES (
            ${PROJECT_ID}, ${project.title}, ${project.workspaceRoot}, '[]', ${NOW}, ${NOW}, NULL
          )
        `;
        const issued = yield* service.createIntegration({
          name: "Manager",
          projectIds: [PROJECT_ID],
          capabilities: [
            "projects:read",
            "tasks:create",
            "tasks:wait",
            "tasks:read",
            "tasks:approve",
            "runtime:full-access",
          ],
          expiresInDays: 30,
        });
        yield* service.pair(issued.pairingCode, CREDENTIAL);

        const listedTools = yield* gateway.handlePost({
          authorizationHeader: `Bearer ${CREDENTIAL}`,
          body: { jsonrpc: "2.0", id: "tools", method: "tools/list", params: {} },
        });
        expect(JSON.stringify(listedTools.body)).toContain("synara_list_tasks");
        expect(JSON.stringify(listedTools.body)).toContain("synara_respond_approval");

        const created = toolPayload(
          yield* callTool(gateway, "synara_create_task", {
            requestId: "manager-agy-1",
            projectId: PROJECT_ID,
            provider: "antigravity",
            model: "gemini-3-pro",
            prompt: "Implement the manager MCP round-trip.",
          }),
        );
        if (!Array.isArray(created.threadIds) || typeof created.threadIds[0] !== "string") {
          throw new Error(`create_task failed: ${JSON.stringify(created)}`);
        }
        const threadId = created.threadIds[0];
        expect(created.threads).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              threadId,
              projectId: PROJECT_ID,
            }),
          ]),
        );

        const listed = toolPayload(yield* callTool(gateway, "synara_list_tasks", {}));
        expect(listed.tasks).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              threadId,
              provider: "antigravity",
              status: "done",
            }),
          ]),
        );

        const read = toolPayload(yield* callTool(gateway, "synara_read_task", { threadId }));
        expect(read).toMatchObject({
          threadId,
          statusLabel: "done",
          latestAssistantReply: {
            text: "Antigravity finished the manager task.",
          },
          pendingApprovals: [],
          diffSummary: {
            workingTree: { additions: 4, deletions: 1, fileCount: 2 },
            branch: { additions: 4, deletions: 1, fileCount: 2 },
          },
        });

        const currentShell = threads.get(threadId)!;
        const waitingShell = { ...currentShell, hasPendingApprovals: true };
        threads.set(threadId, waitingShell);
        details.set(threadId, {
          ...details.get(threadId)!,
          hasPendingApprovals: true,
          pendingInteractions: [
            {
              interactionKind: "approval",
              requestId: "approval-manager-1" as never,
              threadId: threadId as never,
              turnId: TURN_ID,
              lifecycleGeneration: "gen-manager",
              status: "pending",
              decision: null,
              responseCommandId: null,
              responseRequestedAt: null,
              createdAt: NOW,
              resolvedAt: null,
            },
          ],
          activities: [
            {
              id: "activity-manager-approval" as never,
              tone: "approval",
              kind: "approval.requested",
              summary: "Command approval requested",
              payload: {
                requestId: "approval-manager-1",
                detail: "bun test",
                requestKind: "command",
                requestType: "command_execution",
              },
              turnId: TURN_ID,
              createdAt: NOW,
            },
          ],
        });

        const waiting = toolPayload(
          yield* callTool(gateway, "synara_list_tasks", { status: "waiting_for_approval" }),
        );
        expect(waiting.tasks).toEqual([
          expect.objectContaining({ threadId, status: "waiting_for_approval" }),
        ]);
        const pendingRead = toolPayload(yield* callTool(gateway, "synara_read_task", { threadId }));
        expect(pendingRead.pendingApprovals).toEqual([
          expect.objectContaining({
            requestId: "approval-manager-1",
            detail: "bun test",
            requestKind: "command",
          }),
        ]);

        const approved = toolPayload(
          yield* callTool(gateway, "synara_respond_approval", {
            threadId,
            requestId: "approval-manager-1",
            decision: "approve",
          }),
        );
        expect(approved).toEqual({
          threadId,
          requestId: "approval-manager-1",
          decision: "accept",
        });
        expect(dispatched).toContainEqual(
          expect.objectContaining({
            type: "thread.approval.respond",
            threadId,
            requestId: "approval-manager-1",
            decision: "accept",
            lifecycleGeneration: "gen-manager",
          }),
        );

        const deniedWithoutScope = yield* service.createIntegration({
          name: "No approve",
          projectIds: [PROJECT_ID],
          capabilities: ["projects:read", "tasks:create", "tasks:wait", "tasks:read"],
        });
        yield* service.pair(deniedWithoutScope.pairingCode, "syn_mcp_v1_manager-no-approve");
        const denied = yield* gateway.handlePost({
          authorizationHeader: "Bearer syn_mcp_v1_manager-no-approve",
          body: {
            jsonrpc: "2.0",
            id: "deny-scope",
            method: "tools/call",
            params: {
              name: "synara_respond_approval",
              arguments: {
                threadId,
                requestId: "approval-manager-1",
                decision: "deny",
              },
            },
          },
        });
        expect(JSON.stringify(denied.body)).toContain("capability_denied");
      }).pipe(Effect.provide(testLayer)),
    );
  });
});
