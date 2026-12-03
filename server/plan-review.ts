import { z } from "zod";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";

export type PlanDecision = { outcome: "approved" | "cancelled" | "abandoned"; feedback?: string };
export interface PlanReviewBridge {
  decisions: Map<string, { decision: PlanDecision; consumed: boolean; cancel?: () => void }>;
  resolved?: (
    permissionId: string,
    decision: PlanDecision,
    cancelled?: boolean,
    error?: string,
  ) => void;
}

const commentInput = z.object({
  comment: z.string().default(""),
  lineComments: z
    .array(z.object({ line: z.number().int().positive(), body: z.string().trim().min(1) }))
    .default([]),
});

export function planDecision(plan: string, response: ProviderPermissionResponse): PlanDecision {
  if (response.behavior === "deny") return { outcome: "abandoned" };
  if (
    response.selectedActionId &&
    !["approve", "request_changes"].includes(response.selectedActionId)
  ) {
    throw new Error("Unknown plan decision");
  }
  const input = commentInput.parse(response.updatedInput ?? {});
  const lines = plan.split("\n");
  if (input.lineComments.some(({ line }) => line > lines.length))
    throw new Error("A comment refers to a line outside this plan");
  const parts: string[] = [];
  if (input.comment.trim()) parts.push(`Whole-plan comment:\n${input.comment.trim()}`);
  if (input.lineComments.length) {
    parts.push(
      `Line comments (Markdown source line numbers):\n${input.lineComments.map(({ line, body }) => `Line ${line}: ${lines[line - 1]}\n${body}`).join("\n\n")}`,
    );
  }
  const feedback = parts.join("\n\n");
  if (response.selectedActionId === "request_changes") {
    if (!feedback) throw new Error("Add a comment before requesting changes");
    return { outcome: "cancelled", feedback };
  }
  return { outcome: "approved", ...(feedback ? { feedback } : {}) };
}

/** Capture comment fields before ACP reduces a permission response to an option ID. */
export function withPlanReviews(
  connection: ProviderConnection,
  bridge: PlanReviewBridge,
): ProviderConnection {
  const plans = new Map<
    string,
    { sessionId: string; plan: string; cancelled: boolean; submitting: boolean }
  >();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const publish = (
    permissionId: string,
    status: "pending" | "approved" | "changes_requested" | "abandoned" | "cancelled" | "failed",
    feedback?: string,
    error?: string,
  ) => {
    const plan = plans.get(permissionId);
    if (!plan) return;
    emit({
      type: "timeline.item",
      sessionId: plan.sessionId,
      item: {
        type: "plugin",
        id: permissionId,
        pluginId: "grok-plan-approval",
        kind: "plan-review",
        version: 1,
        data: {
          permissionId,
          plan: plan.plan,
          status,
          ...(feedback ? { feedback } : {}),
          ...(error ? { error } : {}),
        },
      },
    });
  };
  bridge.resolved = (id, decision, cancelled, error) => {
    const plan = plans.get(id);
    if (!plan) return;
    publish(
      id,
      cancelled || plan.cancelled
        ? "cancelled"
        : error
          ? "failed"
          : decision.outcome === "approved"
            ? "approved"
            : decision.outcome === "cancelled"
              ? "changes_requested"
              : "abandoned",
      decision.feedback,
      error,
    );
    plans.delete(id);
    bridge.decisions.delete(id);
  };
  const cancelSession = (sessionId: string) => {
    for (const [id, plan] of plans) {
      if (plan.sessionId !== sessionId || bridge.decisions.get(id)?.consumed) continue;
      plan.cancelled = true;
      // An already queued ACP approval must see abandonment when it reaches the transport.
      const queued = bridge.decisions.get(id);
      bridge.decisions.set(id, {
        decision: {
          outcome: "abandoned",
          ...(queued?.decision.feedback ? { feedback: queued.decision.feedback } : {}),
        },
        consumed: false,
      });
      queued?.cancel?.();
      publish(id, "cancelled", queued?.decision.feedback);
    }
  };
  const unsubscribe = connection.onEvent((event) => {
    if (
      event.type === "session.permission" &&
      event.request.id.startsWith("permission:grok-plan:") &&
      typeof event.request.input?.plan === "string"
    ) {
      plans.set(event.request.id, {
        sessionId: event.sessionId,
        plan: event.request.input.plan,
        cancelled: false,
        submitting: false,
      });
      publish(event.request.id, "pending");
      emit({
        ...event,
        request: {
          ...event.request,
          kind: "other",
          title: "Plan quick actions",
          input: {},
          detail: {
            type: "plain_text",
            text: "Use the Plan review card above to approve with whole-plan or line comments, or request changes.",
          },
          actions: [
            { id: "approve", label: "Approve without comments", behavior: "allow" },
            { id: "abandon", label: "Abandon", behavior: "deny" },
          ],
        },
      });
      return;
    }
    if (event.type === "session.opened") {
      emit({ ...event, capabilities: [...event.capabilities, "timeline.plugin"] });
      return;
    }
    if (event.type === "session.closed" || event.type === "session.runtime_failed")
      cancelSession(event.sessionId);
    emit(event);
  });
  return {
    version: connection.version,
    capabilities: [...connection.capabilities, "timeline.plugin"],
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async send(input) {
      if (
        input.type === "session.permission" &&
        input.permissionId.startsWith("permission:grok-plan:")
      ) {
        const plan = plans.get(input.permissionId);
        if (!plan || plan.cancelled || plan.submitting)
          throw new Error("This plan review is no longer pending");
        if (plan.sessionId !== input.sessionId)
          throw new Error("Plan belongs to a different session");
        const decision = planDecision(plan.plan, input.response);
        plan.submitting = true;
        bridge.decisions.set(input.permissionId, { decision, consumed: false });
        // The transport restores comments after ACP reduces the response to an option ID.
        const response: ProviderPermissionResponse =
          decision.outcome === "approved"
            ? { behavior: "allow", selectedActionId: "approve" }
            : { behavior: "deny", selectedActionId: "abandon" };
        try {
          await connection.send({ ...input, response });
        } catch (error) {
          plan.submitting = false;
          bridge.decisions.delete(input.permissionId);
          throw error;
        }
        return;
      }
      if (input.type === "session.interrupt" || input.type === "session.close")
        cancelSession(input.sessionId);
      await connection.send(input);
    },
    async close() {
      for (const plan of plans.values()) cancelSession(plan.sessionId);
      for (const [id] of plans)
        bridge.resolved?.(id, bridge.decisions.get(id)?.decision ?? { outcome: "abandoned" }, true);
      unsubscribe();
      listeners.clear();
      await connection.close();
    },
  };
}
