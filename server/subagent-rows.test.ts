import { describe, expect, it, vi } from "vitest";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { withSubagentRows } from "./subagent-rows.js";
import { activityPresentation, adaptActivities } from "./activity.js";
import type { Activity } from "../shared/activity.js";

type Tool = Extract<ProviderTimelineItem, { type: "tool_call" }>;
const childId = "01a23afe-1e9d-7e93-a84d-75431750e97a";
const otherId = "01a23afe-1e9d-7e93-a84d-75431750e97b";
const launchOutput = (id = childId) => ({
  type: "Text",
  text: `Subagent started in background.\nsubagent_id: ${id}\ndescription: Inspect\n\nUse get_command_or_subagent_output.`,
});
function tool(
  callId: string,
  name = "spawn_subagent",
  input: any = { description: "Inspect" },
  output: any = null,
  status: Tool["status"] = "running",
): Tool {
  const base = {
    type: "tool_call" as const,
    id: callId,
    callId,
    name,
    detail: { type: "unknown" as const, input, output },
  };
  return status === "failed"
    ? { ...base, status, error: output ?? { message: "failed" } }
    : { ...base, status, error: null };
}
function activity(
  id = childId,
  status: Activity["status"] = "running",
  output = "",
  attemptId = "one",
): Activity {
  return { id: `subagent:${id}`, kind: "subagent", title: "Inspect", status, output, attemptId };
}
function harness() {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const source: ProviderConnection = {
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
  const connection = withSubagentRows(source);
  const events: ProviderEvent[] = [];
  const unsubscribe = connection.onEvent((event) => events.push(event));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const item = (item: ProviderTimelineItem, sessionId = "s") =>
    emit({ type: "timeline.item", sessionId, item });
  const snapshots = (items: Activity[], sessionId = "s") =>
    item(
      {
        type: "plugin",
        id: "grok-activities",
        pluginId: "grok-plan-approval",
        kind: "activities",
        version: 1,
        data: { items },
      },
      sessionId,
    );
  const rows = () =>
    events.flatMap((e) =>
      e.type === "timeline.item" &&
      e.item.type === "tool_call" &&
      e.item.detail.type === "plain_text" &&
      e.item.detail.icon === "bot"
        ? [e.item]
        : [],
    );
  const tools = () =>
    events.flatMap((e) =>
      e.type === "timeline.item" && e.item.type === "tool_call" ? [e.item] : [],
    );
  const spawn = (id = childId, callId = "spawn") => {
    item(tool(callId));
    snapshots([activity(id)]);
    item(tool(callId, "[subagent:explorer] Inspect", {}, launchOutput(id), "completed"));
  };
  return {
    source,
    connection,
    events,
    emit,
    item,
    snapshots,
    rows,
    tools,
    spawn,
    unsubscribe,
    listeners,
  };
}

describe("Subagent native conversation projection", () => {
  it("updates one native spawn ID and suppresses repeated pure-child waits", () => {
    const h = harness();
    h.spawn();
    h.item(tool("wait", "get_command_or_subagent_output", { task_ids: [childId] }));
    h.snapshots([activity(childId, "completed", "# Result\n\n- **Done**")]);
    for (const callId of ["wait", "wait2"])
      h.item(
        tool(
          callId,
          "get_command_or_subagent_output",
          { task_ids: [childId] },
          { type: "TaskOutput", Result: { task_id: childId, status: "running", output: "stale" } },
          "completed",
        ),
      );
    h.item(tool("spawn", "[subagent:explorer] Inspect", {}, launchOutput(), "completed"));
    expect(new Set(h.tools().map((r) => r.id))).toEqual(new Set(["spawn"]));
    expect(h.rows()[0]).toMatchObject({ status: "running", detail: { text: "", icon: "bot" } });
    expect(h.rows().at(-1)).toMatchObject({
      type: "tool_call",
      callId: "spawn",
      name: "Subagent: explorer Inspect",
      status: "completed",
      detail: { type: "plain_text", icon: "bot", text: "# Result\n\n- **Done**" },
    });
  });
  it("merges exact child wait results even when activity has not arrived", () => {
    const h = harness();
    h.item(
      tool(
        "a",
        "spawn_subagent",
        { description: "Inspect", subagent_type: "researcher" },
        launchOutput(),
        "completed",
      ),
    );
    h.item(tool("b", "spawn_subagent", {}, launchOutput(otherId), "completed"));
    h.item(
      tool(
        "both",
        "get_command_or_subagent_output",
        { task_ids: [childId, otherId] },
        {
          type: "TaskOutput",
          Result: [
            { task_id: otherId, status: "completed", output: "B" },
            { task_id: childId, status: "completed", output: "A" },
          ],
        },
        "completed",
      ),
    );
    expect(new Set(h.tools().map((t) => t.callId))).toEqual(new Set(["a", "b"]));
    expect(
      h
        .rows()
        .filter((r) => r.id === "a")
        .at(-1),
    ).toMatchObject({ status: "completed", detail: { text: "A" } });
    expect(
      h
        .rows()
        .filter((r) => r.id === "b")
        .at(-1),
    ).toMatchObject({ status: "completed", detail: { text: "B" } });
    h.snapshots([activity(childId, "running", "delayed")]);
    expect(
      h
        .rows()
        .filter((r) => r.id === "a")
        .at(-1),
    ).toMatchObject({ detail: { text: "A" } });
  });
  it("buffers partial wait inputs until classification and retains already-visible mixed/unknown waits", () => {
    const h = harness();
    h.spawn();
    h.item(tool("partial", "get_command_or_subagent_output", {}));
    expect(h.tools().some((t) => t.callId === "partial")).toBe(false);
    h.item(tool("partial", "get_command_or_subagent_output", { task_ids: [childId] }));
    h.item(
      tool(
        "partial",
        "[subagent:explorer] Inspect",
        { task_ids: [childId] },
        { type: "TaskOutput", Result: { status: "running", output: "Wait instructions" } },
        "completed",
      ),
    );
    expect(h.tools().some((t) => t.callId === "partial")).toBe(false);
    for (const [id, ids] of [
      ["mixed", [childId, "terminal"]],
      ["unknown", [otherId]],
      ["empty", []],
    ] as const) {
      h.item(tool(id, "get_command_or_subagent_output", { task_ids: ids }));
      h.item(
        tool(
          id,
          "[subagent] Wait",
          { task_ids: [childId] },
          { type: "TaskOutput", Result: { output: "Readable" } },
          "completed",
        ),
      );
      const last = h
        .tools()
        .filter((t) => t.callId === id)
        .at(-1);
      expect(last).toMatchObject({
        name: "Task output",
        detail: { type: "plain_text", text: "Readable" },
      });
    }
    expect(h.rows().at(-1)).toMatchObject({ status: "running", detail: { text: "" } });
  });
  it("preserves failed and canceled waits and identity including metadata/revertToken", () => {
    const h = harness();
    h.spawn();
    for (const status of ["failed", "canceled"] as const) {
      h.item(tool(status, "get_command_or_subagent_output", { task_ids: [childId] }));
      h.item({
        ...tool(status, "Waiting", {}, { message: "Wait interrupted" }, status),
        metadata: { check: true },
        revertToken: "token",
      });
      expect(h.tools().at(-1)).toMatchObject({
        id: status,
        callId: status,
        status,
        metadata: { check: true },
        revertToken: "token",
        detail: { type: "plain_text", text: "Wait interrupted" },
      });
    }
    expect(h.rows().at(-1)).toMatchObject({ status: "running" });
  });
  it("flushes unresolved waits on every turn/session boundary and close", async () => {
    const boundaries: ProviderEvent[] = [
      { type: "session.turn", sessionId: "s", turnId: "t", state: "completed" },
      { type: "session.turn", sessionId: "s", turnId: "t", state: "failed" },
      { type: "session.turn", sessionId: "s", turnId: "t", state: "canceled" },
      { type: "session.closed", sessionId: "s" },
      { type: "session.runtime_failed", sessionId: "s", error: { message: "closed" } },
    ];
    for (const boundary of boundaries) {
      const h = harness();
      h.item(tool("partial", "get_command_or_subagent_output", {}));
      expect(h.tools()).toHaveLength(0);
      h.emit(boundary);
      expect(h.tools()).toMatchObject([{ id: "partial", detail: { type: "plain_text" } }]);
      expect(h.events.at(-1)).toBe(boundary);
      await h.connection.close();
    }
    const h = harness();
    h.item(tool("partial", "get_command_or_subagent_output", {}));
    await h.connection.close();
    expect(h.tools()).toHaveLength(1);
  });
  it("keeps foreground results/launch failures and does not match quoted child IDs", () => {
    const h = harness();
    h.item(
      tool(
        "fg",
        "spawn_subagent",
        { description: "Foreground" },
        { type: "Text", text: `# Answer\nsubagent_id: ${childId}` },
        "completed",
      ),
    );
    h.snapshots([activity(childId, "completed", "Unrelated")]);
    expect(h.rows().at(-1)).toMatchObject({
      status: "completed",
      detail: { text: `# Answer\nsubagent_id: ${childId}` },
    });
    h.item(tool("failed", "spawn_subagent", {}, { message: "Permission denied" }, "failed"));
    expect(h.rows().at(-1)).toMatchObject({
      status: "failed",
      error: { message: "Permission denied" },
      detail: { text: "Permission denied" },
    });
    h.item(tool("cancel", "spawn_subagent", {}, null, "canceled"));
    expect(h.rows().at(-1)).toMatchObject({
      status: "canceled",
      detail: { text: "Subagent launch interrupted." },
    });
  });
  it("isolates child attempts, mismatched result IDs and terminal output", () => {
    const h = harness();
    h.spawn();
    h.item(
      tool(
        "wrong",
        "get_command_or_subagent_output",
        { task_ids: [childId] },
        { type: "TaskOutput", Result: { task_id: otherId, status: "completed", output: "Wrong" } },
        "completed",
      ),
    );
    h.item(
      tool(
        "retry",
        "get_command_or_subagent_output",
        { task_ids: [childId] },
        {
          type: "TaskOutput",
          Result: {
            task_id: childId,
            attempt_id: "two",
            status: "completed",
            output: "Wrong attempt",
          },
        },
        "completed",
      ),
    );
    expect(h.rows().at(-1)).toMatchObject({ status: "running", detail: { text: "" } });
    h.snapshots([activity(childId, "completed", "Final")]);
    h.snapshots([activity(childId, "running", "Delayed")]);
    h.snapshots([activity(childId, "completed", "New attempt", "two")]);
    expect(h.rows().at(-1)).toMatchObject({ status: "completed", detail: { text: "Final" } });
    h.item(tool("spawn", "spawn_subagent", {}, { message: "Launch failed" }, "failed"));
    h.snapshots([activity(childId, "completed", "Must stay failed")]);
    expect(h.rows().at(-1)).toMatchObject({ status: "failed", detail: { text: "Launch failed" } });
  });
  it("preserves unconfirmed result shapes and empty outputs as native details", () => {
    const h = harness();
    h.spawn();
    h.item(
      tool(
        "unconfirmed",
        "get_command_or_subagent_output",
        { task_ids: [childId] },
        {
          type: "TaskOutput",
          Result: { task_id: childId, output: "Unconfirmed result" },
        },
        "completed",
      ),
    );
    expect(h.tools().at(-1)).toMatchObject({
      id: "unconfirmed",
      detail: { type: "plain_text", text: "Unconfirmed result" },
    });
    h.item(
      tool(
        "empty-output",
        "get_command_or_subagent_output",
        { task_ids: ["unknown"] },
        {
          type: "TaskOutput",
          Result: { status: "completed", output: "" },
        },
        "completed",
      ),
    );
    expect(h.tools().at(-1)).toMatchObject({ detail: { type: "plain_text", text: "" } });
    h.item(
      tool(
        "malformed",
        "Task output",
        {},
        { type: "TaskOutput", Result: "Unknown result" },
        "completed",
      ),
    );
    expect(h.tools().at(-1)?.detail.type).toBe("plain_text");
  });
  it("keeps Activity synchronized with a terminal wait result and ignores delayed progress", () => {
    const h = harness();
    h.spawn();
    h.item(
      tool(
        "final",
        "get_command_or_subagent_output",
        { task_ids: [childId] },
        {
          type: "TaskOutput",
          Result: { task_id: childId, status: "completed", output: "# Final" },
        },
        "completed",
      ),
    );
    h.snapshots([activity(childId, "running", "stale")]);
    const snapshots = h.events.flatMap((event) =>
      event.type === "timeline.item" &&
      event.item.type === "plugin" &&
      event.item.kind === "activities"
        ? [event.item]
        : [],
    );
    expect(snapshots.at(-1)?.data).toMatchObject({
      items: [{ id: `subagent:${childId}`, status: "completed", output: "# Final" }],
    });
    expect(h.rows().at(-1)).toMatchObject({ status: "completed", detail: { text: "# Final" } });
  });
  it("bounds fallback Activity output without splitting UTF-8 characters", () => {
    const h = harness();
    h.spawn();
    h.item(
      tool(
        "long",
        "get_command_or_subagent_output",
        { task_ids: [childId] },
        {
          type: "TaskOutput",
          Result: { task_id: childId, status: "completed", output: "中".repeat(6000) },
        },
        "completed",
      ),
    );
    const snapshot = h.events
      .filter(
        (event) =>
          event.type === "timeline.item" &&
          event.item.type === "plugin" &&
          event.item.kind === "activities",
      )
      .at(-1);
    const data =
      snapshot?.type === "timeline.item" && snapshot.item.type === "plugin"
        ? (snapshot.item.data as { items: Activity[] })
        : undefined;
    expect(Buffer.byteLength(data!.items[0].output)).toBeLessThanOrEqual(16_384);
    expect(data!.items[0].output).not.toContain("�");
    expect(h.rows().at(-1)).toMatchObject({ detail: { text: "中".repeat(6000) } });
  });
  it("uses native shell for confirmed ordinary commands and preserves logs literally", () => {
    const h = harness();
    h.item(
      tool(
        "cmd",
        "get_command_or_subagent_output",
        { task_ids: ["terminal"] },
        {
          type: "TaskOutput",
          Result: {
            task_id: "terminal",
            command: "printf output",
            status: "completed",
            output: '{"message":"literal"}\n# log\nÄù',
            exit_code: 1,
          },
        },
        "completed",
      ),
    );
    expect(h.tools().at(-1)).toMatchObject({
      id: "cmd",
      status: "completed",
      detail: {
        type: "shell",
        command: "printf output",
        output: '{"message":"literal"}\n# log\nÄù',
        exitCode: 1,
      },
    });
    h.spawn();
    h.item(
      tool(
        "mixed",
        "get_command_or_subagent_output",
        { task_ids: [childId, "terminal"] },
        { type: "TaskOutput", Result: { command: "printf output", output: "Mixed" } },
        "completed",
      ),
    );
    expect(h.tools().at(-1)?.detail.type).toBe("plain_text");
  });
  it("marks replay uncertainty in text while preserving real invocation status", async () => {
    const h = harness();
    await h.connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "s",
      history: "replay",
      config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    h.spawn();
    expect(h.rows().at(-1)).toMatchObject({
      status: "completed",
      detail: { text: "背景狀態待確認" },
    });
    h.snapshots([activity(childId, "completed", "Historical result")]);
    expect(h.rows().at(-1)).toMatchObject({
      status: "completed",
      detail: { text: "Historical result" },
    });
  });
  it("isolates sessions, preserves ordinary tools/messages/actions and releases subscriptions", async () => {
    const h = harness();
    h.spawn();
    h.snapshots([activity(childId, "completed", "Other session")], "other");
    expect(h.rows().at(-1)).toMatchObject({ status: "running" });
    const ordinary = tool("read", "Read");
    h.item(ordinary);
    expect(h.tools().at(-1)).toBe(ordinary);
    const reminder: ProviderTimelineItem = {
      type: "user_message",
      id: "reminder",
      text: "<system-reminder>Background task completed</system-reminder>",
    };
    h.item(reminder);
    expect(h.events.at(-1)).toMatchObject({ item: reminder });
    const failed: ProviderEvent = {
      type: "session.runtime_failed",
      sessionId: "s",
      error: { message: "closed" },
    };
    h.emit(failed);
    expect(h.rows().at(-1)).toMatchObject({
      status: "completed",
      detail: { text: "背景狀態待確認" },
    });
    expect(h.events.at(-1)).toBe(failed);
    const input = { type: "session.interrupt" as const, requestId: "stop", sessionId: "s" };
    await h.connection.send(input);
    expect(h.source.send).toHaveBeenCalledWith(input);
    expect(h.connection.capabilities).toBe(h.source.capabilities);
    const error = new Error("Transport failed");
    vi.mocked(h.source.send).mockRejectedValueOnce(error);
    await expect(h.connection.send(input)).rejects.toBe(error);
    h.unsubscribe();
    const count = h.events.length;
    h.item(tool("unused"));
    expect(h.events).toHaveLength(count);
    await h.connection.close();
    expect(h.listeners.size).toBe(0);
    expect(h.source.close).toHaveBeenCalledOnce();
  });
});

it("projects actual public ACP spawn/wait frames and keeps native activity events intact", async () => {
  const wire: AcpStreamMessage[] = [];
  const provider = runAcpProvider({
    id: "grok-plan-approval",
    label: "Grok",
    transformers: [activityPresentation],
    connector: () => {
      let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
      return adaptActivities({
        readable: new ReadableStream<AcpStreamMessage>({
          start(c) {
            incoming = c;
          },
        }),
        writable: new WritableStream<AcpStreamMessage>({
          write(message) {
            wire.push(message);
            if (!("method" in message) || !("id" in message)) return;
            const emit = (update: object, method = "session/update") =>
              incoming.enqueue({ jsonrpc: "2.0", method, params: { sessionId: "native", update } });
            if (message.method === "session/prompt") {
              emit({
                sessionUpdate: "tool_call",
                toolCallId: "spawn",
                title: "spawn_subagent",
                kind: "other",
                status: "in_progress",
                rawInput: { description: "Inspect", subagent_type: "explorer" },
              });
              emit(
                {
                  sessionUpdate: "subagent_spawned",
                  subagent_id: childId,
                  attempt_id: "one",
                  description: "Inspect",
                },
                "_x.ai/session_notification",
              );
              emit({
                sessionUpdate: "tool_call_update",
                toolCallId: "spawn",
                title: "[subagent:explorer] Inspect",
                status: "completed",
                rawOutput: launchOutput(),
              });
              emit({
                sessionUpdate: "tool_call",
                toolCallId: "wait",
                title: "get_command_or_subagent_output",
                status: "in_progress",
                rawInput: { task_ids: [childId], timeout_ms: 10000 },
              });
              emit(
                {
                  sessionUpdate: "subagent_finished",
                  subagent_id: childId,
                  attempt_id: "one",
                  status: "completed",
                  output: "# Evidence\n\n**Verified**",
                },
                "_x.ai/session_notification",
              );
              emit({
                sessionUpdate: "tool_call_update",
                toolCallId: "wait",
                title: "[subagent:explorer] Inspect",
                status: "completed",
                rawOutput: {
                  type: "TaskOutput",
                  Result: { task_id: childId, output: "Wrapped result" },
                },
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
      });
    },
  });
  const connection = withSubagentRows(
    await provider.connect({ versions: [1], capabilities: ["prompt.message", "timeline.plugin"] }),
  );
  const events: ProviderEvent[] = [];
  connection.onEvent((e) => events.push(e));
  try {
    await connection.send({
      type: "session.open",
      requestId: "open",
      sessionId: "s",
      history: "skip",
      config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: false },
    });
    await expect.poll(() => events.some((e) => e.type === "session.opened")).toBe(true);
    await connection.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "prompt",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "Inspect" }] },
      },
    });
    await expect
      .poll(() => events.some((e) => e.type === "session.turn" && e.state === "completed"))
      .toBe(true);
    const items = events.flatMap((e) => (e.type === "timeline.item" ? [e.item] : []));
    expect(items.filter((i) => i.type === "tool_call").every((i) => i.id === "spawn")).toBe(true);
    const rows = items.filter((i) => i.type === "tool_call");
    expect(new Set(rows.map((i) => i.id))).toEqual(new Set(["spawn"]));
    expect(rows.at(-1)).toMatchObject({
      status: "completed",
      name: "Subagent: explorer Inspect",
      detail: { type: "plain_text", icon: "bot", text: "# Evidence\n\n**Verified**" },
    });
    expect(items.filter((i) => i.type === "plugin" && i.kind === "activities")).toHaveLength(2);
    expect(wire.some((m) => "method" in m && m.method === "session/prompt")).toBe(true);
  } finally {
    await connection.close();
  }
});
