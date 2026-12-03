import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const safeCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
interface ModelRequest {
  modelId: string;
  sequence: number;
}

/** Adapt Grok's per-call usage into ACP's current context-window update. */
export function adaptUsage(source: AcpStream): AcpStream {
  const requests = new Map<string | number, { method: string; params: unknown }>();
  const modelRequests = new Map<string | number, ModelRequest>();
  const sizes = new Map<string, number>();
  let nativeSessionId: string | undefined;
  let currentModelId: string | undefined;
  let latestModelRequest = 0;
  let lastAppliedModelRequest = 0;
  let nativeUsageSeen = false;

  const observeModelState = (state: unknown) => {
    if (!isRecord(state) || typeof state.currentModelId !== "string") return;
    currentModelId = state.currentModelId;
    if (!Array.isArray(state.availableModels)) return;
    sizes.clear();
    for (const model of state.availableModels) {
      if (!isRecord(model) || typeof model.modelId !== "string" || !isRecord(model._meta)) continue;
      const size = model._meta.totalContextTokens;
      if (typeof size === "number" && Number.isSafeInteger(size) && size > 0)
        sizes.set(model.modelId, size);
      else sizes.delete(model.modelId);
    }
  };

  const observeOutgoing = (message: AcpStreamMessage) => {
    if (!("method" in message) || !("id" in message)) return;
    const id = message.id;
    if (id === null) return;
    const params = message.params;
    requests.set(id, { method: message.method, params });
    if (!isRecord(params)) return;

    if (message.method === "session/new") {
      nativeSessionId = undefined;
      currentModelId = undefined;
      nativeUsageSeen = false;
      return;
    }
    if (message.method === "session/load") {
      nativeSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
      currentModelId = undefined;
      nativeUsageSeen = false;
      return;
    }
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || sessionId !== nativeSessionId) return;

    let modelId: string | undefined;
    if (message.method === "session/set_model" && typeof params.modelId === "string")
      modelId = params.modelId;
    else if (
      message.method === "session/set_config_option" &&
      params.configId === "model" &&
      typeof params.value === "string"
    )
      modelId = params.value;
    if (modelId !== undefined) {
      const sequence = ++latestModelRequest;
      modelRequests.set(id, { modelId, sequence });
    }
  };

  const observeResponse = (message: AcpStreamMessage) => {
    if (!("id" in message) || message.id === null || "method" in message) return;
    const request = requests.get(message.id);
    if (!request) return;
    requests.delete(message.id);
    if ("error" in message) {
      modelRequests.delete(message.id);
      return;
    }
    if (!isRecord(message.result)) return;

    if (request.method === "session/new") {
      nativeSessionId =
        typeof message.result.sessionId === "string" ? message.result.sessionId : undefined;
      observeModelState(message.result.models);
    } else if (request.method === "session/load") {
      observeModelState(message.result.models);
    }

    const modelRequest = modelRequests.get(message.id);
    if (modelRequest) {
      modelRequests.delete(message.id);
      if (modelRequest.sequence > lastAppliedModelRequest) {
        currentModelId = modelRequest.modelId;
        lastAppliedModelRequest = modelRequest.sequence;
      }
    }
  };

  const observeNative = (message: AcpStreamMessage) => {
    if (
      !("method" in message) ||
      "id" in message ||
      message.method !== "_x.ai/session_notification"
    ) {
      if (
        "method" in message &&
        !("id" in message) &&
        message.method === "session/update" &&
        isRecord(message.params) &&
        message.params.sessionId === nativeSessionId &&
        isRecord(message.params.update) &&
        message.params.update.sessionUpdate === "usage_update" &&
        safeCount(message.params.update.used) &&
        typeof message.params.update.size === "number" &&
        Number.isSafeInteger(message.params.update.size) &&
        message.params.update.size > 0
      )
        nativeUsageSeen = true;
      return;
    }
    const params = message.params;
    if (
      !isRecord(params) ||
      params.sessionId !== nativeSessionId ||
      !isRecord(params.update) ||
      (isRecord(params._meta) && params._meta.isReplay === true) ||
      (isRecord(params.update._meta) && params.update._meta.isReplay === true)
    )
      return;
    const update = params.update;
    if (update.sessionUpdate === "model_changed" && typeof update.model_id === "string") {
      if (modelRequests.size === 0) currentModelId = update.model_id;
      return;
    }
    if (update.sessionUpdate !== "response_completed" || modelRequests.size > 0 || nativeUsageSeen)
      return;
    const usage = update.usage;
    if (!isRecord(usage)) return;
    const counters = [
      usage.input_tokens,
      usage.output_tokens,
      usage.cache_read_input_tokens,
      usage.cache_creation_input_tokens,
    ];
    if (!counters.every(safeCount)) return;
    const used = counters.reduce((total, count) => total + count, 0);
    if (!safeCount(used) || !currentModelId) return;
    const size = sizes.get(currentModelId);
    if (size === undefined) return;
    return { sessionId: params.sessionId as string, used, size };
  };

  const sourceReader = source.readable.getReader();
  let controller: ReadableStreamDefaultController<AcpStreamMessage>;
  const readable = new ReadableStream<AcpStreamMessage>({
    start(next) {
      controller = next;
    },
    async pull() {
      try {
        const { done, value } = await sourceReader.read();
        if (done) {
          controller.close();
          return;
        }
        observeResponse(value);
        const usage = observeNative(value);
        controller.enqueue(value);
        if (usage) syntheticUsage(usage.sessionId, usage.used, usage.size);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      await sourceReader.cancel(reason);
    },
  });

  function syntheticUsage(sessionId: string, used: number, size: number) {
    controller.enqueue({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "usage_update", used, size } },
    });
  }

  const sourceWriter = source.writable.getWriter();
  const writable = new WritableStream<AcpStreamMessage>({
    write(message) {
      observeOutgoing(message);
      return sourceWriter.write(message);
    },
    close() {
      return sourceWriter.close();
    },
    abort(reason) {
      return sourceWriter.abort(reason);
    },
  });
  return { readable, writable };
}
