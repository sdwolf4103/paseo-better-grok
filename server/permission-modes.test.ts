import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionMode } from "./session-mode.js";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import {
  adaptPermissionModes,
  permissionModePresentation,
  permissionModes,
} from "./permission-modes.js";
import { adaptPlanRequests } from "./plan-transport.js";
import { adaptActivities } from "./activity.js";

function harness(
  restoreMode?: (cwd: string, sessionId: string) => Promise<"grok-ask" | "grok-always">,
) {
  let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
  const sent: AcpStreamMessage[] = [];
  const stream = adaptPermissionModes(
    {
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
    },
    restoreMode,
  );
  return {
    incoming,
    sent,
    reader: stream.readable.getReader(),
    writer: stream.writable.getWriter(),
  };
}
const open = {
  jsonrpc: "2.0",
  id: 1,
  method: "session/new",
  params: {
    cwd: "/workspace",
    mcpServers: [],
    _meta: { systemPrompt: "Keep", yoloMode: true, autoMode: true },
  },
} as const;
async function opened(h: ReturnType<typeof harness>) {
  await h.writer.write(open);
  h.incoming.enqueue({ jsonrpc: "2.0", id: 1, result: { sessionId: "native", configOptions: [] } });
  return (await h.reader.read()).value;
}
const setMode = (modeId: string, id = 2): AcpStreamMessage => ({
  jsonrpc: "2.0",
  id,
  method: "session/set_mode",
  params: { sessionId: "native", modeId },
});
const update: AcpStreamMessage = {
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "native",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "history" } },
  },
};

const toolPermission = (
  id: string | number = "tool-permission",
  params: Record<string, unknown> = {},
): AcpStreamMessage => ({
  jsonrpc: "2.0",
  id,
  method: "session/request_permission",
  params: {
    sessionId: "native",
    toolCall: { toolCallId: `call-${typeof id}-${id}`, rawInput: { command: "read-only loop" } },
    options: [
      { optionId: "always", name: "Remember", kind: "allow_always" },
      { optionId: "once", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Reject", kind: "reject_once" },
    ],
    ...params,
  },
});
async function selectAlways(h: ReturnType<typeof harness>) {
  await opened(h);
  await h.writer.write(setMode("grok-always"));
  h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
  await h.reader.read();
}

describe("native pager Always approval flow", () => {
  it("answers repeated native requests with the advertised AllowOnce and keeps typed IDs", async () => {
    const h = harness();
    try {
      await selectAlways(h);
      for (const id of [42, "42"]) {
        h.incoming.enqueue(
          toolPermission(id, { _meta: { hookAsk: { reason: "Ask" }, kind: "sensitive" } }),
        );
        h.incoming.enqueue(update);
        expect((await h.reader.read()).value).toEqual(update);
        expect(h.sent.at(-1)).toEqual({
          jsonrpc: "2.0",
          id,
          result: { outcome: { outcome: "selected", optionId: "once" } },
        });
      }
      expect(h.sent.filter((message) => "result" in message)).toHaveLength(2);
    } finally {
      await h.reader.cancel();
    }
  });

  it.each(["grok-ask", "grok-auto"])("keeps %s permissions manual", async (mode) => {
    const h = harness();
    try {
      await opened(h);
      if (mode !== "grok-ask") {
        await h.writer.write(setMode(mode));
        h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
        await h.reader.read();
      }
      const request = toolPermission();
      const before = h.sent.length;
      h.incoming.enqueue(request);
      expect((await h.reader.read()).value).toEqual(request);
      expect(h.sent).toHaveLength(before);
    } finally {
      await h.reader.cancel();
    }
  });

  it.each([
    { sessionId: "unknown" },
    { toolCall: { toolCallId: "grok-plan:manual" } },
    { toolCall: {} },
    { options: [] },
    { options: [{ optionId: "persistent", kind: "allow_always" }] },
    { options: [{ optionId: "deny", kind: "reject_once" }] },
    { options: [{ optionId: "", kind: "allow_once" }] },
    { options: [{ optionId: "once", kind: "unknown" }] },
    {
      options: [
        { optionId: "same", kind: "allow_once" },
        { optionId: "same", kind: "reject_once" },
      ],
    },
  ])("preserves manual review for ambiguous or non-native requests (%j)", async (params) => {
    const h = harness();
    try {
      await selectAlways(h);
      const request = toolPermission("permission", params);
      const before = h.sent.length;
      h.incoming.enqueue(request);
      expect((await h.reader.read()).value).toEqual(request);
      expect(h.sent).toHaveLength(before);
    } finally {
      await h.reader.cancel();
    }
  });

  it("stops automatic replies during an unacknowledged switch and after Ask is restored", async () => {
    const h = harness();
    try {
      await selectAlways(h);
      await h.writer.write(setMode("grok-ask", 3));
      for (const id of ["during", "after"]) {
        const request = toolPermission(id);
        const before = h.sent.length;
        h.incoming.enqueue(request);
        expect((await h.reader.read()).value).toEqual(request);
        expect(h.sent).toHaveLength(before);
        if (id === "during") {
          h.incoming.enqueue({ jsonrpc: "2.0", id: 3, result: {} });
          await h.reader.read();
        }
      }
    } finally {
      await h.reader.cancel();
    }
  });

  it("keeps a cancelled turn manual and resumes Always only for the next prompt", async () => {
    const h = harness();
    try {
      await selectAlways(h);
      await h.writer.write({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: "native" },
      });
      const late = toolPermission("late");
      h.incoming.enqueue(late);
      expect((await h.reader.read()).value).toEqual(late);
      expect(h.sent.at(-1)).toMatchObject({ method: "session/cancel" });
      await h.writer.write({
        jsonrpc: "2.0",
        id: 10,
        method: "session/prompt",
        params: { sessionId: "native", prompt: [] },
      });
      h.incoming.enqueue(toolPermission("next"));
      h.incoming.enqueue(update);
      expect((await h.reader.read()).value).toEqual(update);
      expect(h.sent.at(-1)).toMatchObject({
        id: "next",
        result: { outcome: { optionId: "once" } },
      });
    } finally {
      await h.reader.cancel();
    }
  });

  it.each([
    ["/always-approve off", false],
    ["/always-approve off", true],
    ["/yolo", false],
    ["/yolo", true],
  ] as const)(
    "keeps %s manual after error=%s despite stale events until a mode is acknowledged",
    async (command, error) => {
      const home = await mkdtemp(join(tmpdir(), "grok-stale-policy-"));
      const sessionId = "00000000-0000-4000-8000-000000000001";
      const directory = join(home, "sessions", encodeURIComponent("/workspace"), sessionId);
      await mkdir(directory, { recursive: true });
      await writeFile(
        join(directory, "events.jsonl"),
        `${JSON.stringify({ type: "turn_started", yolo_mode: true })}\n`,
      );
      const restore = vi.fn((cwd: string, id: string) =>
        readSessionMode(cwd, id, { GROK_HOME: home }),
      );
      const h = harness(restore);
      const mode = (id: number) => ({
        ...setMode("grok-always", id),
        params: { sessionId, modeId: "grok-always" },
      });
      const permission = (id: string) => toolPermission(id, { sessionId });
      const reply = (id: string) =>
        h.writer.write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } });
      try {
        expect(await readSessionMode("/workspace", sessionId, { GROK_HOME: home })).toBe(
          "grok-always",
        );
        await h.writer.write(open);
        h.incoming.enqueue({ jsonrpc: "2.0", id: 1, result: { sessionId } });
        await h.reader.read();
        await h.writer.write(mode(2));
        h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
        await h.reader.read();
        await h.writer.write({
          jsonrpc: "2.0",
          id: 10,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: command }] },
        });
        const during = permission("during-slash");
        h.incoming.enqueue(during);
        expect((await h.reader.read()).value).toEqual(during);
        await reply("during-slash");
        const done: AcpStreamMessage = error
          ? { jsonrpc: "2.0", id: 10, error: { code: -32603, message: "command failed" } }
          : { jsonrpc: "2.0", id: 10, result: { stopReason: "end_turn" } };
        h.incoming.enqueue(done);
        expect((await h.reader.read()).value).toEqual(done);
        expect(restore).not.toHaveBeenCalled();
        const after = permission("after-slash");
        h.incoming.enqueue(after);
        expect((await h.reader.read()).value).toEqual(after);
        await reply("after-slash");
        await h.writer.write({
          jsonrpc: "2.0",
          id: 11,
          method: "session/prompt",
          params: { sessionId, prompt: [{ type: "text", text: "continue" }] },
        });
        const next = permission("next-turn");
        h.incoming.enqueue(next);
        expect((await h.reader.read()).value).toEqual(next);
        await reply("next-turn");
        h.incoming.enqueue({ jsonrpc: "2.0", id: 11, result: { stopReason: "end_turn" } });
        await h.reader.read();
        await h.writer.write(mode(12));
        const pending = permission("pending-mode");
        h.incoming.enqueue(pending);
        expect((await h.reader.read()).value).toEqual(pending);
        await reply("pending-mode");
        h.incoming.enqueue({ jsonrpc: "2.0", id: 12, result: {} });
        expect((await h.reader.read()).value).toMatchObject({ id: 12, result: {} });
        h.incoming.enqueue(permission("confirmed-mode"));
        h.incoming.enqueue(update);
        expect((await h.reader.read()).value).toEqual(update);
        expect(h.sent.at(-1)).toMatchObject({
          id: "confirmed-mode",
          result: { outcome: { optionId: "once" } },
        });
      } finally {
        await h.reader.cancel();
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("keeps the connection closed when a queued permission arrives after cancellation", async () => {
    const h = harness();
    await selectAlways(h);
    await h.reader.cancel();
    const before = h.sent.length;
    expect(() => h.incoming.enqueue(toolPermission())).toThrow();
    await Promise.resolve();
    expect(h.sent).toHaveLength(before);
    await expect(h.writer.write(setMode("grok-always", 9))).rejects.toThrow("closed");
  });
});

describe("Grok native approval modes", () => {
  it("opens safely with Ask and preserves unrelated metadata and config", async () => {
    const h = harness();
    expect(await opened(h)).toMatchObject({
      result: {
        sessionId: "native",
        configOptions: [],
        modes: { currentModeId: "grok-ask", availableModes: expect.any(Array) },
      },
    });
    expect(h.sent[0]).toMatchObject({
      params: { _meta: { systemPrompt: "Keep", yoloMode: false, autoMode: false } },
    });
    await h.reader.cancel();
  });

  it.each(["grok-auto", "grok-always"])(
    "acknowledges %s only after native load succeeds, isolates replay and returns to Ask",
    async (mode) => {
      const h = harness();
      await opened(h);
      await h.writer.write(setMode(mode));
      expect(h.sent[1]).toEqual({
        jsonrpc: "2.0",
        id: 2,
        method: "session/load",
        params: {
          sessionId: "native",
          cwd: "/workspace",
          mcpServers: [],
          _meta: { autoMode: mode === "grok-auto", yoloMode: mode === "grok-always" },
        },
      });
      h.incoming.enqueue(update);
      h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: { configOptions: [] } });
      expect((await h.reader.read()).value).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
      await h.writer.write(setMode("grok-ask", 3));
      expect(h.sent.at(-1)).toMatchObject({
        params: { _meta: { autoMode: false, yoloMode: false } },
      });
      h.incoming.enqueue({ jsonrpc: "2.0", id: 3, result: {} });
      await h.reader.read();
      h.incoming.enqueue(update);
      expect((await h.reader.read()).value).toEqual(update);
      await h.reader.cancel();
    },
  );

  it.each(permissionModes.map(({ id }) => id))(
    "reapplies cached %s while idle and waits for native acknowledgement without replaying history",
    async (mode) => {
      const h = harness();
      try {
        await opened(h);
        if (mode !== "grok-ask") {
          await h.writer.write(setMode(mode));
          h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
          await h.reader.read();
        }
        const before = h.sent.length;
        await h.writer.write(setMode(mode, 3));
        expect(h.sent.slice(before)).toEqual([
          ...(mode === "grok-ask"
            ? [
                {
                  jsonrpc: "2.0",
                  method: "_x.ai/yolo_mode_changed",
                  params: {
                    sessionId: "native",
                    yolo_mode: false,
                    auto_mode: false,
                    permission_mode: "ask",
                  },
                },
              ]
            : []),
          {
            jsonrpc: "2.0",
            id: 3,
            method: "session/load",
            params: {
              sessionId: "native",
              cwd: "/workspace",
              mcpServers: [],
              _meta: { autoMode: mode === "grok-auto", yoloMode: mode === "grok-always" },
            },
          },
        ]);
        h.incoming.enqueue(update);
        h.incoming.enqueue({ jsonrpc: "2.0", id: 3, result: {} });
        expect((await h.reader.read()).value).toEqual({ jsonrpc: "2.0", id: 3, result: {} });
        h.incoming.enqueue(update);
        expect((await h.reader.read()).value).toEqual(update);
      } finally {
        await h.reader.cancel();
      }
    },
  );

  it.each(
    permissionModes.flatMap(({ id }) =>
      ["prompt", "permission"].map((blocker) => [id, blocker] as const),
    ),
  )(
    "rejects cached %s while a %s is pending without writing native policy",
    async (mode, blocker) => {
      const h = harness();
      try {
        await opened(h);
        if (mode !== "grok-ask") {
          await h.writer.write(setMode(mode));
          h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
          await h.reader.read();
        }
        const permission: AcpStreamMessage = {
          jsonrpc: "2.0",
          id: "permission",
          method: "session/request_permission",
          params: { sessionId: "native", toolCall: { toolCallId: "tool" }, options: [] },
        };
        if (blocker === "prompt") {
          await h.writer.write({
            jsonrpc: "2.0",
            id: 10,
            method: "session/prompt",
            params: { sessionId: "native", prompt: [] },
          });
        } else {
          h.incoming.enqueue(permission);
          expect((await h.reader.read()).value).toEqual(permission);
        }
        const before = h.sent.length;
        await h.writer.write(setMode(mode, 3));
        expect((await h.reader.read()).value).toMatchObject({
          id: 3,
          error: { message: expect.stringContaining("Finish or stop") },
        });
        expect(h.sent).toHaveLength(before);
        if (blocker === "prompt") {
          h.incoming.enqueue({ jsonrpc: "2.0", id: 10, result: { stopReason: "end_turn" } });
          await h.reader.read();
        } else {
          await h.writer.write({
            jsonrpc: "2.0",
            id: "permission",
            result: { outcome: { outcome: "cancelled" } },
          });
        }
        await h.writer.write(setMode(mode, 4));
        expect(h.sent.at(-1)).toMatchObject({ id: 4, method: "session/load" });
        h.incoming.enqueue({ jsonrpc: "2.0", id: 4, result: {} });
        expect((await h.reader.read()).value).toEqual({ jsonrpc: "2.0", id: 4, result: {} });
      } finally {
        await h.reader.cancel();
      }
    },
  );

  it("isolates resident vendor replay without changing live activity or swallowing requests", async () => {
    let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
    const sent: AcpStreamMessage[] = [];
    const stream = adaptActivities(
      adaptPermissionModes(
        adaptPlanRequests({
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
        }),
      ),
    );
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const messages: AcpStreamMessage[] = [];
    const reading = (async () => {
      for (;;) {
        const next = await reader.read();
        if (next.done) return;
        messages.push(next.value);
      }
    })();
    const emit = (update: Record<string, unknown>, sessionId = "native") => {
      incoming.enqueue({
        jsonrpc: "2.0",
        method: "_x.ai/session/update",
        params: { sessionId, update },
      });
    };
    const snapshots = () =>
      messages.filter((m) => "method" in m && m.method === "_grok_plugin/activities");
    try {
      await writer.write(open);
      incoming.enqueue({ jsonrpc: "2.0", id: 1, result: { sessionId: "native" } });
      await vi.waitFor(() => expect(messages).toHaveLength(1));
      emit({
        sessionUpdate: "subagent_spawned",
        subagent_id: "child",
        attempt_id: "current",
        description: "Live child",
      });
      emit({ sessionUpdate: "task_backgrounded", task_id: "monitor", kind: "monitor" });
      emit({ sessionUpdate: "monitor_event", task_id: "monitor", event_text: "before" });
      await vi.waitFor(() => expect(snapshots()).toHaveLength(3));
      const before = messages.length;
      await writer.write(setMode("grok-always"));
      for (let i = 0; i < 200; i++) {
        emit({ sessionUpdate: "subagent_spawned", subagent_id: "child", attempt_id: "historical" });
        emit({ sessionUpdate: "monitor_event", task_id: "monitor", event_text: "replay" });
        incoming.enqueue(update);
      }
      const other: AcpStreamMessage = {
        jsonrpc: "2.0",
        method: "_x.ai/session/update",
        params: { sessionId: "other", update: { sessionUpdate: "subagent_progress" } },
      };
      incoming.enqueue(other);
      incoming.enqueue({
        jsonrpc: "2.0",
        id: 0,
        method: "_x.ai/exit_plan_mode",
        params: { sessionId: "native", toolCallId: "plan", planContent: "# Manual Plan" },
      });
      await vi.waitFor(() => expect(messages).toHaveLength(before + 2));
      expect(messages.at(-2)).toEqual(other);
      expect(messages.at(-1)).toMatchObject({ id: 0, method: "session/request_permission" });
      expect(snapshots()).toHaveLength(3);
      expect(sent.some((m) => !("method" in m) && m.id === 0)).toBe(false);
      incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
      emit({
        sessionUpdate: "subagent_progress",
        subagent_id: "child",
        attempt_id: "current",
        turns: 2,
        tool_calls: 3,
      });
      emit({ sessionUpdate: "monitor_event", task_id: "monitor", event_text: "after" });
      await vi.waitFor(() => expect(snapshots()).toHaveLength(5));
      const latest = snapshots().at(-1)!;
      expect("params" in latest ? latest.params : null).toMatchObject({
        items: expect.arrayContaining([
          expect.objectContaining({
            id: "subagent:child",
            title: "Live child",
            status: "running",
            progress: "2 turns · 3 tools",
          }),
          expect.objectContaining({
            id: "task:monitor",
            status: "running",
            output: "before\nafter\n",
          }),
        ]),
      });
    } finally {
      await reader.cancel();
      await reading;
    }
  });

  it("closes when the native mode change cannot be confirmed", async () => {
    const h = harness();
    await opened(h);
    await h.writer.write(setMode("grok-always"));
    h.incoming.enqueue({ jsonrpc: "2.0", id: 2, error: { code: -32602, message: "Rejected" } });
    await expect(h.reader.read()).rejects.toThrow("could not confirm");
    await expect(h.writer.write(setMode("grok-ask", 3))).rejects.toThrow("closed");
  });

  it("rejects unknown mode/session without changing native state", async () => {
    const h = harness();
    await opened(h);
    await h.writer.write(setMode("bypassPermissions", 4));
    expect((await h.reader.read()).value).toMatchObject({ id: 4, error: expect.any(Object) });
    await h.writer.write({
      jsonrpc: "2.0",
      id: 5,
      method: "session/set_mode",
      params: { sessionId: "wrong", modeId: "grok-always" },
    });
    expect((await h.reader.read()).value).toMatchObject({ id: 5, error: expect.any(Object) });
    await h.reader.cancel();
  });

  it("rejects mid-turn changes through cancellation until the prompt settles", async () => {
    const h = harness();
    await opened(h);
    await h.writer.write({
      jsonrpc: "2.0",
      id: 10,
      method: "session/prompt",
      params: { sessionId: "native", prompt: [] },
    });
    await h.writer.write({
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "native" },
    });
    await h.writer.write(setMode("grok-always"));
    expect((await h.reader.read()).value).toMatchObject({
      error: { message: expect.stringContaining("Finish or stop") },
    });
    h.incoming.enqueue({ jsonrpc: "2.0", id: 10, result: { stopReason: "cancelled" } });
    await h.reader.read();
    await h.writer.write(setMode("grok-always", 3));
    await h.writer.write({
      jsonrpc: "2.0",
      id: 11,
      method: "session/prompt",
      params: { sessionId: "native", prompt: [] },
    });
    expect((await h.reader.read()).value).toMatchObject({
      id: 11,
      error: { message: expect.stringContaining("Wait") },
    });
    h.incoming.enqueue({ jsonrpc: "2.0", id: 3, result: {} });
    await h.reader.read();
    await h.reader.cancel();
  });

  it("keeps a pending permission manual and isolates native Plan mode notifications", async () => {
    const h = harness();
    await opened(h);
    const permission: AcpStreamMessage = {
      jsonrpc: "2.0",
      id: "permission",
      method: "session/request_permission",
      params: { sessionId: "native", toolCall: { toolCallId: "plan" }, options: [] },
    };
    h.incoming.enqueue(permission);
    expect((await h.reader.read()).value).toEqual(permission);
    await h.writer.write(setMode("grok-always"));
    expect((await h.reader.read()).value).toMatchObject({ error: expect.any(Object) });
    h.incoming.enqueue({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "native",
        update: { sessionUpdate: "current_mode_update", currentModeId: "plan" },
      },
    });
    h.incoming.enqueue(update);
    expect((await h.reader.read()).value).toEqual(update);
    await h.writer.write({
      jsonrpc: "2.0",
      id: "permission",
      result: { outcome: { outcome: "cancelled" } },
    });
    await h.writer.write(setMode("grok-always", 3));
    expect(h.sent.at(-1)).toMatchObject({ method: "session/load" });
    await h.reader.cancel();
  });

  it("preserves normal load history and forces safe initial flags", async () => {
    const h = harness();
    await h.writer.write({
      ...open,
      method: "session/load",
      params: { ...open.params, sessionId: "native" },
    });
    h.incoming.enqueue(update);
    expect((await h.reader.read()).value).toEqual(update);
    h.incoming.enqueue({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await h.reader.read()).value).toMatchObject({
      result: { modes: { currentModeId: "grok-ask" } },
    });
    expect(h.sent[0]).toMatchObject({
      method: "_x.ai/yolo_mode_changed",
      params: { permission_mode: "ask", sessionId: "native", auto_mode: false, yolo_mode: false },
    });
    expect(h.sent[1]).toMatchObject({ params: { _meta: { yoloMode: false, autoMode: false } } });
    await h.reader.cancel();
  });

  it("inherits Always on import only after native load acknowledges the matching flags", async () => {
    const restore = vi.fn(async () => "grok-always" as const);
    const h = harness(restore);
    await h.writer.write({
      ...open,
      method: "session/load",
      params: { ...open.params, sessionId: "native" },
    });
    expect(restore).toHaveBeenCalledWith("/workspace", "native");
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      method: "session/load",
      params: { _meta: { yoloMode: true, autoMode: false, systemPrompt: "Keep" } },
    });
    h.incoming.enqueue(update);
    expect((await h.reader.read()).value).toEqual(update);
    h.incoming.enqueue({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await h.reader.read()).value).toMatchObject({
      result: { modes: { currentModeId: "grok-always" } },
    });
    await h.writer.write(setMode("grok-always"));
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]).toEqual({
      jsonrpc: "2.0",
      id: 2,
      method: "session/load",
      params: {
        sessionId: "native",
        cwd: "/workspace",
        mcpServers: [],
        _meta: { yoloMode: true, autoMode: false },
      },
    });
    h.incoming.enqueue({ jsonrpc: "2.0", id: 2, result: {} });
    expect((await h.reader.read()).value).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
    await h.reader.cancel();
  });

  it("does not advertise inherited Always when native load fails", async () => {
    const h = harness(async () => "grok-always");
    await h.writer.write({
      ...open,
      method: "session/load",
      params: { ...open.params, sessionId: "native" },
    });
    const failure: AcpStreamMessage = {
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Unavailable" },
    };
    h.incoming.enqueue(failure);
    expect((await h.reader.read()).value).toEqual(failure);
    await h.writer.write(setMode("grok-always"));
    expect((await h.reader.read()).value).toMatchObject({ id: 2, error: expect.any(Object) });
    await h.reader.cancel();
  });

  it("cancels a pending policy read before any native policy is changed", async () => {
    let finish!: (mode: "grok-always") => void;
    const restore = vi.fn(
      () =>
        new Promise<"grok-always">((resolve) => {
          finish = resolve;
        }),
    );
    const h = harness(restore);
    const write = expect(
      h.writer.write({
        ...open,
        method: "session/load",
        params: { ...open.params, sessionId: "native" },
      }),
    ).rejects.toThrow("closed");
    await vi.waitFor(() => expect(restore).toHaveBeenCalledOnce());
    await h.reader.cancel();
    finish("grok-always");
    await write;
    expect(h.sent).toEqual([]);
  });

  it("closes on an unknown native state after a mode-change timeout", async () => {
    vi.useFakeTimers();
    const h = harness();
    try {
      await opened(h);
      await h.writer.write(setMode("grok-always"));
      const read = expect(h.reader.read()).rejects.toThrow("timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await read;
      await expect(h.writer.write(setMode("grok-ask", 3))).rejects.toThrow("closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ...permissionModes.flatMap(
      ({ id }) =>
        [
          [id, false],
          [id, true],
        ] as const,
    ),
    [undefined, true] as const,
  ])(
    "round-trips SDK selection, saved mode and manual commented Plan approval in %s (restored: %s)",
    async (mode, restored) => {
      const expectedMode = mode ?? "grok-always";
      const sent: AcpStreamMessage[] = [];
      let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
      let promptId: string | number | null = null;
      const bridge = { decisions: new Map() };
      const connector = () =>
        adaptPermissionModes(
          adaptPlanRequests(
            {
              readable: new ReadableStream({
                start(c) {
                  incoming = c;
                },
              }),
              writable: new WritableStream({
                write(message) {
                  sent.push(message);
                  if ("method" in message && "id" in message) {
                    if (message.method === "session/prompt") {
                      promptId = message.id;
                      incoming.enqueue({
                        jsonrpc: "2.0",
                        id: "plan",
                        method: "_x.ai/exit_plan_mode",
                        params: {
                          sessionId: "native",
                          toolCallId: "tool",
                          planContent: "# Test Plan",
                        },
                      });
                    } else {
                      if (message.method === "session/set_mode" && expectedMode === "grok-always")
                        incoming.enqueue(toolPermission("during-plan-mode-reply"));
                      incoming.enqueue({
                        jsonrpc: "2.0",
                        id: message.id,
                        result:
                          message.method === "initialize"
                            ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
                            : message.method === "session/new"
                              ? { sessionId: "native" }
                              : {},
                      });
                    }
                  } else if ("id" in message && message.id === "plan")
                    incoming.enqueue({
                      jsonrpc: "2.0",
                      id: promptId,
                      result: { stopReason: "end_turn" },
                    });
                },
              }),
            },
            async () => {},
            bridge,
          ),
          async () => (restored ? "grok-always" : "grok-ask"),
        );
      const { withPlanReviews } = await import("./plan-review.js");
      const connection = withPlanReviews(
        await runAcpProvider({
          id: "grok-plan-approval",
          label: "Grok",
          connector,
          transformers: [permissionModePresentation],
        }).connect({
          versions: [1],
          capabilities: [
            "prompt.message",
            "permission",
            "session.configure",
            "session.persistence",
            "timeline.plugin",
          ],
        }),
        bridge,
      );
      const events: ProviderEvent[] = [];
      connection.onEvent((e) => events.push(e));
      try {
        await connection.send({
          type: "session.open",
          requestId: "open",
          sessionId: "boundary",
          history: "skip",
          ...(restored ? { persistence: { version: 1, data: { sessionId: "native" } } } : {}),
          config: {
            cwd: "/workspace",
            env: {},
            mcpServers: {},
            settings: {},
            persist: false,
            mode,
          },
        });
        await expect.poll(() => events.some((e) => e.type === "session.opened")).toBe(true);
        expect(events.find((e) => e.type === "session.config")).toMatchObject({
          config: { mode: expectedMode, modes: permissionModes },
        });
        if (expectedMode !== "grok-ask")
          expect(sent).toContainEqual(
            expect.objectContaining({
              method: "session/load",
              params: {
                sessionId: "native",
                cwd: "/workspace",
                mcpServers: [],
                _meta: {
                  yoloMode: expectedMode === "grok-always",
                  autoMode: expectedMode === "grok-auto",
                },
              },
            }),
          );
        const loadCount = () =>
          sent.filter((message) => "method" in message && message.method === "session/load").length;
        const beforeLoads = loadCount();
        const beforeConfigs = events.filter((event) => event.type === "session.config").length;
        await connection.send({
          type: "session.configure",
          requestId: "reapply",
          sessionId: "boundary",
          changes: { mode: expectedMode },
        });
        await expect.poll(loadCount).toBe(beforeLoads + 1);
        await expect
          .poll(() => events.filter((event) => event.type === "session.config").length)
          .toBe(beforeConfigs + 1);
        await connection.send({
          type: "session.prompt",
          sessionId: "boundary",
          prompt: {
            clientMessageId: "p",
            delivery: "auto",
            input: { type: "message", content: [{ type: "text", text: "Plan" }] },
          },
        });
        await expect.poll(() => events.some((e) => e.type === "session.permission")).toBe(true);
        expect(sent.some((m) => "id" in m && m.id === "plan")).toBe(false);
        const event = events.find((e) => e.type === "session.permission");
        if (event?.type !== "session.permission") throw new Error("Missing Plan");
        await connection.send({
          type: "session.permission",
          sessionId: "boundary",
          permissionId: event.request.id,
          response: {
            behavior: "allow",
            selectedActionId: "approve",
            updatedInput: { comment: "Keep this" },
          },
        });
        await expect.poll(() => events.some((e) => e.type === "session.prompt_result")).toBe(true);
        if (expectedMode === "grok-always")
          await expect
            .poll(() => sent)
            .toContainEqual({
              jsonrpc: "2.0",
              id: "during-plan-mode-reply",
              result: { outcome: { outcome: "selected", optionId: "once" } },
            });
        expect(sent).toContainEqual(
          expect.objectContaining({
            method: "session/set_mode",
            params: { sessionId: "native", modeId: "default" },
          }),
        );
        expect(sent).toContainEqual(
          expect.objectContaining({
            id: "plan",
            result: { outcome: "cancelled", feedback: expect.stringContaining("Keep this") },
          }),
        );
        await connection.send({
          type: "session.configure",
          requestId: "switch",
          sessionId: "boundary",
          changes: { mode: expectedMode === "grok-ask" ? "grok-auto" : "grok-ask" },
        });
        await expect
          .poll(() => events.filter((e) => e.type === "session.config").at(-1))
          .toMatchObject({
            config: { mode: expectedMode === "grok-ask" ? "grok-auto" : "grok-ask" },
          });
      } finally {
        await connection.close();
      }
    },
  );
});
