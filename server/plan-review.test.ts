import { describe, expect, it, vi } from "vitest";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { adaptPlanRequests } from "./plan-transport.js";
import { planDecision, withPlanReviews } from "./plan-review.js";
import type { PlanReviewBridge } from "./plan-review.js";

const plan = "# Title\n\n- Preserve  whitespace  ";
const permissionId = "permission:grok-plan:test";

function response(
  selectedActionId: string | undefined,
  updatedInput?: Extract<ProviderPermissionResponse, { behavior: "allow" }>["updatedInput"],
) {
  return { behavior: "allow" as const, selectedActionId, updatedInput };
}

function connectionHarness() {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sent: ProviderInput[] = [];
  const connection: ProviderConnection = {
    version: 1,
    capabilities: [],
    async send(input) {
      sent.push(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {},
  };
  return {
    connection,
    sent,
    emit(event: ProviderEvent) {
      for (const listener of listeners) listener(event);
    },
  };
}

const permissionEvent: ProviderEvent = {
  type: "session.permission",
  sessionId: "session-1",
  request: {
    id: permissionId,
    name: "exit_plan_mode",
    kind: "other",
    title: "Review Grok plan",
    input: { plan },
    actions: [{ id: "approve", label: "Approve", behavior: "allow" }],
  },
};

function permissionInput(
  permission = permissionId,
  session = "session-1",
  input = response("approve"),
) {
  return {
    type: "session.permission" as const,
    sessionId: session,
    permissionId: permission,
    response: input,
  };
}

describe("Grok plan review decisions", () => {
  it("preserves source whitespace and combines whole-plan and line feedback", () => {
    expect(
      planDecision(
        plan,
        response("request_changes", {
          comment: "  Please revise.  ",
          lineComments: [{ line: 3, body: "  Keep this exact spacing.  " }],
        }),
      ),
    ).toEqual({
      outcome: "cancelled",
      feedback:
        "Whole-plan comment:\nPlease revise.\n\nLine comments (Markdown source line numbers):\nLine 3: - Preserve  whitespace  \nKeep this exact spacing.",
    });
  });

  it("allows approval without comments", () => {
    expect(planDecision(plan, response("approve"))).toEqual({ outcome: "approved" });
  });

  it("includes comments on approval and rejects malformed line comments", () => {
    expect(
      planDecision(
        plan,
        response("approve", {
          comment: "Apply this",
          lineComments: [{ line: 3, body: "Keep spacing" }],
        }),
      ),
    ).toEqual({
      outcome: "approved",
      feedback:
        "Whole-plan comment:\nApply this\n\nLine comments (Markdown source line numbers):\nLine 3: - Preserve  whitespace  \nKeep spacing",
    });
    expect(() =>
      planDecision(
        plan,
        response("request_changes", { lineComments: [{ line: 4, body: "Outside" }] }),
      ),
    ).toThrow("outside this plan");
    expect(() =>
      planDecision(
        plan,
        response("request_changes", { lineComments: [{ line: 0, body: "Invalid" }] }),
      ),
    ).toThrow();
  });

  it("captures reduced ACP actions and resolves only after the bridge callback", async () => {
    const h = connectionHarness();
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const wrapped = withPlanReviews(h.connection, bridge);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    h.emit(permissionEvent);

    await wrapped.send(
      permissionInput(
        permissionId,
        "session-1",
        response("request_changes", { comment: "Revise" }),
      ),
    );
    expect(h.sent).toEqual([
      expect.objectContaining({
        response: { behavior: "deny", selectedActionId: "abandon" },
      }),
    ]);
    expect(bridge.decisions.get(permissionId)).toEqual({
      decision: { outcome: "cancelled", feedback: "Whole-plan comment:\nRevise" },
      consumed: false,
    });
    expect(events.filter((event) => event.type === "timeline.item").at(-1)).toMatchObject({
      type: "timeline.item",
      item: { data: { status: "pending" } },
    });

    bridge.resolved?.(permissionId, bridge.decisions.get(permissionId)!.decision);
    expect(events.filter((event) => event.type === "timeline.item").at(-1)).toMatchObject({
      type: "timeline.item",
      item: { data: { status: "changes_requested", feedback: "Whole-plan comment:\nRevise" } },
    });
  });

  it("rejects stale, wrong-session, and duplicate permission sends", async () => {
    const h = connectionHarness();
    const wrapped = withPlanReviews(h.connection, { decisions: new Map() });
    await expect(wrapped.send(permissionInput("permission:grok-plan:stale"))).rejects.toThrow(
      "no longer pending",
    );
    h.emit(permissionEvent);
    await expect(wrapped.send(permissionInput(permissionId, "session-2"))).rejects.toThrow(
      "different session",
    );
    await wrapped.send(permissionInput());
    await expect(wrapped.send(permissionInput())).rejects.toThrow("no longer pending");
  });

  it("does not publish resolution from permission_resolved before the bridge callback", async () => {
    const h = connectionHarness();
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const wrapped = withPlanReviews(h.connection, bridge);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    h.emit(permissionEvent);
    await wrapped.send(
      permissionInput(
        permissionId,
        "session-1",
        response("request_changes", { comment: "Revise" }),
      ),
    );
    h.emit({ type: "session.permission_resolved", sessionId: "session-1", permissionId });
    expect(events.filter((event) => event.type === "timeline.item").at(-1)).toMatchObject({
      type: "timeline.item",
      item: { data: { status: "pending" } },
    });
  });
  it("requires feedback for revisions and permits abandonment with invalid drafts", () => {
    expect(() => planDecision(plan, response("request_changes"))).toThrow("Add a comment");
    expect(planDecision(plan, { behavior: "deny", message: "Abandon" })).toEqual({
      outcome: "abandoned",
    });
  });

  it("Stop aborts a waiting commented approval and retains its feedback", async () => {
    const h = connectionHarness();
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const wrapped = withPlanReviews(h.connection, bridge);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    h.emit(permissionEvent);
    await wrapped.send(
      permissionInput(permissionId, "session-1", response("approve", { comment: "Keep this" })),
    );
    const cancel = vi.fn();
    bridge.decisions.get(permissionId)!.cancel = cancel;
    await wrapped.send({ type: "session.interrupt", requestId: "stop", sessionId: "session-1" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(bridge.decisions.get(permissionId)?.decision).toEqual({
      outcome: "abandoned",
      feedback: "Whole-plan comment:\nKeep this",
    });
    expect(events.at(-1)).toMatchObject({
      type: "timeline.item",
      item: { data: { status: "cancelled", feedback: "Whole-plan comment:\nKeep this" } },
    });
  });

  it("shows delivery failure with the submitted comments", async () => {
    const h = connectionHarness();
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const wrapped = withPlanReviews(h.connection, bridge);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    h.emit(permissionEvent);
    await wrapped.send(
      permissionInput(permissionId, "session-1", response("approve", { comment: "Keep this" })),
    );
    bridge.resolved?.(
      permissionId,
      { outcome: "abandoned", feedback: "Whole-plan comment:\nKeep this" },
      false,
      "Mode rejected",
    );
    expect(events.at(-1)).toMatchObject({
      type: "timeline.item",
      item: {
        data: {
          status: "failed",
          feedback: "Whole-plan comment:\nKeep this",
          error: "Mode rejected",
        },
      },
    });
  });

  it.each(["session.closed", "session.runtime_failed"] as const)(
    "invalidates a queued approval on %s",
    async (type) => {
      const h = connectionHarness();
      const bridge: PlanReviewBridge = { decisions: new Map() };
      const wrapped = withPlanReviews(h.connection, bridge);
      const events: ProviderEvent[] = [];
      wrapped.onEvent((event) => events.push(event));
      h.emit(permissionEvent);
      await wrapped.send(permissionInput());
      if (type === "session.closed") h.emit({ type, sessionId: "session-1" });
      else h.emit({ type, sessionId: "session-1", error: { message: "Runtime stopped" } });
      expect(bridge.decisions.get(permissionId)?.decision).toEqual({ outcome: "abandoned" });
      expect(events.filter((event) => event.type === "timeline.item").at(-1)).toMatchObject({
        item: { data: { status: "cancelled" } },
      });
      await expect(wrapped.send(permissionInput())).rejects.toThrow("no longer pending");
    },
  );

  it.each(["request_changes", "approve"])(
    "round-trips both comment scopes through the real public ACP provider: %s",
    async (action) => {
      const replies: AcpStreamMessage[] = [];
      const bridge: PlanReviewBridge = { decisions: new Map() };
      const connector = () => {
        let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
        let promptId: string | number | null = null;
        const source = {
          readable: new ReadableStream<AcpStreamMessage>({
            start(controller) {
              incoming = controller;
            },
          }),
          writable: new WritableStream<AcpStreamMessage>({
            write(message) {
              if ("method" in message && "id" in message) {
                if (message.method === "session/prompt") {
                  promptId = message.id;
                  incoming.enqueue({
                    jsonrpc: "2.0",
                    id: "native-plan",
                    method: "_x.ai/exit_plan_mode",
                    params: {
                      sessionId: "native-session",
                      toolCallId: "native-tool",
                      planContent: plan,
                    },
                  });
                } else {
                  incoming.enqueue({
                    jsonrpc: "2.0",
                    id: message.id,
                    result:
                      message.method === "initialize"
                        ? { protocolVersion: 1, agentCapabilities: {} }
                        : { sessionId: "native-session" },
                  });
                }
              } else if ("id" in message && message.id === "native-plan") {
                replies.push(message);
                incoming.enqueue({
                  jsonrpc: "2.0",
                  id: promptId,
                  result: { stopReason: "end_turn" },
                });
              }
            },
          }),
        };
        return adaptPlanRequests(source, async () => {}, bridge);
      };
      const provider = runAcpProvider({ id: "grok-plan-approval", label: "Grok", connector });
      const connection = withPlanReviews(
        await provider.connect({
          versions: [1],
          capabilities: ["prompt.message", "permission", "timeline.plugin"],
        }),
        bridge,
      );
      const events: ProviderEvent[] = [];
      connection.onEvent((event) => events.push(event));
      try {
        await connection.send({
          type: "session.open",
          requestId: "open",
          sessionId: "boundary-session",
          history: "skip",
          config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: false },
        });
        await expect
          .poll(() =>
            events.find(
              (event) => event.type === "session.opened" || event.type === "request.failed",
            ),
          )
          .toMatchObject({ type: "session.opened" });
        await connection.send({
          type: "session.prompt",
          sessionId: "boundary-session",
          prompt: {
            clientMessageId: "prompt",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Plan" }] },
          },
        });
        await expect
          .poll(() =>
            events.some((event) => event.type === "timeline.item" && event.item.type === "plugin"),
          )
          .toBe(true);
        const permission = events.find((event) => event.type === "session.permission");
        if (!permission || permission.type !== "session.permission")
          throw new Error("Plan permission was not emitted");
        expect(permission.request.id).toMatch(/^permission:grok-plan:/);
        await connection.send({
          type: "session.permission",
          sessionId: "boundary-session",
          permissionId: permission.request.id,
          response: response(action, {
            comment: "Whole feedback",
            lineComments: [{ line: 3, body: "Line feedback" }],
          }),
        });
        await expect.poll(() => replies.length).toBe(1);
        expect(replies[0]).toMatchObject({ result: { outcome: "cancelled" } });
        const feedback = (replies[0] as { result: { feedback: string } }).result.feedback;
        expect(feedback).toContain("Whole-plan comment:\nWhole feedback");
        expect(feedback).toContain("Line 3: - Preserve  whitespace  \nLine feedback");
        if (action === "approve") {
          expect(feedback).toContain("The user APPROVES");
          expect(feedback).toContain(plan);
        }
        await expect
          .poll(() =>
            events.some(
              (event) =>
                event.type === "timeline.item" &&
                event.item.type === "plugin" &&
                (event.item.data as { status: string }).status ===
                  (action === "approve" ? "approved" : "changes_requested"),
            ),
          )
          .toBe(true);
        await expect
          .poll(() => events.some((event) => event.type === "session.prompt_result"))
          .toBe(true);
      } finally {
        await connection.close();
      }
    },
  );
});
