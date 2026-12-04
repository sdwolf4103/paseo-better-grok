import { describe, expect, it } from "vitest";
import { runAcpProvider, type AcpStream, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { adaptUsage } from "./usage.js";

const catalog = {
  currentModelId: "model-a",
  availableModels: [
    { modelId: "model-a", _meta: { totalContextTokens: 200_000 } },
    { modelId: "model-b", _meta: { totalContextTokens: 100_000 } },
  ],
};
const sessionId = "parent-session";

function harness() {
  let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
  const sent: AcpStreamMessage[] = [];
  const adapter = adaptUsage({
    readable: new ReadableStream<AcpStreamMessage>({
      start(controller) {
        incoming = controller;
      },
    }),
    writable: new WritableStream<AcpStreamMessage>({
      write(message) {
        sent.push(message);
      },
    }),
  } satisfies AcpStream);
  const reader = adapter.readable.getReader();
  const writer = adapter.writable.getWriter();
  return {
    reader,
    writer,
    sent,
    emit: (message: AcpStreamMessage) => incoming.enqueue(message),
    async send(message: AcpStreamMessage) {
      await writer.write(message);
      return sent.at(-1)!;
    },
    async read() {
      const next = await reader.read();
      if (next.done) throw new Error("unexpected end of ACP stream");
      return next.value;
    },
    async open() {
      await this.send({ jsonrpc: "2.0", id: 1, method: "session/new", params: {} });
      this.emit({ jsonrpc: "2.0", id: 1, result: { sessionId, models: catalog } });
      return this.read();
    },
  };
}

const responseCompleted = (id: string, usage: Record<string, unknown>, sid = sessionId) => ({
  jsonrpc: "2.0" as const,
  method: "_x.ai/session_notification",
  params: { sessionId: sid, update: { sessionUpdate: "response_completed", id, usage } },
});
const usageEvent = (used: number, size = 200_000) => ({
  jsonrpc: "2.0" as const,
  method: "session/update",
  params: { sessionId, update: { sessionUpdate: "usage_update", used, size } },
});
const counters = {
  input_tokens: 200,
  output_tokens: 5,
  cache_read_input_tokens: 20_608,
  cache_creation_input_tokens: 0,
  reasoning_tokens: 900,
};

async function nextUsage(h: ReturnType<typeof harness>) {
  const original = responseCompleted("call", counters);
  h.emit(original);
  return { original, first: await h.read(), second: await h.read() };
}

describe("Grok ACP context usage adapter", () => {
  it("emits the latest parent-call snapshot after the untouched response", async () => {
    const h = harness();
    await h.open();
    const { original, first, second } = await nextUsage(h);
    expect(first).toBe(original);
    expect(second).toEqual(usageEvent(20_813));
    expect(original.params.update.usage).toEqual(counters);
  });

  it("does not accumulate calls or include child sessions or turn aggregates", async () => {
    const h = harness();
    await h.open();
    const first = responseCompleted("one", counters);
    h.emit(first);
    expect(await h.read()).toBe(first);
    expect(await h.read()).toEqual(usageEvent(20_813));

    const child = responseCompleted("child", counters, "child-session");
    h.emit(child);
    expect(await h.read()).toBe(child);
    const aggregate = {
      jsonrpc: "2.0" as const,
      method: "_x.ai/session_notification",
      params: {
        sessionId,
        update: { sessionUpdate: "turn_completed", usage: { totalTokens: 61_751 } },
      },
    };
    h.emit(aggregate);
    expect(await h.read()).toBe(aggregate);

    const second = responseCompleted("two", {
      input_tokens: 200,
      output_tokens: 5,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    });
    h.emit(second);
    expect(await h.read()).toBe(second);
    expect(await h.read()).toEqual(usageEvent(205));
  });

  it("emits real zero, but ignores unknown, malformed, unsafe, and replayed usage", async () => {
    const h = harness();
    await h.open();
    const variants = [
      {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0 },
      {
        input_tokens: -1,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      {
        input_tokens: Number.MAX_SAFE_INTEGER,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      {
        input_tokens: 1.5,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    ];
    for (const [index, usage] of variants.entries()) {
      const original = responseCompleted(String(index), usage);
      h.emit(original);
      expect(await h.read()).toBe(original);
      if (index === 0) expect(await h.read()).toEqual(usageEvent(0));
    }
    const replayBase = responseCompleted("replay", counters);
    const replay = {
      ...replayBase,
      params: { ...replayBase.params, _meta: { isReplay: true } },
    };
    h.emit(replay);
    expect(await h.read()).toBe(replay);
  });

  it("uses native usage_update as authority and does not synthesize a competing value", async () => {
    const h = harness();
    await h.open();
    const native = usageEvent(0, 200_000);
    h.emit(native);
    expect(await h.read()).toBe(native);
    const original = responseCompleted("call", counters);
    h.emit(original);
    expect(await h.read()).toBe(original);
    const heartbeat = { jsonrpc: "2.0" as const, method: "heartbeat", params: {} };
    const done = h.read();
    h.emit(heartbeat);
    expect(await done).toBe(heartbeat);
  });

  it("tracks catalog models through set_model and set_config_option replies", async () => {
    const h = harness();
    await h.open();
    await h.send({
      jsonrpc: "2.0",
      id: 2,
      method: "session/set_model",
      params: { sessionId, modelId: "model-b" },
    });
    const duringSwitch = responseCompleted("during", counters);
    h.emit(duringSwitch);
    expect(await h.read()).toBe(duringSwitch);
    const changed = {
      jsonrpc: "2.0" as const,
      method: "_x.ai/session_notification",
      params: { sessionId, update: { sessionUpdate: "model_changed", model_id: "runtime-alias" } },
    };
    h.emit(changed);
    expect(await h.read()).toBe(changed);
    h.emit({ jsonrpc: "2.0", id: 2, result: { _meta: { model: { Ok: "runtime-alias" } } } });
    expect(await h.read()).toMatchObject({ id: 2 });
    const afterSwitch = responseCompleted("after", counters);
    h.emit(afterSwitch);
    expect(await h.read()).toBe(afterSwitch);
    expect(await h.read()).toEqual(usageEvent(20_813, 100_000));

    await h.send({
      jsonrpc: "2.0",
      id: 3,
      method: "session/set_config_option",
      params: { sessionId, configId: "model", value: "model-a" },
    });
    h.emit({ jsonrpc: "2.0", id: 3, error: { code: -1, message: "rejected" } });
    expect(await h.read()).toMatchObject({ id: 3, error: { message: "rejected" } });
    const afterFailure = responseCompleted("failure", counters);
    h.emit(afterFailure);
    expect(await h.read()).toBe(afterFailure);
    expect(await h.read()).toEqual(usageEvent(20_813, 100_000));

    await h.send({
      jsonrpc: "2.0",
      id: 4,
      method: "session/set_config_option",
      params: { sessionId, configId: "model", value: "model-a" },
    });
    h.emit({ jsonrpc: "2.0", id: 4, result: { configOptions: [] } });
    expect(await h.read()).toMatchObject({ id: 4, result: { configOptions: [] } });
    const restored = responseCompleted("restored", counters);
    h.emit(restored);
    expect(await h.read()).toBe(restored);
    expect(await h.read()).toEqual(usageEvent(20_813));
  });

  it("does not guess a size for an unrecognized model", async () => {
    const h = harness();
    await h.open();
    const changed = {
      jsonrpc: "2.0" as const,
      method: "_x.ai/session_notification",
      params: { sessionId, update: { sessionUpdate: "model_changed", model_id: "unknown" } },
    };
    h.emit(changed);
    await h.read();
    const original = responseCompleted("unknown-model", counters);
    h.emit(original);
    expect(await h.read()).toBe(original);
    const heartbeat = { jsonrpc: "2.0" as const, method: "heartbeat", params: {} };
    const done = h.read();
    h.emit(heartbeat);
    expect(await done).toBe(heartbeat);
  });

  it("keeps the highest-sequence successful model when overlapping requests settle out of order", async () => {
    const h = harness();
    await h.open();
    await h.send({
      jsonrpc: "2.0",
      id: 20,
      method: "session/set_model",
      params: { sessionId, modelId: "model-b" },
    });
    await h.send({
      jsonrpc: "2.0",
      id: 21,
      method: "session/set_config_option",
      params: { sessionId, configId: "model", value: "model-a" },
    });

    h.emit({ jsonrpc: "2.0", id: 20, result: { _meta: { model: { Ok: "runtime-b" } } } });
    expect(await h.read()).toMatchObject({ id: 20 });
    h.emit({ jsonrpc: "2.0", id: 21, error: { code: -1, message: "rejected" } });
    expect(await h.read()).toMatchObject({ id: 21, error: { message: "rejected" } });
    const afterEarlierSuccess = responseCompleted("earlier-success", counters);
    h.emit(afterEarlierSuccess);
    expect(await h.read()).toBe(afterEarlierSuccess);
    expect(await h.read()).toEqual(usageEvent(20_813, 100_000));

    await h.send({
      jsonrpc: "2.0",
      id: 22,
      method: "session/set_model",
      params: { sessionId, modelId: "model-a" },
    });
    await h.send({
      jsonrpc: "2.0",
      id: 23,
      method: "session/set_config_option",
      params: { sessionId, configId: "model", value: "model-b" },
    });
    h.emit({ jsonrpc: "2.0", id: 23, result: { configOptions: [] } });
    expect(await h.read()).toMatchObject({ id: 23 });
    h.emit({ jsonrpc: "2.0", id: 22, result: { _meta: { model: { Ok: "runtime-b" } } } });
    expect(await h.read()).toMatchObject({ id: 22 });
    const afterLaterSuccess = responseCompleted("later-success", counters);
    h.emit(afterLaterSuccess);
    expect(await h.read()).toBe(afterLaterSuccess);
    expect(await h.read()).toEqual(usageEvent(20_813, 100_000));
  });

  it("uses the loaded resident model catalog for its active context size", async () => {
    const h = harness();
    await h.send({
      jsonrpc: "2.0",
      id: 10,
      method: "session/load",
      params: { sessionId, cwd: "/tmp", mcpServers: [] },
    });
    h.emit({
      jsonrpc: "2.0",
      id: 10,
      result: { models: { ...catalog, currentModelId: "model-b" } },
    });
    expect(await h.read()).toMatchObject({ id: 10 });
    const { second } = await nextUsage(h);
    expect(second).toEqual(usageEvent(20_813, 100_000));
  });
});

describe("public ACP usage event integration", () => {
  it("delivers the synthesized context reading as session.usage", async () => {
    let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
    const provider = runAcpProvider({
      id: "usage-test",
      label: "Usage test",
      connector: () =>
        adaptUsage({
          readable: new ReadableStream<AcpStreamMessage>({
            start(controller) {
              incoming = controller;
            },
          }),
          writable: new WritableStream<AcpStreamMessage>({
            write(message) {
              if (!("method" in message) || !("id" in message)) return;
              if (message.method === "initialize")
                incoming.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { protocolVersion: 1, agentCapabilities: {} },
                });
              else if (message.method === "session/new") {
                incoming.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { sessionId, models: catalog },
                });
                incoming.enqueue(responseCompleted("call", counters));
              }
            },
          }),
        }),
    });
    const connection = await provider.connect({ versions: [1], capabilities: [] });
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
        .poll(() => events.find((event) => event.type === "session.usage"))
        .toMatchObject({
          type: "session.usage",
          sessionId: "boundary-session",
          usage: { contextWindowUsedTokens: 20_813, contextWindowMaxTokens: 200_000 },
        });
    } finally {
      await connection.close();
    }
  });
});
