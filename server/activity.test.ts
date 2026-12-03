import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { adaptActivities, activityPresentation } from "./activity.js";
import { activitiesSchema } from "../shared/activity.js";

function harness() {
  let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
  const sent: AcpStreamMessage[] = [];
  const messages: AcpStreamMessage[] = [];
  const stream = adaptActivities({
    readable: new ReadableStream({
      start(c) {
        incoming = c;
      },
    }),
    writable: new WritableStream({
      write(message) {
        sent.push(message);
      },
    }),
  });
  const reader = stream.readable.getReader();
  const writer = stream.writable.getWriter();
  const drained = (async () => {
    while (true) {
      const next = await reader.read();
      if (next.done) return;
      messages.push(next.value);
    }
  })();
  const emit = (update: Record<string, unknown>, sessionId = "native") =>
    incoming.enqueue({
      jsonrpc: "2.0",
      method: "_x.ai/session_notification",
      params: { sessionId, update },
    });
  const snapshots = () =>
    messages.flatMap((message) => {
      if (!("method" in message) || message.method !== "_grok_plugin/activities") return [];
      return [activitiesSchema.parse(message.params)];
    });
  return {
    incoming,
    sent,
    messages,
    stream,
    writer,
    emit,
    snapshots,
    async ready() {
      await writer.write({
        jsonrpc: "2.0",
        id: 1,
        method: "session/new",
        params: { cwd: "/workspace", mcpServers: [] },
      });
      incoming.enqueue({ jsonrpc: "2.0", id: 1, result: { sessionId: "native" } });
      await vi.waitFor(() => expect(messages).toHaveLength(1));
    },
    async close() {
      await reader.cancel();
      await drained;
    },
  };
}

describe("Grok background activity", () => {
  it("keeps todo separate, isolates children, and preserves raw RPC IDs", async () => {
    const h = harness();
    try {
      await h.ready();
      const plan: AcpStreamMessage = {
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "native", update: { sessionUpdate: "plan", entries: [] } },
      };
      h.incoming.enqueue(plan);
      h.emit(
        {
          sessionUpdate: "background_tasks",
          tasks: [{ task_id: "child-task", status: "running" }],
        },
        "child",
      );
      h.emit({ sessionUpdate: "background_tasks", tasks: "invalid" });
      h.emit({
        sessionUpdate: "task_backgrounded",
        task_id: "a",
        command: "sleep 3",
        description: "Build",
      });
      await vi.waitFor(() => expect(h.snapshots()).toHaveLength(1));
      expect(h.snapshots()[0].items).toEqual([
        {
          id: "task:a",
          kind: "command",
          title: "Build",
          command: "sleep 3",
          status: "running",
          output: "",
        },
      ]);
      expect(h.messages).toContainEqual(plan);
      const permission: AcpStreamMessage = {
        jsonrpc: "2.0",
        id: 10,
        method: "session/request_permission",
        params: { sessionId: "native" },
      };
      h.incoming.enqueue(permission);
      await vi.waitFor(() => expect(h.messages).toContainEqual(permission));
      await h.writer.write({ jsonrpc: "2.0", id: 10, result: { outcome: "cancelled" } });
      expect(h.sent.at(-1)).toMatchObject({ id: 10, result: { outcome: "cancelled" } });
    } finally {
      await h.close();
    }
  });

  it("updates monitors, completion, exit codes and missing running snapshots without duplicating items", async () => {
    const h = harness();
    try {
      await h.ready();
      h.emit({
        sessionUpdate: "task_backgrounded",
        task_id: "m",
        monitor_description: "Watch tests",
      });
      h.emit({ sessionUpdate: "monitor_event", task_id: "m", event_text: "first result" });
      h.emit({
        sessionUpdate: "task_completed",
        task_snapshot: {
          task_id: "m",
          kind: "monitor",
          completed: true,
          output: "final result",
          exit_code: 1,
        },
      });
      h.emit({
        sessionUpdate: "background_tasks",
        tasks: [{ task_id: "m", kind: "monitor", status: "completed" }],
      });
      await vi.waitFor(() => expect(h.snapshots()).toHaveLength(4));
      expect(h.snapshots()[1].items[0].output).toBe("first result\n");
      expect(h.snapshots().at(-1)?.items).toEqual([
        expect.objectContaining({
          id: "task:m",
          kind: "monitor",
          status: "failed",
          output: "final result",
          exitCode: 1,
        }),
      ]);
      h.emit({ sessionUpdate: "background_tasks", tasks: [{ task_id: "a", status: "running" }] });
      h.emit({ sessionUpdate: "background_tasks", tasks: [] });
      await vi.waitFor(() =>
        expect(
          h
            .snapshots()
            .at(-1)
            ?.items.find((item) => item.id === "task:a")?.status,
        ).toBe("unknown"),
      );
    } finally {
      await h.close();
    }
  });

  it("tracks subagent attempts, progress, final output and rejects stale finishes", async () => {
    const h = harness();
    try {
      await h.ready();
      const base = { subagent_id: "child", attempt_id: "one" };
      h.emit({ sessionUpdate: "subagent_spawned", ...base, description: "Review" });
      h.emit({
        sessionUpdate: "subagent_progress",
        ...base,
        turn_count: 2,
        tool_call_count: 3,
        duration_ms: 2100,
      });
      h.emit({ sessionUpdate: "subagent_finished", ...base, status: "completed", output: "OK" });
      h.emit({ sessionUpdate: "subagent_progress", ...base, output: "delayed progress" });
      h.emit({ sessionUpdate: "subagent_spawned", ...base });
      h.emit({
        sessionUpdate: "subagent_spawned",
        ...base,
        attempt_id: "two",
        description: "Follow-up",
      });
      h.emit({ sessionUpdate: "subagent_finished", ...base, status: "failed", output: "stale" });
      await vi.waitFor(() => expect(h.snapshots()).toHaveLength(4));
      expect(h.snapshots()[1].items[0].progress).toBe("2 turns · 3 tools · 2s");
      expect(h.snapshots()[2].items[0]).toMatchObject({
        status: "completed",
        output: "OK",
        attemptId: "one",
      });
      expect(h.snapshots()[3].items).toEqual([
        expect.objectContaining({ kind: "subagent", title: "Follow-up", status: "running" }),
      ]);
    } finally {
      await h.close();
    }
  });

  it("tails only the current session's terminal log while live and stops at completion", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-activity-test-"));
    const directory = join(root, "native", "terminal");
    await mkdir(directory, { recursive: true });
    const file = join(directory, "task.log");
    await writeFile(file, "x".repeat(20000) + "LIVE_OUTPUT");
    const h = harness();
    try {
      await h.ready();
      h.emit({ sessionUpdate: "task_backgrounded", task_id: "a", output_file: file });
      h.emit({
        sessionUpdate: "task_backgrounded",
        task_id: "b",
        output_file: join(root, "other", "terminal", "task.log"),
      });
      await vi.waitFor(
        () => expect(h.snapshots().at(-1)?.items[0].output).toContain("LIVE_OUTPUT"),
        { timeout: 3000 },
      );
      expect(h.snapshots().at(-1)?.items[0].output).toHaveLength(16384);
      expect(h.snapshots().at(-1)?.items[1].output).toBe("");
      h.emit({
        sessionUpdate: "task_completed",
        task_snapshot: { task_id: "a", output: "FINAL", exit_code: 0 },
      });
      await vi.waitFor(() =>
        expect(
          h
            .snapshots()
            .at(-1)
            ?.items.find((item) => item.id === "task:a")?.output,
        ).toBe("FINAL"),
      );
      await writeFile(file, "SHOULD_NOT_REPLACE_FINAL");
      await new Promise((resolve) => setTimeout(resolve, 1100));
      expect(
        h
          .snapshots()
          .at(-1)
          ?.items.find((item) => item.id === "task:a")?.output,
      ).toBe("FINAL");
    } finally {
      await h.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("retains live work and only the latest twenty finished results", async () => {
    const h = harness();
    try {
      await h.ready();
      h.emit({ sessionUpdate: "task_backgrounded", task_id: "live" });
      for (let i = 0; i < 25; i++)
        h.emit({
          sessionUpdate: "task_completed",
          task_snapshot: { task_id: String(i), exit_code: 0 },
        });
      h.emit({
        sessionUpdate: "background_tasks",
        tasks: [
          { task_id: "24", status: "running" },
          { task_id: "live", status: "running" },
        ],
      });
      await vi.waitFor(() => expect(h.snapshots()).toHaveLength(27));
      const items = h.snapshots().at(-1)!.items;
      expect(items).toHaveLength(21);
      expect(items.find((item) => item.id === "task:live")?.status).toBe("running");
      expect(items.find((item) => item.id === "task:24")?.status).toBe("completed");
      expect(items.some((item) => item.id === "task:0")).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("keeps an unspecified completion result unknown and distinguishes signals and cancellation", async () => {
    const h = harness();
    try {
      await h.ready();
      h.emit({ sessionUpdate: "task_completed", task_snapshot: { task_id: "unknown" } });
      h.emit({
        sessionUpdate: "task_completed",
        task_snapshot: { task_id: "signal", signal: "SIGTERM" },
      });
      h.emit({
        sessionUpdate: "task_completed",
        task_snapshot: { task_id: "killed", explicitly_killed: true },
      });
      await vi.waitFor(() => expect(h.snapshots()).toHaveLength(3));
      expect(
        h
          .snapshots()
          .at(-1)!
          .items.map((item) => item.status),
      ).toEqual(["unknown", "failed", "cancelled"]);
    } finally {
      await h.close();
    }
  });

  it("marks unmatched replayed work unknown after a fresh native load", async () => {
    const h = harness();
    try {
      await h.writer.write({
        jsonrpc: "2.0",
        id: 2,
        method: "session/load",
        params: { sessionId: "native", cwd: "/workspace", mcpServers: [] },
      });
      h.emit({ sessionUpdate: "task_backgrounded", task_id: "old" });
      h.emit({ sessionUpdate: "subagent_spawned", subagent_id: "old-child", attempt_id: "one" });
      h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
      await vi.waitFor(() => expect(h.snapshots()).toHaveLength(3));
      expect(
        h
          .snapshots()
          .at(-1)!
          .items.map((item) => item.status),
      ).toEqual(["unknown", "unknown"]);
      h.emit({
        sessionUpdate: "background_tasks",
        tasks: [{ task_id: "live", status: "running" }],
      });
      await vi.waitFor(() =>
        expect(
          h
            .snapshots()
            .at(-1)!
            .items.find((item) => item.id === "task:live")?.status,
        ).toBe("running"),
      );
    } finally {
      await h.close();
    }
  });

  it("keeps resident background work running across a mode-switch load", async () => {
    const h = harness();
    try {
      await h.ready();
      h.emit({ sessionUpdate: "task_backgrounded", task_id: "live" });
      await h.writer.write({
        jsonrpc: "2.0",
        id: 2,
        method: "session/load",
        params: { sessionId: "native", cwd: "/workspace", mcpServers: [] },
      });
      h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
      await vi.waitFor(() =>
        expect(h.messages).toContainEqual({ jsonrpc: "2.0", id: 2, result: {} }),
      );
      expect(h.snapshots().at(-1)!.items[0].status).toBe("running");
    } finally {
      await h.close();
    }
  });

  it("marks live work unknown on process exit and closes the source", async () => {
    const h = harness();
    await h.ready();
    h.emit({ sessionUpdate: "task_backgrounded", task_id: "a" });
    h.incoming.close();
    await vi.waitFor(() => expect(h.snapshots().at(-1)?.items[0].status).toBe("unknown"));
  });

  it("delivers native extension updates through the public SDK with the boundary session", async () => {
    let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
    const events: ProviderEvent[] = [];
    const connection = await runAcpProvider({
      id: "grok-plan-approval",
      label: "Grok",
      transformers: [activityPresentation],
      connector: () =>
        adaptActivities({
          readable: new ReadableStream({
            start(c) {
              incoming = c;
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
                      : { sessionId: "native" },
                });
            },
          }),
        }),
    }).connect({ versions: [1], capabilities: ["timeline.plugin"] });
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "boundary",
        history: "skip",
        config: { cwd: "/workspace", env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await vi.waitFor(() => expect(events.some((e) => e.type === "session.opened")).toBe(true));
      incoming.enqueue({
        jsonrpc: "2.0",
        method: "_x.ai/task_backgrounded",
        params: {
          sessionId: "native",
          update: { sessionUpdate: "task_backgrounded", task_id: "a", command: "sleep 1" },
        },
      });
      await vi.waitFor(() =>
        expect(events.find((event) => event.type === "timeline.item")).toMatchObject({
          sessionId: "boundary",
          item: {
            type: "plugin",
            id: "grok-activities",
            kind: "activities",
            data: { items: [expect.objectContaining({ id: "task:a", status: "running" })] },
          },
        }),
      );
    } finally {
      await connection.close();
    }
  });
});
