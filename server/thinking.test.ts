import { describe, expect, it, vi } from "vitest";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { withHiddenThinking } from "./thinking.js";

function harness() {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const connection: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message"],
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const wrapped = withHiddenThinking(connection);
  const events: ProviderEvent[] = [];
  const unsubscribe = wrapped.onEvent((event) => events.push(event));
  return {
    connection,
    wrapped,
    events,
    unsubscribe,
    listeners,
    emit(event: ProviderEvent) {
      for (const listener of listeners) listener(event);
    },
  };
}

describe("Grok Thinking visibility", () => {
  it("hides every reasoning snapshot across sessions while preserving other timeline content", () => {
    const h = harness();
    for (const sessionId of ["live", "replayed"])
      for (const text of ["", "**Inspecting", "**Inspecting public contract**"])
        h.emit({
          type: "timeline.item",
          sessionId,
          item: { type: "reasoning", id: "thought", text },
        });
    expect(h.events).toEqual([]);
    const visible: ProviderEvent[] = [
      {
        type: "timeline.item",
        sessionId: "live",
        item: { type: "assistant_message", id: "answer", text: "Thinking is hidden" },
      },
      {
        type: "timeline.item",
        sessionId: "live",
        item: {
          type: "tool_call",
          id: "tool",
          callId: "native-tool",
          name: "read_file",
          status: "completed",
          error: null,
          detail: { type: "plain_text", text: "Thinking in a tool result" },
        },
      },
      {
        type: "timeline.item",
        sessionId: "live",
        item: {
          type: "plugin",
          id: "plan",
          pluginId: "grok-plan-approval",
          kind: "plan-review",
          version: 1,
          data: { text: "Review this plan" },
        },
      },
      { type: "session.runtime_failed", sessionId: "live", error: { message: "Transport failed" } },
      { type: "session.closed", sessionId: "live" },
    ];
    for (const event of visible) {
      h.emit(event);
      expect(h.events.at(-1)).toBe(event);
    }
    expect(h.events).toEqual(visible);
  });

  it("preserves subscription cleanup, commands, errors, and connection shutdown", async () => {
    const h = harness();
    expect(h.wrapped.version).toBe(h.connection.version);
    expect(h.wrapped.capabilities).toBe(h.connection.capabilities);
    const interrupt = { type: "session.interrupt" as const, requestId: "stop", sessionId: "live" };
    await h.wrapped.send(interrupt);
    expect(h.connection.send).toHaveBeenCalledWith(interrupt);
    const error = new Error("Send failed");
    vi.mocked(h.connection.send).mockRejectedValueOnce(error);
    await expect(h.wrapped.send(interrupt)).rejects.toBe(error);
    h.unsubscribe();
    expect(h.listeners.size).toBe(0);
    await h.wrapped.close();
    expect(h.connection.close).toHaveBeenCalledOnce();
  });

  it("filters public ACP reasoning after reduction and retains separate assistant message IDs", async () => {
    const updates = [
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "**Inspecting contract**" },
      },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "First answer" } },
      {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "**Inspecting task IDs**" },
      },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Second answer" } },
      {
        sessionUpdate: "tool_call",
        toolCallId: "native-read",
        title: "read_file",
        kind: "read",
        status: "completed",
        rawInput: { path: "README.md" },
      },
    ];
    const provider = runAcpProvider({
      id: "grok-plan-approval",
      label: "Grok",
      connector: () => {
        let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
        return {
          readable: new ReadableStream<AcpStreamMessage>({
            start(controller) {
              incoming = controller;
            },
          }),
          writable: new WritableStream<AcpStreamMessage>({
            write(message) {
              if (!("method" in message) || !("id" in message)) return;
              if (message.method === "session/prompt")
                for (const update of updates)
                  incoming.enqueue({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: { sessionId: "native", update },
                  });
              incoming.enqueue({
                jsonrpc: "2.0",
                id: message.id,
                result:
                  message.method === "initialize"
                    ? { protocolVersion: 1, agentCapabilities: {} }
                    : message.method === "session/prompt"
                      ? { stopReason: "end_turn" }
                      : { sessionId: "native" },
              });
            },
          }),
        };
      },
    });
    const native = await provider.connect({ versions: [1], capabilities: ["prompt.message"] });
    const raw: ProviderEvent[] = [];
    native.onEvent((event) => raw.push(event));
    const connection = withHiddenThinking(native);
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "boundary",
        history: "skip",
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.some((event) => event.type === "session.opened")).toBe(true);
      await connection.send({
        type: "session.prompt",
        sessionId: "boundary",
        prompt: {
          clientMessageId: "prompt",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Inspect contract" }] },
        },
      });
      await expect
        .poll(() =>
          events.some((event) => event.type === "session.turn" && event.state === "completed"),
        )
        .toBe(true);
      const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
      expect(
        raw.some((event) => event.type === "timeline.item" && event.item.type === "reasoning"),
      ).toBe(true);
      expect(items.some((item) => item.type === "reasoning")).toBe(false);
      const answers = items.filter((item) => item.type === "assistant_message");
      expect(answers.map((item) => item.text)).toEqual(["First answer", "Second answer"]);
      expect(new Set(answers.map((item) => item.id)).size).toBe(2);
      expect(items.find((item) => item.type === "tool_call")).toMatchObject({
        callId: "native-read",
        name: "read_file",
        status: "completed",
      });
      expect(events).toEqual(
        raw.filter((event) => event.type !== "timeline.item" || event.item.type !== "reasoning"),
      );
    } finally {
      await connection.close();
    }
  });
});
