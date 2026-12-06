import { describe, expect, it, vi } from "vitest";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
} from "@getpaseo/plugin/server/provider";
import { RewindBridge, adaptRewindTransport, withRewind } from "./rewind.js";

function streamFixture() {
  let source!: ReadableStreamDefaultController<AcpStreamMessage>;
  const writes: AcpStreamMessage[] = [];
  const stream: AcpStream = {
    readable: new ReadableStream({
      start(c) {
        source = c;
      },
    }),
    writable: new WritableStream({
      write(value) {
        writes.push(value);
      },
    }),
  };
  return {
    stream,
    writes,
    push: (value: AcpStreamMessage) => source.enqueue(value),
    end: () => source.close(),
  };
}

function providerFixture(capabilities: string[] = ["session.persistence"]) {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const send = vi.fn(async (_input: ProviderInput) => {});
  const value: ProviderConnection = {
    version: 1,
    capabilities,
    send,
    async close() {},
    onEvent(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  return {
    value,
    send,
    emit(event: ProviderEvent) {
      for (const fn of listeners) fn(event);
    },
  };
}

const userUpdate = (index: number, id: string, sessionId = "n"): AcpStreamMessage => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId,
    update: {
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: id, _meta: { "paseo.grok.rewind": { clientMessageId: id } } },
      _meta: { promptIndex: index },
    },
  },
});

describe("rewind public provider", () => {
  it.each([
    { meta: { hideFromScrollback: true, syntheticPrompt: true }, succeeds: true },
    { meta: { hideFromScrollback: true }, succeeds: false },
    { meta: { syntheticPrompt: true }, succeeds: false },
    { meta: { hideFromScrollback: false, syntheticPrompt: true }, succeeds: false },
    { meta: {}, succeeds: false },
  ])(
    "ignores only explicitly hidden synthetic history chunks: $meta",
    async ({ meta, succeeds }) => {
      const p = providerFixture();
      const bridge = new RewindBridge();
      let executed = false;
      const request = vi.fn(async (method: string) => {
        if (method.endsWith("/points"))
          return {
            rewind_points: (executed ? [0, 1] : [0, 1, 2]).map((prompt_index) => ({
              prompt_index,
              created_at: "t",
            })),
          };
        if (method.endsWith("/updates"))
          return {
            updates: [
              userUpdate(0, "first"),
              {
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "n",
                  update: {
                    sessionUpdate: "user_message_chunk",
                    content: {
                      type: "text",
                      text: "<system-reminder>background completed</system-reminder>",
                    },
                    _meta: { promptIndex: 1, ...meta },
                  },
                },
              },
              userUpdate(2, "second"),
            ],
            totalCount: 3,
            hasMore: false,
          };
        executed = true;
        return { success: true, target_prompt_index: 2, mode: "conversation_only" };
      });
      bridge.natives.set("n", { cwd: "/w", closed: false, request });
      const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
      const events: ProviderEvent[] = [];
      wrapped.onEvent((event) => events.push(event));
      p.emit({
        type: "session.opened",
        sessionId: "s",
        capabilities: [],
        restoration: "core",
        cwd: "/w",
        persistence: { version: 1, data: { sessionId: "n" } },
      });
      p.emit({ type: "session.ready", sessionId: "s" });
      await wrapped.send({
        type: "session.revert",
        requestId: "r",
        sessionId: "s",
        scope: "conversation",
        token: { nativeSessionId: "n", clientMessageId: "second" },
      });
      expect(executed).toBe(succeeds);
      expect(events).toContainEqual(
        expect.objectContaining({
          type: succeeds ? "request.completed" : "request.failed",
          requestId: "r",
        }),
      );
    },
  );
  it("keeps an active turn busy when a steer prompt is rejected", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    const request = vi.fn();
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    p.emit({ type: "session.turn", sessionId: "s", turnId: "active", state: "started" });
    p.emit({
      type: "session.prompt_result",
      sessionId: "s",
      clientMessageId: "steer",
      result: {
        type: "failed",
        error: { message: "Cannot steer while foreground work is running" },
      },
    });
    await wrapped.send({
      type: "session.revert",
      requestId: "r",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "first" },
    });
    expect(request).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "request.failed",
        requestId: "r",
        error: { message: "Wait for Grok to finish before rewinding." },
      }),
    );
  });
  it("normalizes replayed user identity before session.opened binds the host session", () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    const token = { nativeSessionId: "native", clientMessageId: "client-id" };
    bridge.markers.set("client-id", token);
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));

    p.emit({
      type: "timeline.item",
      sessionId: "host",
      item: {
        type: "user_message",
        id: JSON.stringify(["user_message_chunk", "client-id"]),
        messageId: "client-id",
        clientMessageId: "client-id",
        text: "retained prompt",
      },
    } as ProviderEvent);

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        sessionId: "host",
        item: expect.objectContaining({
          id: "client-id",
          clientMessageId: "client-id",
          revertToken: token,
        }),
      }),
    );
  });

  it("does not attach replay tokens for an ineligible native session", () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    const token = { nativeSessionId: "native", clientMessageId: "client-id" };
    bridge.markers.set("client-id", token);
    bridge.ineligible.add("native");
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "timeline.item",
      sessionId: "host",
      item: {
        type: "user_message",
        id: "old-id",
        messageId: "client-id",
        clientMessageId: "client-id",
        text: "retained prompt",
      },
    } as ProviderEvent);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "timeline.item",
        item: expect.not.objectContaining({ revertToken: expect.anything() }),
      }),
    );
  });

  it("resolves a marked retained prompt and reverts without reloading", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    let executed = false;
    const nativeRequest = vi.fn(async (method: string, _params: Record<string, unknown>) => {
      if (method.endsWith("/points"))
        return {
          rewind_points: (executed ? [0] : [0, 1]).map((prompt_index) => ({
            prompt_index,
            created_at: "a",
          })),
        };
      if (method.endsWith("/updates"))
        return {
          updates: [userUpdate(0, "first", "native"), userUpdate(1, "second", "native")],
          totalCount: 2,
          hasMore: false,
        };
      if (method.endsWith("/execute")) executed = true;
      return { success: true, target_prompt_index: 1, mode: "conversation_only" };
    });
    bridge.natives.set("native", { cwd: "/workspace", closed: false, request: nativeRequest });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "host",
      capabilities: [],
      restoration: "core",
      cwd: "/workspace",
      persistence: { version: 1, data: { sessionId: "native" } },
    });
    p.emit({ type: "session.ready", sessionId: "host" });
    p.emit({
      type: "timeline.item",
      sessionId: "host",
      item: {
        type: "user_message",
        id: "second",
        clientMessageId: "second",
        messageId: "second",
        text: "second",
      },
    } as ProviderEvent);
    await wrapped.send({
      type: "session.revert",
      requestId: "revert",
      sessionId: "host",
      scope: "conversation",
      token: { nativeSessionId: "native", clientMessageId: "second" },
    } as ProviderInput);
    expect(nativeRequest).toHaveBeenCalledWith(
      "_x.ai/session/updates",
      expect.objectContaining({ offset: 0, limit: 128, cwd: "/workspace" }),
    );
    expect(nativeRequest).toHaveBeenCalledWith("_x.ai/rewind/execute", {
      sessionId: "native",
      targetPromptIndex: 1,
      force: true,
      mode: "conversation_only",
    });
    expect(events).toContainEqual({ type: "request.completed", requestId: "revert" });
    expect(p.send).not.toHaveBeenCalled();
  });

  it.each(["unmarked", "wrong-session", "malformed-page", "malformed-points"])(
    "rejects %s history before execute",
    async (kind) => {
      const p = providerFixture();
      const bridge = new RewindBridge();
      const request = vi.fn(async (method: string) => {
        if (method.endsWith("/points"))
          return kind === "malformed-points"
            ? { rewind_points: [{ prompt_index: -1 }] }
            : { rewind_points: [{ prompt_index: 0, created_at: "a" }] };
        if (method.endsWith("/updates")) {
          if (kind === "malformed-page") return { updates: [], totalCount: -1, hasMore: false };
          if (kind === "unmarked")
            return {
              updates: [
                {
                  method: "session/update",
                  params: {
                    sessionId: "n",
                    update: {
                      sessionUpdate: "user_message_chunk",
                      content: { type: "text" },
                      _meta: { promptIndex: 0 },
                    },
                  },
                },
              ],
              totalCount: 1,
              hasMore: false,
            };
          return { updates: [userUpdate(0, "id", "different")], totalCount: 1, hasMore: false };
        }
        return { success: true, target_prompt_index: 0, mode: "conversation_only" };
      });
      bridge.natives.set("n", { cwd: "/w", closed: false, request });
      const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
      const events: ProviderEvent[] = [];
      wrapped.onEvent((e) => events.push(e));
      p.emit({
        type: "session.opened",
        sessionId: "s",
        capabilities: [],
        restoration: "core",
        cwd: "/w",
        persistence: { version: 1, data: { sessionId: "n" } },
      });
      p.emit({ type: "session.ready", sessionId: "s" });
      await wrapped.send({
        type: "session.revert",
        requestId: "r",
        sessionId: "s",
        scope: "conversation",
        token: { nativeSessionId: "n", clientMessageId: "id" },
      } as ProviderInput);
      expect(events).toContainEqual(
        expect.objectContaining({ type: "request.failed", requestId: "r" }),
      );
      expect(request.mock.calls.some(([method]) => method.endsWith("/execute"))).toBe(false);
    },
  );

  it("rejects tokens from a different native session", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    const request = vi.fn();
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((e) => events.push(e));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    await wrapped.send({
      type: "session.revert",
      requestId: "r",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "other", clientMessageId: "id" },
    } as ProviderInput);
    expect(request).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.failed", requestId: "r" }),
    );
  });

  it("paginates history using returned page length and resolves a marked prompt on page two", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    const requests: Record<string, unknown>[] = [];
    const pages = [
      { updates: [userUpdate(0, "a"), userUpdate(1, "b")], totalCount: 3, hasMore: true },
      { updates: [userUpdate(2, "c")], totalCount: 3, hasMore: false },
    ];
    let executionDone = false;
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method.endsWith("/points"))
        return {
          rewind_points: (executionDone ? [0, 1] : [0, 1, 2]).map((prompt_index) => ({
            prompt_index,
            created_at: "t",
          })),
        };
      if (method.endsWith("/updates")) {
        requests.push(params);
        return pages[requests.length - 1];
      }
      executionDone = true;
      return { success: true, target_prompt_index: 2, mode: "conversation_only" };
    });
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    await wrapped.send({
      type: "session.revert",
      requestId: "r",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "c" },
    } as ProviderInput);
    expect(requests.map(({ offset }) => offset)).toEqual([0, 2]);
    expect(events).toContainEqual({ type: "request.completed", requestId: "r" });
  });

  it("rejects a client message ID reused at multiple prompt indices", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    const request = vi.fn(async (method: string) =>
      method.endsWith("/points")
        ? { rewind_points: [0, 1].map((prompt_index) => ({ prompt_index, created_at: "t" })) }
        : method.endsWith("/updates")
          ? {
              updates: [userUpdate(0, "same"), userUpdate(1, "same")],
              totalCount: 2,
              hasMore: false,
            }
          : { success: true, target_prompt_index: 0, mode: "conversation_only" },
    );
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    await wrapped.send({
      type: "session.revert",
      requestId: "r",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "same" },
    } as ProviderInput);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.failed", requestId: "r" }),
    );
    expect(request.mock.calls.some(([method]) => method.endsWith("/execute"))).toBe(false);
  });

  it("supports target zero and confirms empty native history", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    let executed = false;
    const request = vi.fn(async (method: string) => {
      if (method.endsWith("/points"))
        return { rewind_points: executed ? [] : [{ prompt_index: 0, created_at: "t" }] };
      if (method.endsWith("/updates"))
        return { updates: [userUpdate(0, "first")], totalCount: 1, hasMore: false };
      executed = true;
      return { success: true, target_prompt_index: 0, mode: "conversation_only" };
    });
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    await wrapped.send({
      type: "session.revert",
      requestId: "r",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "first" },
    } as ProviderInput);
    expect(request).toHaveBeenCalledWith("_x.ai/rewind/execute", {
      sessionId: "n",
      targetPromptIndex: 0,
      force: true,
      mode: "conversation_only",
    });
    expect(events).toContainEqual({ type: "request.completed", requestId: "r" });
  });

  it("blocks subsequent prompts after execute outcome becomes unknown", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    const request = vi.fn(async (method: string) => {
      if (method.endsWith("/points"))
        return { rewind_points: [{ prompt_index: 0, created_at: "t" }] };
      if (method.endsWith("/updates"))
        return { updates: [userUpdate(0, "first")], totalCount: 1, hasMore: false };
      throw new Error("reply lost");
    });
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    await wrapped.send({
      type: "session.revert",
      requestId: "r",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "first" },
    } as ProviderInput);
    expect(bridge.blocked.has("n")).toBe(true);
    await wrapped.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "later",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "later" }] },
      },
    } as ProviderInput);
    expect(p.send).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "later",
        result: expect.objectContaining({ type: "failed" }),
      }),
    );
  });

  it("blocks revert while same-session configuration is outstanding", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    let executed = false;
    const request = vi.fn(async (method: string) => {
      if (method.endsWith("/points"))
        return { rewind_points: executed ? [] : [{ prompt_index: 0, created_at: "t" }] };
      if (method.endsWith("/updates"))
        return { updates: [userUpdate(0, "first")], totalCount: 1, hasMore: false };
      executed = true;
      return { success: true, target_prompt_index: 0, mode: "conversation_only" };
    });
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    await wrapped.send({
      type: "session.configure",
      sessionId: "s",
      requestId: "config",
      changes: {},
    } as ProviderInput);
    await wrapped.send({
      type: "session.revert",
      requestId: "blocked",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "first" },
    } as ProviderInput);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.failed", requestId: "blocked" }),
    );
    expect(request).not.toHaveBeenCalled();
    p.emit({ type: "request.completed", requestId: "config" });
    await wrapped.send({
      type: "session.revert",
      requestId: "allowed",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "first" },
    } as ProviderInput);
    expect(events).toContainEqual({ type: "request.completed", requestId: "allowed" });
  });

  it("keeps a pending revert lock when a second revert is rejected", async () => {
    const p = providerFixture();
    const bridge = new RewindBridge();
    let releasePoints!: (value: unknown) => void;
    let pointCalls = 0;
    let executed = false;
    const request = vi.fn(async (method: string) => {
      if (method.endsWith("/points") && pointCalls++ === 0)
        return new Promise((resolve) => {
          releasePoints = resolve;
        });
      if (method.endsWith("/points"))
        return {
          rewind_points: (executed ? [0] : [0, 1]).map((prompt_index) => ({
            prompt_index,
            created_at: "t",
          })),
        };
      if (method.endsWith("/updates"))
        return {
          updates: [userUpdate(0, "other"), userUpdate(1, "first")],
          totalCount: 2,
          hasMore: false,
        };
      executed = true;
      return { success: true, target_prompt_index: 1, mode: "conversation_only" };
    });
    bridge.natives.set("n", { cwd: "/w", closed: false, request });
    const wrapped = withRewind(p.value, bridge, ["session.revert.conversation"]);
    const events: ProviderEvent[] = [];
    wrapped.onEvent((event) => events.push(event));
    p.emit({
      type: "session.opened",
      sessionId: "s",
      capabilities: [],
      restoration: "core",
      cwd: "/w",
      persistence: { version: 1, data: { sessionId: "n" } },
    });
    p.emit({ type: "session.ready", sessionId: "s" });
    const revert = {
      type: "session.revert",
      requestId: "one",
      sessionId: "s",
      scope: "conversation",
      token: { nativeSessionId: "n", clientMessageId: "first" },
    } as ProviderInput;
    const first = wrapped.send(revert);
    await vi.waitFor(() => expect(releasePoints).toBeTypeOf("function"));
    await wrapped.send({ ...revert, requestId: "two" } as ProviderInput);
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.failed", requestId: "two" }),
    );
    await wrapped.send({
      type: "session.prompt",
      sessionId: "s",
      prompt: {
        clientMessageId: "during",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "during" }] },
      },
    } as ProviderInput);
    expect(p.send).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.prompt_result",
        clientMessageId: "during",
        result: expect.objectContaining({ type: "failed" }),
      }),
    );
    releasePoints!({
      rewind_points: [
        { prompt_index: 0, created_at: "t" },
        { prompt_index: 1, created_at: "t" },
      ],
    });
    await first;
    expect(request.mock.calls.filter(([method]) => method.endsWith("/execute"))).toHaveLength(1);
    expect(events).toContainEqual({ type: "request.completed", requestId: "one" });
  });
});

describe("rewind native transport", () => {
  it("preserves number and string request IDs while correlating extension replies", async () => {
    const h = streamFixture();
    const bridge = new RewindBridge();
    const transport = adaptRewindTransport(h.stream, bridge);
    const reader = transport.readable.getReader();
    const writer = transport.writable.getWriter();
    await writer.write({ jsonrpc: "2.0", id: 4, method: "session/new", params: { cwd: "/w" } });
    await writer.write({
      jsonrpc: "2.0",
      id: "4",
      method: "session/load",
      params: { cwd: "/w", sessionId: "loaded" },
    });
    h.push({ jsonrpc: "2.0", id: "4", result: {} });
    await reader.read();
    h.push({ jsonrpc: "2.0", id: 4, result: { sessionId: "new" } });
    await reader.read();
    const native = bridge.natives.get("new")!;
    const call = native.request("_x.ai/session/updates", { sessionId: "new" });
    await vi.waitFor(() => expect(h.writes).toHaveLength(3));
    const request = h.writes[2];
    if (!("id" in request)) throw new Error("Missing extension ID");
    h.push({
      jsonrpc: "2.0",
      id: request.id,
      result: { updates: [], totalCount: 0, hasMore: false },
    });
    await expect(call).resolves.toMatchObject({ totalCount: 0 });
    await reader.cancel();
    expect(bridge.natives.size).toBe(0);
  });

  it("injects the pending client ID into text and attachment blocks and preserves metadata", async () => {
    const h = streamFixture();
    const bridge = new RewindBridge();
    const transport = adaptRewindTransport(h.stream, bridge);
    const writer = transport.writable.getWriter();
    await writer.write({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w" } });
    h.push({ jsonrpc: "2.0", id: 1, result: { sessionId: "n" } });
    const reader = transport.readable.getReader();
    await reader.read();
    const native = bridge.natives.get("n")!;
    native.pending = { clientMessageId: "client-1", sessionId: "host" };
    await writer.write({
      jsonrpc: "2.0",
      id: 2,
      method: "session/prompt",
      params: {
        sessionId: "n",
        prompt: [
          { type: "text", text: "first", _meta: { keep: true } },
          { type: "image", data: "abc", _meta: { attachment: true } },
          { type: "text", text: "second" },
        ],
      },
    });
    const forwarded = h.writes.at(-1)!;
    expect(forwarded).toMatchObject({
      params: {
        prompt: [
          {
            type: "text",
            text: "first",
            _meta: { keep: true, "paseo.grok.rewind": { clientMessageId: "client-1" } },
          },
          {
            type: "image",
            data: "abc",
            _meta: { attachment: true, "paseo.grok.rewind": { clientMessageId: "client-1" } },
          },
          {
            type: "text",
            text: "second",
            _meta: { "paseo.grok.rewind": { clientMessageId: "client-1" } },
          },
        ],
      },
    });
    expect(native.pending).toBeUndefined();
    await reader.cancel();
  });

  it("rejects a pending prompt handoff if the native session does not match", async () => {
    const h = streamFixture();
    const bridge = new RewindBridge();
    const transport = adaptRewindTransport(h.stream, bridge);
    const writer = transport.writable.getWriter();
    await writer.write({ jsonrpc: "2.0", id: 1, method: "session/new", params: { cwd: "/w" } });
    h.push({ jsonrpc: "2.0", id: 1, result: { sessionId: "n" } });
    const reader = transport.readable.getReader();
    await reader.read();
    bridge.natives.get("n")!.pending = { clientMessageId: "client-1", sessionId: "host" };
    await expect(
      writer.write({
        jsonrpc: "2.0",
        id: 2,
        method: "session/prompt",
        params: { sessionId: "other", prompt: [{ type: "text", text: "x" }] },
      }),
    ).rejects.toThrow("session changed");
    await reader.cancel();
  });

  it("rejects pending extension calls on EOF and times out late replies", async () => {
    const h = streamFixture();
    const bridge = new RewindBridge();
    const transport = adaptRewindTransport(h.stream, bridge, 15);
    const reader = transport.readable.getReader();
    const writer = transport.writable.getWriter();
    await writer.write({
      jsonrpc: "2.0",
      id: 1,
      method: "session/load",
      params: { cwd: "/w", sessionId: "n" },
    });
    h.push({ jsonrpc: "2.0", id: 1, result: {} });
    await reader.read();
    const native = bridge.natives.get("n")!;
    await expect(native.request("_x.ai/session/updates", {})).rejects.toThrow("timed out");
    const pending = native.request("_x.ai/rewind/points", {});
    const rejected = expect(pending).rejects.toThrow("ended");
    h.end();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    await rejected;
  });
});
