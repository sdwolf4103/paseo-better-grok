import { describe, expect, it, vi } from "vitest";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { withGrokTasks } from "./tasks.js";
import { savedTasks, type Task } from "../shared/tasks.js";

const task = (id: string, status: Task["status"] = "pending", text = id): Task => ({
  id,
  text,
  status,
  completed: status === "completed",
});
function harness() {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const native: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "timeline.plugin"],
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const connection = withGrokTasks(native);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const plan = (items: Task[], sessionId = "s") =>
    emit({ type: "timeline.item", sessionId, item: { type: "todo", id: "acp-plan", items } });
  const tool = (callId: string, sessionId = "s") =>
    emit({
      type: "timeline.item",
      sessionId,
      item: {
        type: "tool_call",
        id: callId,
        callId,
        name: "todo_write",
        status: "running",
        error: null,
        detail: { type: "plain_text", text: "Updating plan" },
      },
    });
  const rows = () =>
    events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
  const data = () => rows().map((row) => savedTasks(row));
  return { native, connection, events, emit, plan, tool, rows, data, listeners };
}

describe("Grok task history", () => {
  it("keeps complete snapshots in the control and immutable operation-only history", () => {
    const h = harness();
    h.tool("create");
    h.plan([task("0", "in_progress"), task("1")]);
    const first = structuredClone(h.rows()[0]);
    h.plan([task("0", "in_progress"), task("1")]);
    expect(h.rows()).toHaveLength(1);
    h.tool("finish-first");
    h.plan([task("0", "completed"), task("1", "in_progress")]);
    expect(h.data()[1]?.changes).toEqual(["Completed: 0", "Started: 1"]);
    h.tool("finish-second");
    h.plan([task("0", "completed"), task("1", "completed")]);
    expect(h.data()[2]?.changes).toEqual(["Completed: 1"]);
    expect(h.data()[2]?.items).toHaveLength(2);
    expect(h.data()[0]?.changes).toEqual(["Created 2 tasks"]);
    expect(h.rows()[0]).toEqual(first);
    expect(new Set(h.rows().map((item) => item.id)).size).toBe(3);
    expect(h.rows().every((item) => item.type === "plugin")).toBe(true);
  });

  it("windows completed work, handles renamed IDs, reopen and empty state", () => {
    const h = harness();
    h.plan([task("0", "completed"), task("1")]);
    expect(h.data()[0]?.items.map((item) => item.id)).toEqual(["1"]);
    h.plan([task("0", "completed"), task("1", "completed")]);
    h.plan([task("0", "completed"), task("1", "completed"), task("2")]);
    expect(h.data()[2]?.items.map((item) => item.id)).toEqual(["2"]);
    expect(h.data()[2]?.changes).toEqual(["Added: 2"]);
    h.plan([task("0", "pending", "renamed"), task("1", "completed"), task("2")]);
    expect(h.data()[3]?.changes).toEqual(["Added: renamed", "Added: 1"]);
    h.plan([]);
    expect(h.data().at(-1)).toEqual({ items: [], changes: ["Tasks cleared"] });
    h.plan([task("9", "in_progress")]);
    expect(h.data().at(-1)?.changes).toEqual(["Created 1 task"]);
  });

  it("gives anchored and unanchored full replays stable IDs with immutable payloads", () => {
    const run = (anchored: boolean) => {
      const h = harness();
      if (anchored) h.tool("create");
      h.plan([task("0"), task("1")]);
      if (anchored) h.tool("finish");
      h.plan([task("0", "completed"), task("1")]);
      return h.rows();
    };
    for (const anchored of [true, false]) expect(run(anchored)).toEqual(run(anchored));
    const rows = run(true);
    const partial = harness();
    partial.tool("finish");
    partial.plan([task("0", "completed"), task("1")]);
    const combined = [...rows, ...partial.rows()];
    const byId = new Map<string, ProviderTimelineItem>();
    for (const row of combined) {
      if (byId.has(row.id)) expect(row).toEqual(byId.get(row.id));
      byId.set(row.id, row);
    }
    expect(savedTasks(rows[1])?.changes).toEqual(["Completed: 0"]);
  });

  it("preserves repeated unanchored transitions in chronological order", () => {
    const h = harness();
    h.plan([task("0"), task("1")]);
    h.plan([task("0", "completed"), task("1")]);
    h.plan([task("0"), task("1")]);
    h.plan([task("0", "completed"), task("1")]);
    expect(new Set(h.rows().map((row) => row.id)).size).toBe(4);
    expect(h.data().at(-1)?.changes).toEqual(["Completed: 0"]);
  });

  it("hydrates skip-history reopens until ready, then reports only the next change", async () => {
    const h = harness();
    const input = {
      type: "session.open" as const,
      requestId: "open",
      sessionId: "s",
      history: "skip" as const,
      config: { cwd: "/tmp", env: {}, mcpServers: {}, settings: {}, persist: false },
      persistence: { version: 1, data: { sessionId: "native" } },
    };
    await h.connection.send(input);
    expect(h.native.send).toHaveBeenCalledWith({ ...input, history: "replay" });
    h.tool("create");
    h.plan([task("0"), task("1")]);
    h.emit({
      type: "timeline.item",
      sessionId: "s",
      item: { type: "assistant_message", id: "old-reply", text: "Old reply" },
    });
    h.emit({
      type: "session.opened",
      requestId: "open",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/tmp",
    });
    h.plan([task("0", "completed"), task("1")]);
    expect(h.rows()).toEqual([]);
    h.emit({ type: "session.ready", requestId: "open", sessionId: "s" });
    h.tool("finish");
    h.plan([task("0", "completed"), task("1", "completed")]);
    expect(h.data()).toEqual([
      { items: [task("0", "completed"), task("1", "completed")], changes: ["Completed: 1"] },
    ]);
    expect(h.events.some((event) => event.type === "session.ready")).toBe(true);
    await h.connection.close();
    expect(h.listeners.size).toBe(0);
    expect(h.native.close).toHaveBeenCalledOnce();
  });

  it("isolates sessions and preserves unrelated native rows, failures and cancellation", async () => {
    const h = harness();
    h.plan([task("0")], "a");
    h.plan([task("0", "completed")], "b");
    expect(h.data()[1]?.items).toEqual([]);
    h.plan([task("0", "completed")], "a");
    expect(h.data()[2]?.changes).toEqual(["Completed: 0"]);
    const failed: ProviderEvent = {
      type: "timeline.item",
      sessionId: "a",
      item: {
        type: "tool_call",
        id: "bad",
        callId: "bad",
        name: "todo_write",
        status: "failed",
        error: { message: "Failed" },
        detail: { type: "plain_text", text: "Failed" },
      },
    };
    h.emit(failed);
    expect(h.events.at(-1)).toBe(failed);
    h.emit({ type: "session.runtime_failed", sessionId: "a", error: { message: "Closed" } });
    h.plan([task("0", "completed")], "a");
    expect(h.data().at(-1)?.items).toEqual([]);
    const stop = { type: "session.interrupt" as const, requestId: "stop", sessionId: "s" };
    await h.connection.send(stop);
    expect(h.native.send).toHaveBeenCalledWith(stop);
    await h.connection.close();
  });
});

it("hydrates Tasks through the public SDK on skip-history load without replaying saved messages", async () => {
  const { runAcpProvider } = await import("@getpaseo/plugin/server/acp");
  type Message = import("@getpaseo/plugin/server/acp").AcpStreamMessage;
  const provider = runAcpProvider({
    id: "grok-plan-approval",
    label: "Grok",
    connector: () => {
      let incoming!: ReadableStreamDefaultController<Message>;
      const update = (value: Record<string, unknown>) =>
        incoming.enqueue({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "native", update: value },
        });
      const plan = (completed: boolean) =>
        update({
          sessionUpdate: "plan",
          entries: [
            {
              content: "first",
              priority: "medium",
              status: completed ? "completed" : "in_progress",
            },
            { content: "second", priority: "medium", status: "pending" },
          ],
        });
      return {
        readable: new ReadableStream<Message>({
          start(controller) {
            incoming = controller;
          },
        }),
        writable: new WritableStream<Message>({
          write(message) {
            if (!("method" in message) || !("id" in message)) return;
            if (message.method === "session/load") {
              update({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Old saved reply" },
              });
              plan(false);
            }
            if (message.method === "session/prompt") plan(true);
            incoming.enqueue({
              jsonrpc: "2.0",
              id: message.id,
              result:
                message.method === "initialize"
                  ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
                  : message.method === "session/prompt"
                    ? { stopReason: "end_turn" }
                    : {},
            });
          },
        }),
      };
    },
  });
  const connection = withGrokTasks(
    await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "timeline.plugin", "session.persistence"],
    }),
  );
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  try {
    await connection.send({
      type: "session.open",
      requestId: "load",
      sessionId: "s",
      history: "skip",
      config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: false },
      persistence: { version: 1, data: { sessionId: "native" } },
    });
    await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);
    expect(events.filter((event) => event.type === "timeline.item")).toEqual([]);
    await connection.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "prompt",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Complete first" }] },
      },
    });
    await expect
      .poll(() =>
        events.some((event) => event.type === "session.turn" && event.state === "completed"),
      )
      .toBe(true);
    const data = events.flatMap((event) =>
      event.type === "timeline.item" ? [savedTasks(event.item)].filter(Boolean) : [],
    );
    expect(data).toEqual([
      {
        items: [task("0", "completed", "first"), task("1", "pending", "second")],
        changes: ["Completed: first"],
      },
    ]);
  } finally {
    await connection.close();
  }
});
