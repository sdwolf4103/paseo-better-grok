import { describe, expect, it, vi } from "vitest";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { todoPresentation, withTodoWindow } from "./todo-window.js";

type Todo = Extract<ProviderTimelineItem, { type: "todo" }>["items"][number];
function todo(id: string, status: Todo["status"] = "pending", text = id): Todo {
  return { id, text, status, completed: status === "completed" };
}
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
  const wrapped = withTodoWindow(connection);
  const events: ProviderEvent[] = [];
  const unsubscribe = wrapped.onEvent((event) => events.push(event));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  return {
    connection,
    wrapped,
    events,
    emit,
    unsubscribe,
    listeners,
    plan(items: Todo[], sessionId = "s", id = "acp-plan") {
      emit({ type: "timeline.item", sessionId, item: { type: "todo", id, items } });
      const event = events.at(-1);
      if (event?.type !== "timeline.item" || event.item.type !== "todo")
        throw new Error("Missing todos");
      return event.item.items;
    },
  };
}

describe("Grok todo window", () => {
  it("hides routine todo_write rows while preserving failure, cancellation, and other tools", () => {
    const h = harness();
    const item = {
      type: "tool_call" as const,
      id: "native-todo-row",
      callId: "native-todo",
      name: "todo_write",
      status: "running" as const,
      error: null,
      detail: { type: "plain_text" as const, text: "Updating Grok tasks" },
    };
    for (const name of ["todo_write", "Updating plan"])
      for (const status of ["running", "completed"] as const)
        h.emit({ type: "timeline.item", sessionId: "s", item: { ...item, name, status } });
    expect(h.events).toEqual([]);

    const visible: ProviderEvent[] = [
      {
        type: "timeline.item",
        sessionId: "s",
        item: { ...item, status: "failed", error: { message: "Task update failed" } },
      },
      { type: "timeline.item", sessionId: "s", item: { ...item, status: "canceled" } },
      { type: "timeline.item", sessionId: "s", item: { ...item, name: "read_file" } },
      {
        type: "timeline.item",
        sessionId: "s",
        item: {
          ...item,
          name: "_x.ai/exit_plan_mode",
          detail: { type: "plan", text: "Manual review" },
        },
      },
      {
        type: "timeline.item",
        sessionId: "s",
        item: { ...item, name: "Updating plan", status: "failed", error: { message: "Failed" } },
      },
    ];
    for (const event of visible) {
      h.emit(event);
      expect(h.events.at(-1)).toBe(event);
    }
    const tasks = [todo("0", "in_progress"), todo("1")];
    expect(h.plan(tasks)).toEqual(tasks);
  });

  it("trims only the initial completed prefix and preserves original objects and IDs", () => {
    const h = harness();
    const items = [
      todo("0", "completed"),
      todo("1", "in_progress"),
      todo("2", "completed"),
      todo("3"),
    ];
    const visible = h.plan(items);
    expect(visible).toEqual(items.slice(1));
    expect(visible[0]).toBe(items[1]);
    expect(items).toHaveLength(4);
  });

  it("retains the active batch through status changes, including N/N and repeated snapshots", () => {
    const h = harness();
    h.plan([todo("0", "completed"), todo("1", "in_progress"), todo("2"), todo("3")]);
    expect(
      h.plan([todo("0", "completed"), todo("1", "completed"), todo("2", "in_progress"), todo("3")]),
    ).toHaveLength(3);
    const complete = ["0", "1", "2", "3"].map((id) => todo(id, "completed"));
    expect(h.plan(complete)).toEqual(complete.slice(1));
    expect(h.plan(complete)).toEqual(complete.slice(1));
  });

  it("advances on append while retaining new items already completed", () => {
    const h = harness();
    const old = [todo("0", "completed"), todo("1", "completed")];
    h.plan(old);
    const next = [todo("2", "completed"), todo("3", "in_progress"), todo("4")];
    expect(h.plan([...old, ...next])).toEqual(next);
  });

  it("keeps unfinished old work when new items arrive", () => {
    const h = harness();
    const old = [todo("0", "completed"), todo("1"), todo("2", "completed")];
    h.plan(old);
    expect(h.plan([...old, todo("3", "in_progress")]).map((item) => item.id)).toEqual([
      "1",
      "2",
      "3",
    ]);
  });

  it("reveals reopened hidden work and keeps the expanded batch when it completes", () => {
    const h = harness();
    const done = [todo("0", "completed"), todo("1", "completed")];
    expect(h.plan(done)).toEqual([]);
    expect(h.plan([todo("0", "in_progress"), done[1]])).toHaveLength(2);
    expect(h.plan(done)).toHaveLength(2);
  });

  it("resets on replacement, shortening, reorder, and changed IDs", () => {
    const h = harness();
    h.plan([todo("0"), todo("1")]);
    expect(h.plan([todo("0", "completed", "new"), todo("1")])).toEqual([todo("1")]);
    expect(h.plan([todo("1", "completed"), todo("0")])).toEqual([todo("0")]);
    expect(h.plan([todo("9", "completed", "0"), todo("8", "pending", "1")])).toEqual([
      todo("8", "pending", "1"),
    ]);
    expect(h.plan([todo("9", "completed", "0")])).toEqual([]);
    expect(h.plan([])).toEqual([]);
    expect(h.plan([todo("0", "in_progress")])).toEqual([todo("0", "in_progress")]);
  });

  it("respects explicit statuses and supports the completed boolean fallback", () => {
    const h = harness();
    expect(
      h.plan([
        { id: "0", text: "legacy", completed: true },
        { ...todo("1"), completed: true },
      ]),
    ).toEqual([{ ...todo("1"), completed: true }]);
  });

  it("isolates sessions and clears state on runtime failure or session close", () => {
    const h = harness();
    h.plan([todo("0")], "a");
    expect(h.plan([todo("0", "completed")], "b")).toEqual([]);
    expect(h.plan([todo("0", "completed")], "a")).toHaveLength(1);
    h.emit({ type: "session.closed", sessionId: "a" });
    expect(h.plan([todo("0", "completed")], "a")).toEqual([]);
    h.plan([todo("0")], "a");
    h.emit({ type: "session.runtime_failed", sessionId: "a", error: { message: "failed" } });
    expect(h.plan([todo("0", "completed")], "a")).toEqual([]);
  });

  it("passes other events and todo sources through and preserves send/cleanup behavior", async () => {
    const h = harness();
    const items = [todo("0", "completed")];
    expect(h.plan(items, "s", "other")).toBe(items);
    const event: ProviderEvent = {
      type: "timeline.item",
      sessionId: "s",
      item: { type: "assistant_message", id: "message", text: "hello" },
    };
    h.emit(event);
    expect(h.events.at(-1)).toBe(event);
    expect(h.wrapped.version).toBe(h.connection.version);
    expect(h.wrapped.capabilities).toBe(h.connection.capabilities);
    const interrupt = {
      type: "session.interrupt" as const,
      requestId: "interrupt",
      sessionId: "s",
    };
    await h.wrapped.send(interrupt);
    expect(h.connection.send).toHaveBeenCalledWith(interrupt);
    const error = new Error("transport error");
    vi.mocked(h.connection.send).mockRejectedValueOnce(error);
    await expect(h.wrapped.send(interrupt)).rejects.toBe(error);
    const count = h.events.length;
    h.unsubscribe();
    h.emit(event);
    expect(h.events).toHaveLength(count);
    await h.wrapped.close();
    expect(h.listeners.size).toBe(0);
    expect(h.connection.close).toHaveBeenCalledOnce();
  });
});

describe("Grok todo public ACP boundary", () => {
  it("uses full plans with original IDs, hides routine todo tools, and retains failures", async () => {
    const updates = [
      {
        sessionUpdate: "plan",
        entries: [
          { content: "old", status: "completed", priority: "medium" },
          { content: "first", status: "in_progress", priority: "medium" },
          { content: "second", status: "pending", priority: "medium" },
        ],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "native-todo",
        title: "todo_write",
        kind: "other",
        status: "in_progress",
        rawInput: {
          merge: true,
          todos: [{ id: "second", content: "second", status: "in_progress" }],
        },
      },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "native-todo",
        title: "Updating plan",
        status: "in_progress",
      },
      { sessionUpdate: "tool_call_update", toolCallId: "native-todo", status: "completed" },
      {
        sessionUpdate: "plan",
        entries: [
          { content: "old", status: "completed", priority: "medium" },
          { content: "first", status: "completed", priority: "medium" },
          { content: "second", status: "completed", priority: "medium" },
        ],
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "failed-todo",
        title: "todo_write",
        status: "failed",
        rawInput: { todos: [{ content: "failed partial", status: "pending" }] },
        rawOutput: { message: "Native todo failure" },
      },
      {
        sessionUpdate: "tool_call",
        toolCallId: "other",
        title: "read_file",
        status: "completed",
        rawInput: { path: "README.md" },
      },
    ];
    const provider = runAcpProvider({
      id: "grok-plan-approval",
      label: "Grok",
      transformers: [todoPresentation],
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
              if (message.method === "session/prompt") {
                for (const update of updates)
                  incoming.enqueue({
                    jsonrpc: "2.0",
                    method: "session/update",
                    params: { sessionId: "native", update },
                  });
              }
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
    const connection = withTodoWindow(
      await provider.connect({ versions: [1], capabilities: ["prompt.message"] }),
    );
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
          input: { type: "message", content: [{ type: "text", text: "Update tasks" }] },
        },
      });
      await expect
        .poll(() =>
          events.some((event) => event.type === "session.turn" && event.state === "completed"),
        )
        .toBe(true);
      const items = events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
      const plans = items.filter((item) => item.type === "todo");
      expect(plans).toHaveLength(2);
      expect(plans[0].items.map((item) => item.id)).toEqual(["1", "2"]);
      expect(plans[1].items.map((item) => [item.id, item.status])).toEqual([
        ["1", "completed"],
        ["2", "completed"],
      ]);
      const tools = items.filter((item) => item.type === "tool_call");
      expect(tools.filter((item) => item.callId === "native-todo")).toEqual([]);
      expect(tools.find((item) => item.callId === "failed-todo")).toMatchObject({
        name: "todo_write",
        status: "failed",
        error: { message: "Native todo failure" },
        detail: { type: "plain_text" },
      });
      expect(tools.find((item) => item.callId === "other")?.detail.type).toBe("unknown");
    } finally {
      await connection.close();
    }
  });
});
