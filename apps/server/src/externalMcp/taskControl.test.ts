import { describe, expect, it } from "vitest";

import {
  findOpenApproval,
  latestAssistantReply,
  mapExternalMcpApprovalDecision,
  mapExternalMcpTaskStatus,
  resolveExternalMcpTaskCwd,
  summarizeExternalMcpPendingApprovals,
} from "./taskControl.ts";

describe("external MCP task control helpers", () => {
  it("maps derived thread status onto the manager-facing labels", () => {
    expect(
      mapExternalMcpTaskStatus({
        session: { status: "running" } as never,
        latestTurn: { state: "running" } as never,
      }),
    ).toBe("running");
    expect(
      mapExternalMcpTaskStatus({
        session: null,
        latestTurn: { state: "completed" } as never,
        hasPendingApprovals: true,
      }),
    ).toBe("waiting_for_approval");
    expect(
      mapExternalMcpTaskStatus({
        session: null,
        latestTurn: { state: "completed" } as never,
      }),
    ).toBe("done");
    expect(
      mapExternalMcpTaskStatus({
        session: { status: "error" } as never,
        latestTurn: { state: "error" } as never,
      }),
    ).toBe("failed");
  });

  it("accepts approve/deny aliases and native provider decisions", () => {
    expect(mapExternalMcpApprovalDecision("approve")).toBe("accept");
    expect(mapExternalMcpApprovalDecision("deny")).toBe("decline");
    expect(mapExternalMcpApprovalDecision("acceptForSession")).toBe("acceptForSession");
  });

  it("summarizes open approvals with the matching request activity", () => {
    const pending = summarizeExternalMcpPendingApprovals({
      pendingInteractions: [
        {
          interactionKind: "approval",
          requestId: "req-1" as never,
          threadId: "thread-1" as never,
          turnId: "turn-1" as never,
          lifecycleGeneration: "gen-1",
          status: "pending",
          decision: null,
          responseCommandId: null,
          responseRequestedAt: null,
          createdAt: "2026-07-20T12:00:00.000Z",
          resolvedAt: null,
        },
        {
          interactionKind: "approval",
          requestId: "req-old" as never,
          threadId: "thread-1" as never,
          turnId: null,
          lifecycleGeneration: null,
          status: "confirmed",
          decision: "accept",
          responseCommandId: null,
          responseRequestedAt: null,
          createdAt: "2026-07-20T11:00:00.000Z",
          resolvedAt: "2026-07-20T11:01:00.000Z",
        },
      ],
      activities: [
        {
          id: "activity-1" as never,
          tone: "approval",
          kind: "approval.requested",
          summary: "Command approval requested",
          payload: {
            requestId: "req-1",
            detail: "bun test",
            requestKind: "command",
            requestType: "command_execution",
          },
          turnId: "turn-1" as never,
          createdAt: "2026-07-20T12:00:00.000Z",
        },
      ],
    });

    expect(pending).toEqual([
      {
        requestId: "req-1",
        status: "pending",
        lifecycleGeneration: "gen-1",
        turnId: "turn-1",
        createdAt: "2026-07-20T12:00:00.000Z",
        summary: "Command approval requested",
        detail: "bun test",
        requestKind: "command",
        requestType: "command_execution",
      },
    ]);
    expect(
      findOpenApproval(
        {
          pendingInteractions: [
            {
              interactionKind: "approval",
              requestId: "req-1" as never,
              threadId: "thread-1" as never,
              turnId: null,
              lifecycleGeneration: "gen-1",
              status: "pending",
              decision: null,
              responseCommandId: null,
              responseRequestedAt: null,
              createdAt: "2026-07-20T12:00:00.000Z",
              resolvedAt: null,
            },
          ],
        },
        "req-1",
        "gen-1",
      )?.requestId,
    ).toBe("req-1");
  });

  it("returns the latest assistant reply and prefers the working directory", () => {
    expect(
      latestAssistantReply({
        messages: [
          {
            id: "user-1",
            role: "user",
            text: "go",
            createdAt: "2026-07-20T12:00:00.000Z",
          },
          {
            id: "assistant-1",
            role: "assistant",
            text: "done",
            createdAt: "2026-07-20T12:01:00.000Z",
          },
        ] as never,
      }),
    ).toEqual({
      messageId: "assistant-1",
      text: "done",
      createdAt: "2026-07-20T12:01:00.000Z",
    });
    expect(
      resolveExternalMcpTaskCwd({
        workingDirectory: "/tmp/work",
        worktreePath: "/tmp/tree",
        workspaceRoot: "/tmp/project",
      }),
    ).toBe("/tmp/work");
  });
});
