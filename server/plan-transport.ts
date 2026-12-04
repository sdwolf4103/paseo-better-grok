import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { PlanReviewBridge, PlanDecision } from "./plan-review.js";

export const planPermissionPrefix = "grok-plan:";

const planParams = z.object({
  sessionId: z.string().min(1),
  toolCallId: z.string().min(1),
  planContent: z.string().refine((text) => text.trim().length > 0),
});
const selectedResult = z.object({
  outcome: z.object({ outcome: z.literal("selected"), optionId: z.string() }),
});
const cancelParams = z.object({ sessionId: z.string() });
const permissionParams = z.object({ toolCall: z.object({ toolCallId: z.string() }) });

/** Adapt only Grok's blocking Plan request; all other ACP traffic stays unchanged. */
export function adaptPlanRequests(
  source: AcpStream,
  close: () => Promise<void> = async () => {},
  bridge: PlanReviewBridge = { decisions: new Map() },
): AcpStream {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const pending = new Map<
    string | number,
    { sessionId: string; permissionId: string; cancelled: boolean; content: string }
  >();
  const requests = new Map<string | number, string | undefined>();
  const lateModeReplies = new Set<string>();
  const modeReplies = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  const leavePlanMode = async (sessionId: string, stored: { cancel?: () => void }) => {
    const id = `grok-plan-mode:${randomUUID()}`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = new Promise<void>((resolve, reject) => {
      modeReplies.set(id, { resolve, reject });
      stored.cancel = () => reject(new Error("Plan approval cancelled"));
      timer = setTimeout(() => reject(new Error("Grok mode change timed out")), 30_000);
    });
    try {
      await Promise.all([
        reply,
        writer.write({
          jsonrpc: "2.0",
          id,
          method: "session/set_mode",
          params: { sessionId, modeId: "default" },
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (modeReplies.delete(id)) lateModeReplies.add(id);
      delete stored.cancel;
    }
  };
  let closed = false;
  let closing: Promise<void> | undefined;
  const stop = () => {
    closed = true;
    for (const reply of modeReplies.values())
      reply.reject(new Error("Grok plan transport is closed"));
    modeReplies.clear();
    lateModeReplies.clear();
    for (const plan of pending.values()) {
      bridge.resolved?.(
        plan.permissionId,
        {
          outcome: "abandoned",
          feedback: bridge.decisions.get(plan.permissionId)?.decision.feedback,
        },
        true,
      );
      bridge.decisions.delete(plan.permissionId);
    }
    pending.clear();
    requests.clear();
    return (closing ??= close());
  };
  const abandoned = (id: string | number): AcpStreamMessage => ({
    jsonrpc: "2.0",
    id,
    result: { outcome: "abandoned" },
  });

  const recordRequest = (message: AcpStreamMessage) => {
    if ("method" in message && "id" in message && message.id !== null) {
      if (requests.has(message.id)) throw new Error("Duplicate Grok request ID");
      const permission =
        message.method === "session/request_permission"
          ? permissionParams.safeParse(message.params)
          : undefined;
      const permissionId = permission?.success ? permission.data.toolCall.toolCallId : undefined;
      if (permissionId && [...requests.values()].includes(permissionId)) {
        throw new Error("Duplicate Grok permission ID");
      }
      requests.set(message.id, permissionId);
    }
  };

  return {
    readable: new ReadableStream({
      async pull(controller) {
        try {
          for (;;) {
            if (closed) return;
            const next = await reader.read();
            if (closed) return;
            if (next.done) {
              await stop();
              controller.close();
              return;
            }
            const message = next.value;
            if (!("method" in message) && typeof message.id === "string") {
              const reply = modeReplies.get(message.id);
              if (reply) {
                modeReplies.delete(message.id);
                if ("result" in message && z.object({}).safeParse(message.result).success)
                  reply.resolve();
                else
                  reply.reject(new Error("Grok could not leave plan mode; approval was not sent"));
                continue;
              }
              if (lateModeReplies.delete(message.id)) continue;
            }
            recordRequest(message);
            if (
              !("method" in message) ||
              message.method !== "_x.ai/exit_plan_mode" ||
              !("id" in message)
            ) {
              controller.enqueue(message);
              return;
            }
            const parsed = planParams.safeParse(message.params);
            if (!parsed.success || message.id === null) {
              if (message.id !== null) requests.delete(message.id);
              await writer.write({
                jsonrpc: "2.0",
                id: message.id,
                error: {
                  code: -32602,
                  message: "Grok plan approval requires a non-empty plan and unique request ID",
                },
              });
              continue;
            }
            const { sessionId, planContent } = parsed.data;
            // Paseo keys permissions by toolCallId. A fresh ID also isolates stale cards.
            const toolCallId = `${planPermissionPrefix}${randomUUID()}`;
            requests.set(message.id, toolCallId);
            pending.set(message.id, {
              sessionId,
              permissionId: `permission:${toolCallId}`,
              cancelled: false,
              content: planContent,
            });
            controller.enqueue({
              jsonrpc: "2.0",
              id: message.id,
              method: "session/request_permission",
              params: {
                sessionId,
                toolCall: {
                  toolCallId,
                  title: "Review Grok plan",
                  kind: "other",
                  rawInput: { plan: planContent },
                },
                options: [
                  { optionId: "approve", name: "Approve", kind: "allow_once" },
                  { optionId: "abandon", name: "Abandon", kind: "reject_once" },
                ],
              },
            });
            return;
          }
        } catch (error) {
          if (!closed) controller.error(error);
          await stop();
        }
      },
      cancel: stop,
    }),
    writable: new WritableStream({
      async write(message) {
        if (closed) throw new Error("Grok plan transport is closed");
        if ("method" in message && message.method === "session/cancel") {
          const parsed = cancelParams.safeParse(message.params);
          if (parsed.success) {
            for (const [id, plan] of pending) {
              if (plan.sessionId === parsed.data.sessionId && !plan.cancelled) {
                plan.cancelled = true;
                bridge.decisions.delete(plan.permissionId);
                await writer.write(abandoned(id));
                bridge.resolved?.(plan.permissionId, { outcome: "abandoned" }, true);
              }
            }
          }
        }
        if (!("method" in message) && message.id !== null) {
          const plan = pending.get(message.id);
          if (!plan) requests.delete(message.id);
          if (plan) {
            const stored = bridge.decisions.get(plan.permissionId);
            if (plan.cancelled) {
              bridge.decisions.delete(plan.permissionId);
              pending.delete(message.id);
              requests.delete(message.id);
              return;
            }
            const selected =
              "result" in message ? selectedResult.safeParse(message.result) : undefined;
            const optionId = selected?.success ? selected.data.outcome.optionId : undefined;
            const matches =
              stored &&
              optionId === (stored.decision.outcome === "approved" ? "approve" : "abandon");
            let decision: PlanDecision = matches
              ? stored.decision
              : optionId === "approve" && !stored
                ? { outcome: "approved" }
                : { outcome: "abandoned" };
            let failure: string | undefined;
            if (decision.outcome === "approved" && decision.feedback && stored) {
              try {
                // Grok 1.0.97 only delivers feedback on cancelled. Leave plan mode while
                // exit_plan_mode is still blocked, then send explicit approval with comments.
                await leavePlanMode(plan.sessionId, stored);
              } catch (error) {
                failure = error instanceof Error ? error.message : "Grok mode change failed";
              }
              if (closed) return;
              if (failure || bridge.decisions.get(plan.permissionId) !== stored) {
                decision = { outcome: "abandoned", feedback: decision.feedback };
              }
            }
            const cancelled =
              plan.cancelled || (stored && bridge.decisions.get(plan.permissionId) !== stored);
            if (stored) stored.consumed = true;
            const result =
              decision.outcome === "approved" && decision.feedback
                ? {
                    outcome: "cancelled",
                    feedback: `The user APPROVES the following reviewed plan with comments. Implement this plan now, applying all comments below. This approval covers this plan and these comments only.\n\nReviewed plan:\n${plan.content}\n\n${decision.feedback}`,
                  }
                : decision;
            try {
              await writer.write({ jsonrpc: "2.0", id: message.id, result });
              bridge.resolved?.(plan.permissionId, decision, Boolean(cancelled), failure);
            } catch (error) {
              bridge.resolved?.(
                plan.permissionId,
                { outcome: "abandoned", feedback: decision.feedback },
                Boolean(cancelled),
                "Grok could not receive the plan decision. Your comments are retained.",
              );
              throw error;
            } finally {
              pending.delete(message.id);
              requests.delete(message.id);
              bridge.decisions.delete(plan.permissionId);
            }
            return;
          }
        }
        await writer.write(message);
      },
      close: stop,
      abort: stop,
    }),
  };
}
