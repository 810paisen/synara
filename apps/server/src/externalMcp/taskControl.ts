import type {
  OrchestrationPendingInteraction,
  OrchestrationThread,
  OrchestrationThreadActivity,
  OrchestrationThreadShell,
  ProviderApprovalDecision,
} from "@synara/contracts";

import { deriveAgentThreadStatus, type AgentThreadStatus } from "../agentGateway/threadSummary.ts";

export const EXTERNAL_MCP_TASK_STATUSES = [
  "running",
  "waiting_for_approval",
  "done",
  "failed",
] as const;
export type ExternalMcpListedTaskStatus = (typeof EXTERNAL_MCP_TASK_STATUSES)[number];

export const EXTERNAL_MCP_LIST_TASKS_DEFAULT_LIMIT = 50;
export const EXTERNAL_MCP_LIST_TASKS_MAX_LIMIT = 200;

const OPEN_APPROVAL_STATUSES = new Set(["pending", "retryable"]);

export function mapExternalMcpTaskStatus(
  thread: Pick<
    OrchestrationThreadShell,
    "session" | "latestTurn" | "hasPendingApprovals" | "hasPendingUserInput"
  >,
): ExternalMcpListedTaskStatus {
  const derived = deriveAgentThreadStatus(thread);
  return mapDerivedAgentThreadStatus(derived);
}

export function mapDerivedAgentThreadStatus(
  status: AgentThreadStatus,
): ExternalMcpListedTaskStatus {
  if (status === "waiting-for-approval" || status === "waiting-for-user-input") {
    return "waiting_for_approval";
  }
  if (status === "working") return "running";
  if (status === "error" || status === "interrupted") return "failed";
  return "done";
}

export function mapExternalMcpApprovalDecision(
  decision: "approve" | "deny" | ProviderApprovalDecision,
): ProviderApprovalDecision {
  if (decision === "approve") return "accept";
  if (decision === "deny") return "decline";
  return decision;
}

function payloadRecord(payload: unknown): Record<string, unknown> | null {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : null;
}

function stringField(payload: Record<string, unknown> | null, key: string): string | null {
  const value = payload?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function matchingApprovalActivity(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
  requestId: string,
): OrchestrationThreadActivity | undefined {
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index]!;
    if (activity.kind !== "approval.requested") continue;
    const payload = payloadRecord(activity.payload);
    if (stringField(payload, "requestId") === requestId) return activity;
  }
  return undefined;
}

export interface ExternalMcpPendingApproval {
  readonly requestId: string;
  readonly status: OrchestrationPendingInteraction["status"];
  readonly lifecycleGeneration: string | null;
  readonly turnId: string | null;
  readonly createdAt: string;
  readonly summary: string;
  readonly detail: string | null;
  readonly requestKind: string | null;
  readonly requestType: string | null;
}

export function summarizeExternalMcpPendingApprovals(
  thread: Pick<OrchestrationThread, "pendingInteractions" | "activities">,
): ReadonlyArray<ExternalMcpPendingApproval> {
  return (thread.pendingInteractions ?? [])
    .filter(
      (interaction) =>
        interaction.interactionKind === "approval" &&
        OPEN_APPROVAL_STATUSES.has(interaction.status),
    )
    .map((interaction) => {
      const activity = matchingApprovalActivity(thread.activities, interaction.requestId);
      const payload = payloadRecord(activity?.payload);
      return {
        requestId: interaction.requestId,
        status: interaction.status,
        lifecycleGeneration: interaction.lifecycleGeneration,
        turnId: interaction.turnId,
        createdAt: interaction.createdAt,
        summary: activity?.summary ?? "Approval requested",
        detail: stringField(payload, "detail"),
        requestKind: stringField(payload, "requestKind"),
        requestType: stringField(payload, "requestType"),
      };
    });
}

export function latestAssistantReply(
  thread: Pick<OrchestrationThread, "messages">,
): { readonly messageId: string; readonly text: string; readonly createdAt: string } | null {
  const message = thread.messages.findLast((entry) => entry.role === "assistant");
  return message
    ? { messageId: message.id, text: message.text, createdAt: message.createdAt }
    : null;
}

export function resolveExternalMcpTaskCwd(input: {
  readonly workingDirectory?: string | null | undefined;
  readonly worktreePath?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
}): string | null {
  return input.workingDirectory ?? input.worktreePath ?? input.workspaceRoot ?? null;
}

export function findOpenApproval(
  thread: Pick<OrchestrationThread, "pendingInteractions">,
  requestId: string,
  lifecycleGeneration?: string,
): OrchestrationPendingInteraction | undefined {
  return (thread.pendingInteractions ?? []).find((interaction) => {
    if (interaction.interactionKind !== "approval") return false;
    if (interaction.requestId !== requestId) return false;
    if (!OPEN_APPROVAL_STATUSES.has(interaction.status)) return false;
    if (
      lifecycleGeneration !== undefined &&
      interaction.lifecycleGeneration !== null &&
      interaction.lifecycleGeneration !== lifecycleGeneration
    ) {
      return false;
    }
    return true;
  });
}
