import { describe, expect, it, vi } from "vitest";
import type { AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import { adaptPlanRequests } from "./plan-transport.js";
import type { PlanReviewBridge } from "./plan-review.js";

function harness(
  bridge: PlanReviewBridge = { decisions: new Map() },
  failWrite: boolean | ((message: AcpStreamMessage) => boolean) = false,
) {
  let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
  const sent: AcpStreamMessage[] = [];
  const stream = adaptPlanRequests(
    {
      readable: new ReadableStream({
        start(controller) {
          incoming = controller;
        },
      }),
      writable: new WritableStream({
        write(message) {
          if (typeof failWrite === "function" ? failWrite(message) : failWrite)
            throw new Error("native write failed");
          sent.push(message);
        },
      }),
    },
    async () => {},
    bridge,
  );
  return {
    incoming,
    sent,
    reader: stream.readable.getReader(),
    writer: stream.writable.getWriter(),
  };
}

const request: AcpStreamMessage = {
  jsonrpc: "2.0",
  id: "plan-1",
  method: "_x.ai/exit_plan_mode",
  params: { sessionId: "session-1", toolCallId: "tool-1", planContent: "# Plan\n\nShow approval." },
};

describe("Grok plan approval transport", () => {
  it("shows the plan and waits for explicit Approve before replying to Grok", async () => {
    const h = harness();
    h.incoming.enqueue(request);
    expect((await h.reader.read()).value).toEqual({
      jsonrpc: "2.0",
      id: "plan-1",
      method: "session/request_permission",
      params: {
        sessionId: "session-1",
        toolCall: {
          toolCallId: expect.stringMatching(/^grok-plan:/),
          title: "Review Grok plan",
          kind: "other",
          rawInput: { plan: "# Plan\n\nShow approval." },
        },
        options: [
          { optionId: "approve", name: "Approve", kind: "allow_once" },
          { optionId: "abandon", name: "Abandon", kind: "reject_once" },
        ],
      },
    });
    expect(h.sent).toEqual([]);
    await h.writer.write({
      jsonrpc: "2.0",
      id: "plan-1",
      result: { outcome: { outcome: "selected", optionId: "approve" } },
    });
    expect(h.sent).toEqual([{ jsonrpc: "2.0", id: "plan-1", result: { outcome: "approved" } }]);
  });

  it.each([
    { outcome: { outcome: "selected", optionId: "abandon" } },
    { outcome: { outcome: "cancelled" } },
    { outcome: { outcome: "selected", optionId: "unknown" } },
    {},
  ])("abandons safely for a non-approval response: %j", async (result) => {
    const h = harness();
    h.incoming.enqueue(request);
    await h.reader.read();
    await h.writer.write({ jsonrpc: "2.0", id: "plan-1", result });
    expect(h.sent).toEqual([{ jsonrpc: "2.0", id: "plan-1", result: { outcome: "abandoned" } }]);
  });

  it("restores a captured decision only when the selected ACP action matches", async () => {
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const resolved = vi.fn();
    bridge.resolved = resolved;
    const h = harness(bridge);
    h.incoming.enqueue(request);
    const permission = (await h.reader.read()).value;
    const permissionId =
      permission && "params" in permission
        ? `permission:${(permission.params as { toolCall: { toolCallId: string } }).toolCall.toolCallId}`
        : "";
    bridge.decisions.set(permissionId, {
      decision: { outcome: "cancelled", feedback: "Please revise" },
      consumed: false,
    });
    await h.writer.write({
      jsonrpc: "2.0",
      id: "plan-1",
      result: { outcome: { outcome: "selected", optionId: "abandon" } },
    });
    expect(h.sent).toEqual([
      { jsonrpc: "2.0", id: "plan-1", result: { outcome: "cancelled", feedback: "Please revise" } },
    ]);
    expect(resolved).toHaveBeenCalledWith(
      permissionId,
      {
        outcome: "cancelled",
        feedback: "Please revise",
      },
      false,
      undefined,
    );
  });

  it.each([
    { result: { outcome: { outcome: "selected", optionId: "approve" } } },
    { result: { outcome: { outcome: "selected", optionId: "unknown" } } },
    { result: { outcome: { outcome: "selected", optionId: 7 } } },
    { result: { outcome: { outcome: "selected", optionId: "approve", extra: true } } },
  ])("abandons on mismatched or malformed stored decisions: %j", async ({ result }) => {
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const h = harness(bridge);
    h.incoming.enqueue(request);
    const permission = (await h.reader.read()).value;
    const permissionId =
      permission && "params" in permission
        ? `permission:${(permission.params as { toolCall: { toolCallId: string } }).toolCall.toolCallId}`
        : "";
    bridge.decisions.set(permissionId, {
      decision: { outcome: "cancelled", feedback: "Please revise" },
      consumed: false,
    });
    await h.writer.write({ jsonrpc: "2.0", id: "plan-1", result } as AcpStreamMessage);
    expect(h.sent).toEqual([{ jsonrpc: "2.0", id: "plan-1", result: { outcome: "abandoned" } }]);
  });

  it("abandons a queued Stop decision and cannot approve it with a late selection", async () => {
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const resolved = vi.fn();
    bridge.resolved = resolved;
    const h = harness(bridge);
    h.incoming.enqueue(request);
    const permission = (await h.reader.read()).value;
    const permissionId =
      permission && "params" in permission
        ? `permission:${(permission.params as { toolCall: { toolCallId: string } }).toolCall.toolCallId}`
        : "";
    bridge.decisions.set(permissionId, { decision: { outcome: "approved" }, consumed: false });
    const cancel: AcpStreamMessage = {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "session-1" },
    };
    await h.writer.write(cancel);
    await h.writer.write({
      jsonrpc: "2.0",
      id: "plan-1",
      result: { outcome: { outcome: "selected", optionId: "approve" } },
    });
    expect(h.sent).toEqual([
      { jsonrpc: "2.0", id: "plan-1", result: { outcome: "abandoned" } },
      cancel,
    ]);
    expect(resolved).toHaveBeenCalledWith(permissionId, { outcome: "abandoned" }, true);
    expect(bridge.decisions.has(permissionId)).toBe(false);
  });

  it("reports abandonment when the native writer fails", async () => {
    const bridge: PlanReviewBridge = { decisions: new Map() };
    const resolved = vi.fn();
    bridge.resolved = resolved;
    const h = harness(bridge, true);
    h.incoming.enqueue(request);
    const permission = (await h.reader.read()).value;
    const permissionId =
      permission && "params" in permission
        ? `permission:${(permission.params as { toolCall: { toolCallId: string } }).toolCall.toolCallId}`
        : "";
    bridge.decisions.set(permissionId, { decision: { outcome: "approved" }, consumed: false });
    await expect(
      h.writer.write({
        jsonrpc: "2.0",
        id: "plan-1",
        result: { outcome: { outcome: "selected", optionId: "approve" } },
      }),
    ).rejects.toThrow("native write failed");
    expect(resolved).toHaveBeenCalledWith(
      permissionId,
      { outcome: "abandoned", feedback: undefined },
      false,
      expect.stringContaining("could not receive"),
    );
    expect(bridge.decisions.has(permissionId)).toBe(false);
  });

  it("abandons on Stop and consumes a late Approve response", async () => {
    const h = harness();
    h.incoming.enqueue(request);
    await h.reader.read();
    const cancel: AcpStreamMessage = {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "session-1" },
    };
    await h.writer.write(cancel);
    await h.writer.write({
      jsonrpc: "2.0",
      id: "plan-1",
      result: { outcome: { outcome: "selected", optionId: "approve" } },
    });
    expect(h.sent).toEqual([
      { jsonrpc: "2.0", id: "plan-1", result: { outcome: "abandoned" } },
      cancel,
    ]);
  });

  it.each([null, "", "   ", 42])(
    "rejects an unusable plan (%j) while keeping ordinary traffic flowing",
    async (planContent) => {
      const h = harness();
      h.incoming.enqueue({
        ...request,
        params: { sessionId: "session-1", toolCallId: "tool-1", planContent },
      });
      const update: AcpStreamMessage = {
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "session-1" },
      };
      h.incoming.enqueue(update);
      expect((await h.reader.read()).value).toEqual(update);
      expect(h.sent).toEqual([
        {
          jsonrpc: "2.0",
          id: "plan-1",
          error: {
            code: -32602,
            message: "Grok plan approval requires a non-empty plan and unique request ID",
          },
        },
      ]);
    },
  );

  it("closes on an ambiguous request ID and prevents later approval", async () => {
    const h = harness();
    h.incoming.enqueue(request);
    await h.reader.read();
    h.incoming.enqueue(request);
    await expect(h.reader.read()).rejects.toThrow("Duplicate Grok request ID");
    await expect(
      h.writer.write({
        jsonrpc: "2.0",
        id: "plan-1",
        result: { outcome: { outcome: "selected", optionId: "approve" } },
      }),
    ).rejects.toThrow("closed");
    expect(h.sent).toEqual([]);
  });

  it("uses separate permission IDs for plans sharing a native toolCallId", async () => {
    const h = harness();
    h.incoming.enqueue(request);
    const first = (await h.reader.read()).value;
    h.incoming.enqueue({ ...request, id: "plan-2" });
    const second = (await h.reader.read()).value;
    expect(first).toMatchObject({
      method: "session/request_permission",
      params: { toolCall: { toolCallId: expect.stringMatching(/^grok-plan:/) } },
    });
    expect(second).toMatchObject({
      method: "session/request_permission",
      params: { toolCall: { toolCallId: expect.stringMatching(/^grok-plan:/) } },
    });
    expect(first && "params" in first && first.params).not.toEqual(
      second && "params" in second && second.params,
    );
  });

  it("closes if an ordinary permission collides with a pending plan card", async () => {
    const h = harness();
    h.incoming.enqueue(request);
    const plan = (await h.reader.read()).value;
    const params = plan && "params" in plan ? plan.params : undefined;
    h.incoming.enqueue({
      jsonrpc: "2.0",
      id: "ordinary",
      method: "session/request_permission",
      params,
    });
    await expect(h.reader.read()).rejects.toThrow("Duplicate Grok permission ID");
    expect(h.sent).toEqual([]);
  });

  it("retains comments and reports failure if final delivery fails after mode acknowledgment", async () => {
    const bridge: PlanReviewBridge = { decisions: new Map(), resolved: vi.fn() };
    const h = harness(bridge, (message) => "result" in message);
    h.incoming.enqueue(request);
    const permission = (await h.reader.read()).value as {
      params: { toolCall: { toolCallId: string } };
    };
    const id = `permission:${permission.params.toolCall.toolCallId}`;
    bridge.decisions.set(id, {
      decision: { outcome: "approved", feedback: "Keep both comments" },
      consumed: false,
    });
    const writing = h.writer.write({
      jsonrpc: "2.0",
      id: "plan-1",
      result: { outcome: { outcome: "selected", optionId: "approve" } },
    });
    const rejected = expect(writing).rejects.toThrow("native write failed");
    for (let i = 0; i < 10 && !h.sent.length; i++) await Promise.resolve();
    h.incoming.enqueue({ jsonrpc: "2.0", id: (h.sent[0] as { id: string }).id, result: {} });
    h.incoming.enqueue({ jsonrpc: "2.0", method: "session/update", params: {} });
    await h.reader.read();
    await rejected;
    expect(bridge.resolved).toHaveBeenCalledExactlyOnceWith(
      id,
      { outcome: "abandoned", feedback: "Keep both comments" },
      false,
      expect.stringContaining("could not receive"),
    );
    expect(bridge.decisions.size).toBe(0);
  });

  async function approvalWithComments() {
    const bridge: PlanReviewBridge = { decisions: new Map(), resolved: vi.fn() };
    const h = harness(bridge);
    h.incoming.enqueue(request);
    const permission = (await h.reader.read()).value as {
      params: { toolCall: { toolCallId: string } };
    };
    const permissionId = `permission:${permission.params.toolCall.toolCallId}`;
    const stored = {
      decision: { outcome: "approved" as const, feedback: "Whole and line feedback" },
      consumed: false,
      cancel: undefined as (() => void) | undefined,
    };
    bridge.decisions.set(permissionId, stored);
    const writing = h.writer.write({
      jsonrpc: "2.0",
      id: "plan-1",
      result: { outcome: { outcome: "selected", optionId: "approve" } },
    });
    for (let i = 0; i < 10 && !h.sent.length; i++) await Promise.resolve();
    expect(h.sent).toHaveLength(1);
    const mode = h.sent[0] as { id: string };
    return { ...h, bridge, permissionId, stored, writing, mode };
  }

  it("waits for the mode acknowledgment before delivering explicit approval and the reviewed snapshot", async () => {
    const h = await approvalWithComments();
    expect(h.sent[0]).toMatchObject({
      method: "session/set_mode",
      params: { sessionId: "session-1", modeId: "default" },
    });
    expect(h.stored.consumed).toBe(false);
    expect(h.bridge.resolved).not.toHaveBeenCalled();
    h.incoming.enqueue({ jsonrpc: "2.0", id: h.mode.id, result: {} });
    h.incoming.enqueue({ jsonrpc: "2.0", method: "session/update", params: {} });
    expect((await h.reader.read()).value).toMatchObject({ method: "session/update" });
    await h.writing;
    expect(h.sent[1]).toMatchObject({
      id: "plan-1",
      result: { outcome: "cancelled", feedback: expect.stringContaining("The user APPROVES") },
    });
    const feedback = (h.sent[1] as { result: { feedback: string } }).result.feedback;
    expect(feedback).toContain("# Plan\n\nShow approval.");
    expect(feedback).toContain("Whole and line feedback");
    expect(h.bridge.resolved).toHaveBeenCalledWith(
      h.permissionId,
      h.stored.decision,
      false,
      undefined,
    );
    h.incoming.enqueue({ ...request, id: "plan-2" });
    expect((await h.reader.read()).value).toMatchObject({
      method: "session/request_permission",
      id: "plan-2",
    });
    expect(h.sent).toHaveLength(2);
  });

  it("rejects a duplicate native plan ID while a commented approval awaits mode acknowledgment", async () => {
    const h = await approvalWithComments();
    h.incoming.enqueue(request);
    await expect(h.reader.read()).rejects.toThrow("Duplicate Grok request ID");
    await h.writing;
    expect(h.sent).toHaveLength(1);
    expect(h.bridge.decisions.size).toBe(0);
  });

  it.each(["error", "timeout", "stop", "close"])(
    "fails closed during an approval mode change: %s",
    async (kind) => {
      if (kind === "timeout") vi.useFakeTimers();
      try {
        const h = await approvalWithComments();
        if (kind === "close") {
          await h.reader.cancel();
        } else if (kind === "timeout") {
          await vi.advanceTimersByTimeAsync(30_000);
        } else if (kind === "stop") {
          h.bridge.decisions.set(h.permissionId, {
            decision: { outcome: "abandoned" },
            consumed: false,
          });
          h.stored.cancel?.();
        } else {
          h.incoming.enqueue({
            jsonrpc: "2.0",
            id: h.mode.id,
            error: { code: -32601, message: "Unsupported" },
          });
          h.incoming.enqueue({ jsonrpc: "2.0", method: "session/update", params: {} });
          await h.reader.read();
        }
        await h.writing;
        expect(
          h.sent.some(
            (m) => "result" in m && (m.result as { outcome?: string }).outcome === "approved",
          ),
        ).toBe(false);
        if (kind !== "close") {
          expect(h.sent[1]).toMatchObject({ id: "plan-1", result: { outcome: "abandoned" } });
          expect(h.bridge.resolved).toHaveBeenCalledWith(
            h.permissionId,
            expect.objectContaining({ outcome: "abandoned", feedback: "Whole and line feedback" }),
            kind === "stop",
            expect.any(String),
          );
        }
        expect(h.bridge.decisions.size).toBe(0);
        if (kind === "stop" || kind === "timeout") {
          h.incoming.enqueue({ jsonrpc: "2.0", id: h.mode.id, result: {} });
          h.incoming.enqueue({ jsonrpc: "2.0", method: "session/update", params: {} });
          expect((await h.reader.read()).value).toMatchObject({ method: "session/update" });
          expect(h.sent).toHaveLength(2);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("preserves unrelated requests, notifications, responses, and errors", async () => {
    const h = harness();
    const messages: AcpStreamMessage[] = [
      { jsonrpc: "2.0", id: 8, method: "session/request_permission", params: {} },
      { jsonrpc: "2.0", method: "session/update", params: {} },
      { jsonrpc: "2.0", id: 9, result: { sessionId: "session-1" } },
      { jsonrpc: "2.0", id: 10, error: { code: -32601, message: "Unknown method" } },
    ];
    for (const message of messages) {
      h.incoming.enqueue(message);
      expect((await h.reader.read()).value).toEqual(message);
      await h.writer.write(message);
    }
    expect(h.sent).toEqual(messages);
  });
});
