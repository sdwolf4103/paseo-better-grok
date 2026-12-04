import { describe, expect, it, vi } from "vitest";
import { runAcpProvider, type AcpStream, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { adaptCompaction, compactionPresentation } from "./compaction.js";

function harness() {
  let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
  const sent: AcpStreamMessage[] = [];
  const messages: AcpStreamMessage[] = [];
  const source: AcpStream = {
    readable: new ReadableStream({
      start(controller) {
        incoming = controller;
      },
    }),
    writable: new WritableStream({
      write(message) {
        sent.push(message);
      },
    }),
  };
  const stream = adaptCompaction(source);
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const readUntil = async (predicate: (message: AcpStreamMessage) => boolean) => {
    for (;;) {
      const next = await reader.read();
      if (next.done) throw new Error("ACP stream closed before expected message");
      messages.push(next.value);
      if (predicate(next.value)) return next.value;
    }
  };
  const emit = (update: Record<string, unknown>, sessionId = "native", outerMeta?: unknown) =>
    incoming.enqueue({
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: { sessionId, update, ...(outerMeta === undefined ? {} : { _meta: outerMeta }) },
    });
  const compactionUpdate = (
    sessionId: string,
    update: Record<string, unknown>,
    outerMeta?: unknown,
  ) =>
    incoming.enqueue({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update, ...(outerMeta === undefined ? {} : { _meta: outerMeta }) },
    });
  const snapshots = () =>
    messages.filter(
      (message) => "method" in message && message.method === "_grok_plugin/compaction",
    );
  return { incoming, sent, messages, reader, writer, readUntil, emit, compactionUpdate, snapshots };
}

const prompt = (
  text: string,
  id: string | number = "prompt-1",
  sessionId = "native",
): AcpStreamMessage => ({
  jsonrpc: "2.0",
  id,
  method: "session/prompt",
  params: { sessionId, prompt: [{ type: "text", text }] },
});
const snapshot = (operationId: string, status: string) => (message: AcpStreamMessage) =>
  "method" in message &&
  message.method === "_grok_plugin/compaction" &&
  ((message.params as { operationId?: string; status?: string }).operationId === operationId ||
    ((message.params as { operationId?: string; status?: string }).operationId ?? "").endsWith(
      `:${operationId}`,
    )) &&
  (message.params as { status?: string }).status === status;
const operationId = (message: AcpStreamMessage) =>
  (message as { params: { operationId: string } }).params.operationId.split(":").slice(-1)[0];

describe("compaction lifecycle", () => {
  const drain = async (h: ReturnType<typeof harness>) => {
    h.incoming.enqueue({ jsonrpc: "2.0", id: "barrier", result: {} });
    await h.readUntil((message) => "id" in message && message.id === "barrier");
  };
  const data = (h: ReturnType<typeof harness>) =>
    h
      .snapshots()
      .map(
        (message) =>
          (message as { params: { operationId: string; nativeId?: string; status: string } })
            .params,
      );

  it.each(["vendor", "standard"] as const)(
    "publishes %s terminal-only events without inventing a running state",
    async (format) => {
      for (const openedOnly of [false, true]) {
        for (const status of ["completed", "failed", "cancelled"] as const) {
          const h = harness();
          try {
            if (openedOnly) {
              await h.writer.write({
                jsonrpc: "2.0",
                id: "load",
                method: "session/load",
                params: { sessionId: "native" },
              });
              h.incoming.enqueue({ jsonrpc: "2.0", id: "load", result: {} });
              await h.readUntil((message) => "id" in message && message.id === "load");
            } else await h.writer.write(prompt("Normal request"));
            const terminal = () =>
              format === "vendor"
                ? h.emit({ sessionUpdate: `auto_compact_${status}`, compactionId: "terminal-only" })
                : h.compactionUpdate("native", {
                    sessionUpdate: "compaction_update",
                    compactionId: "terminal-only",
                    status,
                  });
            terminal();
            terminal();
            await drain(h);
            expect(data(h)).toEqual([
              expect.objectContaining({ nativeId: "terminal-only", status }),
            ]);
          } finally {
            await h.writer.close();
          }
        }
      }
    },
  );

  it("publishes idless terminal-only vendor events", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal request"));
      h.emit({ sessionUpdate: "auto_compact_completed" });
      await drain(h);
      expect(data(h)).toEqual([expect.objectContaining({ status: "completed" })]);
    } finally {
      await h.writer.close();
    }
  });

  it.each(["vendor", "standard"] as const)(
    "keeps a new %s native ID separate from a completed idless operation",
    async (format) => {
      const h = harness();
      try {
        await h.writer.write(prompt("Normal request"));
        h.emit({ sessionUpdate: "auto_compact_started" });
        h.emit({ sessionUpdate: "auto_compact_completed" });
        await drain(h);
        const first = data(h).at(-1)!;
        if (format === "vendor")
          h.emit({ sessionUpdate: "auto_compact_started", compactionId: "next" });
        else
          h.compactionUpdate("native", {
            sessionUpdate: "compaction_update",
            compactionId: "next",
            status: "in_progress",
          });
        await drain(h);
        expect(data(h).at(-1)).toMatchObject({ nativeId: "next", status: "running" });
        expect(data(h).at(-1)!.operationId).not.toBe(first.operationId);
        expect(data(h).filter((value) => value.operationId === first.operationId)).toEqual([
          expect.objectContaining({ status: "running" }),
          first,
        ]);
      } finally {
        await h.writer.close();
      }
    },
  );

  it.each([false, true])(
    "isolates stale prompt responses when newer responds first: %s",
    async (newerFirst) => {
      const h = harness();
      try {
        await h.writer.write(prompt("/compact", "older"));
        await h.writer.write(prompt("Normal request", "newer"));
        h.emit({ sessionUpdate: "auto_compact_started", compactionId: "cycle-1" });
        h.emit({ sessionUpdate: "auto_compact_completed", compactionId: "cycle-1" });
        h.emit({ sessionUpdate: "auto_compact_started", compactionId: "cycle-2" });
        await drain(h);
        const current = data(h).at(-1)!;
        if (newerFirst) {
          h.incoming.enqueue({ jsonrpc: "2.0", id: "newer", result: { stopReason: "end_turn" } });
          await drain(h);
        }
        h.incoming.enqueue({ jsonrpc: "2.0", id: "older", result: { stopReason: "cancelled" } });
        await drain(h);
        expect(
          data(h)
            .filter((value) => value.operationId === current.operationId)
            .at(-1),
        ).toMatchObject({ status: newerFirst ? "unknown" : "running" });
        expect(
          data(h)
            .filter((value) => value.operationId.endsWith(":older"))
            .at(-1),
        ).toMatchObject({ status: "cancelled" });
        if (!newerFirst) {
          h.incoming.enqueue({ jsonrpc: "2.0", id: "newer", result: { stopReason: "end_turn" } });
          await drain(h);
          expect(data(h).at(-1)).toMatchObject({
            operationId: current.operationId,
            status: "unknown",
          });
        }
      } finally {
        await h.writer.close();
      }
    },
  );

  it("keeps prompt ownership scoped to its session", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal request", "parent"));
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "one" });
      h.emit({ sessionUpdate: "auto_compact_completed", compactionId: "one" });
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "two" });
      await h.writer.write(prompt("Normal request", "other", "other-session"));
      h.incoming.enqueue({ jsonrpc: "2.0", id: "parent", result: { stopReason: "end_turn" } });
      await drain(h);
      expect(data(h).at(-1)).toMatchObject({ nativeId: "two", status: "unknown" });
    } finally {
      await h.writer.close();
    }
  });

  it("keeps a delayed old native start from reclaiming current ownership", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", "older"));
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "old-native" });
      await drain(h);
      await h.writer.write(prompt("/compact", "newer"));
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "new-native" });
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "old-native" });
      h.emit({ sessionUpdate: "auto_compact_completed" });
      await drain(h);
      expect(data(h).at(-1)).toMatchObject({ nativeId: "new-native", status: "completed" });
      expect(
        data(h)
          .filter((value) => value.nativeId === "old-native")
          .at(-1),
      ).toMatchObject({ status: "unknown" });
    } finally {
      await h.writer.close();
    }
  });

  it("separates numeric and string RPC identities while preserving wire IDs", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", 1));
      await h.writer.write(prompt("/compact", "1"));
      await drain(h);
      const running = data(h).filter((value) => value.status === "running");
      expect(new Set(running.map((value) => value.operationId)).size).toBe(2);
      h.incoming.enqueue({ jsonrpc: "2.0", id: 1, result: { stopReason: "cancelled" } });
      await drain(h);
      expect(
        data(h)
          .filter((value) => value.operationId === running[1].operationId)
          .at(-1),
      ).toMatchObject({ status: "running" });
      expect(h.sent.map((message) => "id" in message && message.id)).toEqual([1, "1"]);
    } finally {
      await h.writer.close();
    }
  });

  it("separates anonymous native counters from native IDs with the same text", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal request"));
      h.emit({ sessionUpdate: "auto_compact_started" });
      h.emit({ sessionUpdate: "auto_compact_completed" });
      h.emit({ sessionUpdate: "auto_compact_started" });
      h.emit({ sessionUpdate: "auto_compact_completed" });
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "1" });
      await drain(h);
      const running = data(h).filter((value) => value.status === "running");
      expect(running).toHaveLength(3);
      expect(new Set(running.map((value) => value.operationId)).size).toBe(3);
      expect(running.at(-1)).toMatchObject({ nativeId: "1" });
    } finally {
      await h.writer.close();
    }
  });

  it("publishes manual active state, keeps one operation ID through native start/completion, and preserves RPC traffic", async () => {
    const h = harness();
    try {
      const request = prompt("/compact --keep");
      await h.writer.write(request);
      const first = await h.readUntil(snapshot("prompt-1", "running"));
      expect(h.sent).toEqual([request]);
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "native-compact-1" });
      await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_grok_plugin/compaction" &&
          (message.params as { nativeId?: string }).nativeId === "native-compact-1",
      );
      h.emit({ sessionUpdate: "auto_compact_completed", compactionId: "native-compact-1" });
      await h.readUntil(snapshot("prompt-1", "completed"));
      h.incoming.enqueue({ jsonrpc: "2.0", id: "prompt-1", result: { stopReason: "end_turn" } });
      expect(await h.readUntil((message) => "id" in message && message.id === "prompt-1")).toEqual({
        jsonrpc: "2.0",
        id: "prompt-1",
        result: { stopReason: "end_turn" },
      });
      expect(h.sent).toEqual([request]);
      expect(h.messages).toContainEqual({
        jsonrpc: "2.0",
        method: "_x.ai/session_notification",
        params: {
          sessionId: "native",
          update: { sessionUpdate: "auto_compact_started", compactionId: "native-compact-1" },
        },
      });
      expect(h.snapshots().map(operationId)).toEqual(["prompt-1", "prompt-1", "prompt-1"]);
      expect((first as { params: { operationId: string } }).params.operationId).toMatch(
        /^[0-9a-f-]+:string:prompt-1$/,
      );
    } finally {
      await h.writer.close();
    }
  });

  it("starts a row for automatic compaction observed during a normal prompt", async () => {
    const h = harness();
    try {
      const request = prompt("Please summarize this long discussion", "normal-prompt");
      await h.writer.write(request);
      expect(h.snapshots()).toHaveLength(0);
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "auto-1" });
      await h.readUntil(snapshot("normal-prompt", "running"));
      h.incoming.enqueue({
        jsonrpc: "2.0",
        id: "normal-prompt",
        result: { stopReason: "end_turn" },
      });
      await h.readUntil((message) => "id" in message && message.id === "normal-prompt");
      expect(h.snapshots().at(-1)).toMatchObject({
        params: { operationId: expect.stringMatching(/:normal-prompt$/), status: "unknown" },
      });
      expect(h.sent).toEqual([request]);
    } finally {
      await h.writer.close();
    }
  });

  it("keeps automatic compaction unknown when its surrounding prompt fails", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal request", "auto-error"));
      h.emit({ sessionUpdate: "auto_compact_started" });
      await h.readUntil(snapshot("auto-error", "running"));
      h.incoming.enqueue({
        jsonrpc: "2.0",
        id: "auto-error",
        error: { code: -1, message: "Prompt failed" },
      });
      await h.readUntil((message) => "id" in message && message.id === "auto-error");
      expect(h.snapshots().at(-1)).toMatchObject({ params: { status: "unknown" } });
    } finally {
      await h.writer.close();
    }
  });

  it("projects standard compaction updates to the plugin timeline and consumes native updates", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal request", "normal-2"));
      h.compactionUpdate("native", {
        sessionUpdate: "compaction_update",
        compactionId: "auto-2",
        status: "in_progress",
      });
      await h.readUntil(snapshot("normal-2", "running"));
      h.compactionUpdate("native", {
        sessionUpdate: "compaction_update",
        compactionId: "auto-2",
        status: "failed",
      });
      await h.readUntil(snapshot("normal-2", "failed"));
      expect(h.messages).not.toContainEqual(expect.objectContaining({ method: "session/update" }));
      expect(
        h.snapshots().map((message) => (message as { params: { status: string } }).params.status),
      ).toEqual(["running", "failed"]);
    } finally {
      await h.writer.close();
    }
  });

  it.each([
    ["auto_compact_failed", "failed"],
    ["auto_compact_cancelled", "cancelled"],
    ["auto_compact_canceled", "cancelled"],
  ] as const)("maps %s to a terminal row", async (event, status) => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact"));
      await h.readUntil(snapshot("prompt-1", "running"));
      h.emit({ sessionUpdate: event, compactionId: "compact-1" });
      await h.readUntil(snapshot("prompt-1", status));
    } finally {
      await h.writer.close();
    }
  });

  it("reconciles an unresolved response when a later native terminal event arrives", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", "late-terminal"));
      await h.readUntil(snapshot("late-terminal", "running"));
      h.incoming.enqueue({
        jsonrpc: "2.0",
        id: "late-terminal",
        result: { stopReason: "end_turn" },
      });
      await h.readUntil(snapshot("late-terminal", "unknown"));
      h.emit({ sessionUpdate: "auto_compact_completed" });
      await h.readUntil(snapshot("late-terminal", "completed"));
    } finally {
      await h.writer.close();
    }
  });

  it("retains separate operation history and stable identity for successive compactions", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", "first"));
      const first = await h.readUntil(snapshot("first", "running"));
      h.emit({ sessionUpdate: "auto_compact_completed" });
      await h.readUntil(snapshot("first", "completed"));
      await h.writer.write(prompt("/compact", "second"));
      const second = await h.readUntil(snapshot("second", "running"));
      expect((first as { params: { operationId: string } }).params.operationId).not.toBe(
        (second as { params: { operationId: string } }).params.operationId,
      );
      h.emit({ sessionUpdate: "auto_compact_completed" });
      await h.readUntil(snapshot("second", "completed"));
      expect(h.snapshots().map(operationId)).toEqual(["first", "first", "second", "second"]);
    } finally {
      await h.writer.close();
    }
  });

  it("checks provided native IDs and ignores delayed mismatched terminal events", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", "first"));
      await h.readUntil(snapshot("first", "running"));
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "native-first" });
      await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_grok_plugin/compaction" &&
          (message.params as { nativeId?: string }).nativeId === "native-first",
      );
      await h.writer.write(prompt("/compact", "second"));
      await h.readUntil(snapshot("second", "running"));
      h.emit({ sessionUpdate: "auto_compact_completed", compactionId: "native-first" });
      expect(h.snapshots().at(-1)).toMatchObject({
        params: { operationId: expect.stringMatching(/:second$/), status: "running" },
      });
    } finally {
      await h.writer.close();
    }
  });

  it("does not infer rows from malformed commands, event envelopes, IDs, or unknown sessions", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("please /compact", "ordinary"));
      await h.writer.write(prompt("/compactor", "near-match"));
      h.emit({ sessionUpdate: "auto_compact_completed", compactionId: 4 });
      h.emit(
        { sessionUpdate: "auto_compact_completed", compactionId: "child-id" },
        "unopened-child",
      );
      expect(h.snapshots()).toHaveLength(0);
    } finally {
      await h.writer.close();
    }
  });

  it("isolates notifications to sessions opened or prompted by this connection", async () => {
    const h = harness();
    try {
      await h.writer.write({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} });
      h.incoming.enqueue({ jsonrpc: "2.0", id: 1, result: { sessionId: "parent-session" } });
      await h.readUntil((message) => "id" in message && message.id === 1);
      h.emit({ sessionUpdate: "auto_compact_started" }, "child-session");
      h.emit({ sessionUpdate: "auto_compact_started" }, "parent-session");
      expect(h.snapshots()).toHaveLength(0);
      await h.writer.write(prompt("Normal prompt", "parent-prompt", "parent-session"));
      h.emit({ sessionUpdate: "auto_compact_started" }, "child-session");
      await h.readUntil(snapshot("parent-prompt", "running"));
      expect(
        h
          .snapshots()
          .every(
            (message) =>
              (message as { params: { sessionId: string } }).params.sessionId === "parent-session",
          ),
      ).toBe(true);
    } finally {
      await h.writer.close();
    }
  });

  it("accepts compaction lifecycle for a session loaded by this connection", async () => {
    const h = harness();
    try {
      const load = {
        jsonrpc: "2.0" as const,
        id: 4,
        method: "session/load",
        params: { sessionId: "loaded-session", cwd: "/workspace", mcpServers: [] },
      };
      await h.writer.write(load);
      h.incoming.enqueue({ jsonrpc: "2.0", id: 4, result: {} });
      await h.readUntil((message) => "id" in message && message.id === 4);
      await h.writer.write(prompt("Normal prompt", "loaded-prompt", "loaded-session"));
      h.emit(
        { sessionUpdate: "auto_compact_started", compactionId: "loaded-compact" },
        "loaded-session",
      );
      await h.readUntil(snapshot("loaded-prompt", "running"));
      expect(h.snapshots().at(-1)).toMatchObject({
        params: {
          sessionId: "loaded-session",
          operationId: expect.stringMatching(/:loaded-prompt$/),
          nativeId: "loaded-compact",
        },
      });
    } finally {
      await h.writer.close();
    }
  });

  it("ignores replay vendor lifecycle and keeps live manual state running", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", "live"));
      await h.readUntil(snapshot("live", "running"));
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "replay-id" }, "native", {
        isReplay: true,
      });
      h.emit({ sessionUpdate: "auto_compact_completed", compactionId: "replay-id" }, "native", {
        isReplay: true,
      });
      await h.readUntil(
        (message) => "method" in message && message.method === "_x.ai/session_notification",
      );
      await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_x.ai/session_notification" &&
          (message.params as { update: { sessionUpdate?: string } }).update.sessionUpdate ===
            "auto_compact_completed",
      );
      expect(h.snapshots()).toHaveLength(1);
      expect(h.snapshots().at(-1)).toMatchObject({
        params: { operationId: expect.stringMatching(/:live$/), status: "running" },
      });
    } finally {
      await h.writer.close();
    }
  });

  it("creates separate operations for native vendor starts without a prompt", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal prompt", "trigger", "native"));
      h.incoming.enqueue({ jsonrpc: "2.0", id: "trigger", result: { stopReason: "end_turn" } });
      await h.readUntil((message) => "id" in message && message.id === "trigger");
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "automatic-1" });
      await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_grok_plugin/compaction" &&
          (message.params as { nativeId?: string; status?: string }).nativeId === "automatic-1" &&
          (message.params as { status?: string }).status === "running",
      );
      h.emit({ sessionUpdate: "auto_compact_started", compactionId: "automatic-2" });
      await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_grok_plugin/compaction" &&
          (message.params as { nativeId?: string; status?: string }).nativeId === "automatic-2" &&
          (message.params as { status?: string }).status === "running",
      );
      h.emit({ sessionUpdate: "auto_compact_completed", compactionId: "automatic-1" });
      await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_grok_plugin/compaction" &&
          (message.params as { nativeId?: string; status?: string }).nativeId === "automatic-1" &&
          (message.params as { status?: string }).status === "completed",
      );
      expect(h.snapshots().some(snapshot("automatic-2", "running"))).toBe(true);
    } finally {
      await h.writer.close();
    }
  });

  it("starts a fresh operation for each idless vendor compaction cycle in one prompt", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal request", "idless-cycles"));
      h.emit({ sessionUpdate: "auto_compact_started" });
      const first = await h.readUntil(snapshot("idless-cycles", "running"));
      h.emit({ sessionUpdate: "auto_compact_completed" });
      await h.readUntil(snapshot("idless-cycles", "completed"));
      h.emit({ sessionUpdate: "auto_compact_started" });
      const second = await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_grok_plugin/compaction" &&
          (message.params as { status?: string }).status === "running" &&
          (message.params as { operationId?: string }).operationId !==
            (first as { params: { operationId: string } }).params.operationId,
      );
      h.incoming.enqueue({
        jsonrpc: "2.0",
        id: "idless-cycles",
        result: { stopReason: "end_turn" },
      });
      await h.readUntil((message) => "id" in message && message.id === "idless-cycles");
      expect(h.snapshots().at(-1)).toMatchObject({
        params: { operationId: expect.stringMatching(/:1$/), status: "unknown" },
      });
      h.emit({ sessionUpdate: "auto_compact_completed" });
      await h.readUntil(
        (message) =>
          "method" in message &&
          message.method === "_grok_plugin/compaction" &&
          (message.params as { status?: string }).status === "completed" &&
          (message.params as { operationId?: string }).operationId ===
            (second as { params: { operationId: string } }).params.operationId,
      );
      const rows = h
        .snapshots()
        .filter(
          (message) => (message as { params: { status?: string } }).params.status === "running",
        );
      expect(
        new Set(
          rows.map(
            (message) => (message as { params: { operationId: string } }).params.operationId,
          ),
        ).size,
      ).toBe(2);
      expect(h.snapshots().filter(snapshot("idless-cycles", "completed"))).toHaveLength(1);
      expect(h.snapshots().filter(snapshot("1", "completed"))).toHaveLength(1);
    } finally {
      await h.writer.close();
    }
  });

  it("allocates distinct identities across adapters even with the same session and RPC IDs", async () => {
    const firstHarness = harness();
    const secondHarness = harness();
    try {
      await firstHarness.writer.write(prompt("/compact", "same-rpc"));
      await secondHarness.writer.write(prompt("/compact", "same-rpc"));
      const first = await firstHarness.readUntil(snapshot("same-rpc", "running"));
      const second = await secondHarness.readUntil(snapshot("same-rpc", "running"));
      expect((first as { params: { operationId: string } }).params.operationId).not.toBe(
        (second as { params: { operationId: string } }).params.operationId,
      );
    } finally {
      await firstHarness.writer.close();
      await secondHarness.writer.close();
    }
  });

  it("reconciles a cancelled RPC after session/cancel marked the row unknown", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", "cancel-rpc"));
      await h.readUntil(snapshot("cancel-rpc", "running"));
      await h.writer.write({
        jsonrpc: "2.0",
        id: 8,
        method: "session/cancel",
        params: { sessionId: "native" },
      });
      await h.readUntil(snapshot("cancel-rpc", "unknown"));
      h.incoming.enqueue({ jsonrpc: "2.0", id: "cancel-rpc", result: { stopReason: "cancelled" } });
      await h.readUntil((message) => "id" in message && message.id === "cancel-rpc");
      expect(h.snapshots().at(-1)).toMatchObject({
        params: { operationId: expect.stringMatching(/:cancel-rpc$/), status: "cancelled" },
      });
    } finally {
      await h.writer.close();
    }
  });

  it("does not turn malformed standard lifecycle statuses into failed rows", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("Normal prompt", "validated"));
      h.compactionUpdate("native", {
        sessionUpdate: "compaction_update",
        compactionId: "bad-status",
        status: "unexpected",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(h.snapshots()).toHaveLength(0);
    } finally {
      await h.writer.close();
    }
  });

  it("suppresses replay-running updates and does not mutate an active operation from replay terminal events", async () => {
    const h = harness();
    try {
      await h.writer.write(prompt("/compact", "live"));
      await h.readUntil(snapshot("live", "running"));
      h.compactionUpdate("native", {
        sessionUpdate: "compaction_update",
        compactionId: "history-id",
        status: "in_progress",
        _meta: { isReplay: true },
      });
      h.compactionUpdate(
        "native",
        { sessionUpdate: "compaction_update", compactionId: "history-id", status: "completed" },
        { isReplay: true },
      );
      await h.readUntil(snapshot("history-id", "completed"));
      expect(h.snapshots().find(snapshot("live", "running"))).toBeDefined();
      expect(h.snapshots().at(-1)).toMatchObject({
        params: { operationId: expect.stringMatching(/:history-id$/), status: "completed" },
      });
    } finally {
      await h.writer.close();
    }
  });

  it("maps RPC error/cancel and unresolved completion or close to honest terminal states", async () => {
    for (const [response, expected] of [
      [{ jsonrpc: "2.0", id: "prompt-1", error: { code: -1, message: "failed" } }, "failed"],
      [{ jsonrpc: "2.0", id: "prompt-1", result: { stopReason: "cancelled" } }, "cancelled"],
      [{ jsonrpc: "2.0", id: "prompt-1", result: { stopReason: "end_turn" } }, "unknown"],
    ] as const) {
      const h = harness();
      try {
        await h.writer.write(prompt("/compact"));
        await h.readUntil(snapshot("prompt-1", "running"));
        h.incoming.enqueue(response as AcpStreamMessage);
        await h.readUntil((message) => "id" in message && message.id === "prompt-1");
        expect(h.snapshots().at(-1)).toMatchObject({ params: { status: expected } });
      } finally {
        await h.writer.close();
      }
    }
    const h = harness();
    await h.writer.write(prompt("/compact"));
    await h.readUntil(snapshot("prompt-1", "running"));
    h.incoming.close();
    await h.readUntil(snapshot("prompt-1", "unknown"));
    await h.reader.cancel();
  });

  it("reports unknown on reader errors before propagating when the stream permits it", async () => {
    const h = harness();
    await h.writer.write(prompt("/compact"));
    await h.readUntil(snapshot("prompt-1", "running"));
    h.incoming.error(new Error("disconnect"));
    await h.readUntil(snapshot("prompt-1", "unknown"));
    await expect(h.reader.read()).rejects.toThrow("disconnect");
    expect(h.snapshots().at(-1)).toMatchObject({ params: { status: "unknown" } });
  });

  it("cancels a running reader without rejecting and still cleans up the source", async () => {
    let sourceCanceled = false;
    let writableClosed = false;
    const source: AcpStream = {
      readable: new ReadableStream({
        cancel() {
          sourceCanceled = true;
        },
      }),
      writable: new WritableStream({
        close() {
          writableClosed = true;
        },
      }),
    };
    const stream = adaptCompaction(source);
    const reader = stream.readable.getReader();
    const writer = stream.writable.getWriter();
    await writer.write(prompt("/compact"));
    const first = await reader.read();
    expect(first.value).toMatchObject({
      method: "_grok_plugin/compaction",
      params: { status: "running" },
    });
    await expect(reader.cancel()).resolves.toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sourceCanceled).toBe(true);
    expect(writableClosed).toBe(true);
  });

  it("normalizes standard update failures to only one failed compaction timeline row through the public SDK", async () => {
    let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
    const events: ProviderEvent[] = [];
    const provider = runAcpProvider({
      id: "compaction-test",
      label: "Compaction test",
      transformers: [compactionPresentation],
      connector: () =>
        adaptCompaction({
          readable: new ReadableStream({
            start(controller) {
              incoming = controller;
            },
          }),
          writable: new WritableStream({
            write(message) {
              if ("method" in message && "id" in message)
                incoming.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  result:
                    message.method === "initialize"
                      ? { protocolVersion: 1, agentCapabilities: {} }
                      : message.method === "session/new"
                        ? { sessionId: "native" }
                        : { stopReason: "end_turn" },
                });
            },
          }),
        }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["timeline.plugin", "prompt.message"],
    });
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "boundary",
        history: "skip",
        config: { cwd: "/workspace", env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await vi.waitFor(() =>
        expect(events.some((event) => event.type === "session.opened")).toBe(true),
      );
      await connection.send({
        type: "session.prompt",
        sessionId: "boundary",
        prompt: {
          clientMessageId: "compact",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "/compact" }] },
        },
      });
      await vi.waitFor(() =>
        expect(
          events.some((event) => event.type === "timeline.item" && event.item.type === "plugin"),
        ).toBe(true),
      );
      incoming.enqueue({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "native",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "native-compact",
            status: "in_progress",
          },
        },
      });
      incoming.enqueue({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "native",
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "native-compact",
            status: "failed",
          },
        },
      });
      await vi.waitFor(() =>
        expect(
          events.some(
            (event) =>
              event.type === "timeline.item" &&
              event.item.type === "plugin" &&
              (event.item.data as { status?: string } | null)?.status === "failed",
          ),
        ).toBe(true),
      );
      expect(
        events.filter(
          (event) => event.type === "timeline.item" && event.item.type === "compaction",
        ),
      ).toHaveLength(0);
      expect(
        events
          .filter((event) => event.type === "timeline.item" && event.item.type === "plugin")
          .map((event) =>
            event.type === "timeline.item" && event.item.type === "plugin"
              ? (event.item.data as { status?: string } | null)?.status
              : undefined,
          )
          .filter((status) => status === "running" || status === "failed"),
      ).toEqual(["running", "running", "failed"]);
      expect(
        events.some((event) => event.type === "session.turn" && event.state === "completed"),
      ).toBe(true);
    } finally {
      await connection.close();
    }
  });
});
