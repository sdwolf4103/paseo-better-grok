import { randomUUID } from "node:crypto";
import { isSyntheticNotification } from "./notifications.js";
import { z } from "zod";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderInput,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";

const markerKey = "paseo.grok.rewind";
const markerSchema = z.object({ clientMessageId: z.string().min(1) });
const tokenSchema = markerSchema.extend({ nativeSessionId: z.string().min(1) });
const persistenceSchema = z.object({ data: z.object({ sessionId: z.string().min(1) }) });
const pointsSchema = z.object({
  rewind_points: z
    .array(z.object({ prompt_index: z.number().int().nonnegative(), created_at: z.string() }))
    .refine(
      (points) => new Set(points.map((point) => point.prompt_index)).size === points.length,
      "Grok returned duplicate rewind points.",
    ),
});
const resultSchema = z.object({
  success: z.boolean(),
  target_prompt_index: z.number().int().nonnegative(),
  mode: z.string(),
  error: z.string().nullish(),
});
const pageSchema = z.object({
  updates: z.array(z.unknown()),
  totalCount: z.number().int().nonnegative(),
  hasMore: z.boolean(),
});
const userSchema = z.object({
  sessionId: z.string(),
  update: z.object({
    sessionUpdate: z.literal("user_message_chunk"),
    content: z.object({ type: z.string(), _meta: z.record(z.string(), z.unknown()).optional() }),
    _meta: z.object({ promptIndex: z.number().int().nonnegative() }),
  }),
});
type Token = z.infer<typeof tokenSchema>;
type UserItem = Extract<ProviderTimelineItem, { type: "user_message" }>;
type Native = {
  cwd: string;
  closed: boolean;
  request(method: string, params: Record<string, unknown>): Promise<unknown>;
  pending?: { clientMessageId: string; row?: UserItem; sessionId: string };
};
type Session = { nativeId: string; native: Native; busy: boolean; ready: boolean };
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export class RewindBridge {
  readonly natives = new Map<string, Native>();
  readonly markers = new Map<string, Token>();
  readonly blocked = new Set<string>();
  readonly ineligible = new Set<string>();
  onMarked?: (sessionId: string, item: UserItem, token: Token) => void;
}

/** Correlates extension replies without changing ACP request IDs or process cleanup. */
export function adaptRewindTransport(
  source: AcpStream,
  bridge: RewindBridge,
  timeoutMs = 30_000,
): AcpStream {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const opens = new Map<string | number, { nativeId?: string; cwd: string }>();
  const owned = new Set<string>();
  const pending = new Map<
    string,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const retired = new Set<string>();
  const native: Native = {
    cwd: "",
    closed: false,
    request(method, params) {
      if (native.closed) return Promise.reject(new Error("Grok rewind transport is closed."));
      const id = `grok-rewind:${randomUUID()}`;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          retired.add(id);
          reject(new Error(`Grok ${method} timed out.`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        void writer.write({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) => {
          const call = pending.get(id);
          if (!call) return;
          clearTimeout(call.timer);
          pending.delete(id);
          retired.add(id);
          reject(new Error(errorText(error)));
        });
      });
    },
  };
  const stop = (reason: unknown) => {
    if (native.closed) return;
    native.closed = true;
    for (const call of pending.values()) {
      clearTimeout(call.timer);
      call.reject(new Error(errorText(reason)));
    }
    pending.clear();
    opens.clear();
    retired.clear();
    for (const id of owned) if (bridge.natives.get(id) === native) bridge.natives.delete(id);
  };
  return {
    readable: new ReadableStream<AcpStreamMessage>({
      async pull(output) {
        try {
          for (;;) {
            const next = await reader.read();
            if (next.done) {
              stop("Grok rewind transport ended.");
              output.close();
              return;
            }
            let message = next.value;
            if (!("method" in message) && typeof message.id === "string") {
              const call = pending.get(message.id);
              if (call) {
                pending.delete(message.id);
                clearTimeout(call.timer);
                if ("error" in message) call.reject(new Error(message.error.message));
                else if ("result" in message) call.resolve(message.result);
                continue;
              }
              if (retired.delete(message.id)) continue;
            }
            if (!("method" in message) && message.id !== null && opens.has(message.id)) {
              const opening = opens.get(message.id)!;
              opens.delete(message.id);
              if ("result" in message) {
                const result = record(message.result);
                const id =
                  opening.nativeId ??
                  (typeof result?.sessionId === "string" ? result.sessionId : undefined);
                if (id) {
                  native.cwd = opening.cwd;
                  owned.add(id);
                  bridge.natives.set(id, native);
                }
              }
            }
            if ("method" in message && message.method === "session/update") {
              const rawParams = record(message.params);
              const rawUpdate = record(rawParams?.update);
              const parsed = userSchema.safeParse(message.params);
              if (
                rawUpdate?.sessionUpdate === "user_message_chunk" &&
                typeof rawParams?.sessionId === "string" &&
                (!parsed.success ||
                  !markerSchema.safeParse(parsed.data.update.content._meta?.[markerKey]).success)
              )
                bridge.ineligible.add(rawParams.sessionId);
              if (parsed.success) {
                const { sessionId, update } = parsed.data;
                const marker = markerSchema.safeParse(update.content._meta?.[markerKey]);
                if (marker.success) {
                  const token = {
                    nativeSessionId: sessionId,
                    clientMessageId: marker.data.clientMessageId,
                  };
                  bridge.markers.set(token.clientMessageId, token);
                  const params = record(message.params)!;
                  message = {
                    ...message,
                    params: {
                      ...params,
                      update: { ...record(params.update), messageId: token.clientMessageId },
                    },
                  };
                }
              }
            }
            output.enqueue(message);
            return;
          }
        } catch (error) {
          stop(error);
          output.error(error);
        }
      },
      async cancel(reason) {
        stop(reason);
        await reader.cancel(reason);
      },
    }),
    writable: new WritableStream<AcpStreamMessage>({
      async write(message) {
        if (native.closed) throw new Error("Grok rewind transport is closed.");
        const params = "params" in message ? record(message.params) : undefined;
        if (
          "method" in message &&
          "id" in message &&
          message.id !== null &&
          (message.method === "session/new" || message.method === "session/load") &&
          typeof params?.cwd === "string"
        ) {
          opens.set(message.id, {
            cwd: params.cwd,
            nativeId:
              message.method === "session/load" && typeof params.sessionId === "string"
                ? params.sessionId
                : undefined,
          });
        }
        if (
          "method" in message &&
          message.method === "session/prompt" &&
          native.pending &&
          Array.isArray(params?.prompt)
        ) {
          const handoff = native.pending;
          if (
            typeof params.sessionId !== "string" ||
            bridge.natives.get(params.sessionId) !== native
          )
            throw new Error("Grok prompt session changed before rewind identity was written.");
          const marker = { clientMessageId: handoff.clientMessageId };
          const prompt = params.prompt.map((part: unknown) => {
            const block = record(part);
            return block && typeof block.type === "string"
              ? { ...block, _meta: { ...record(block._meta), [markerKey]: marker } }
              : part;
          });
          await writer.write({ ...message, params: { ...params, prompt } });
          native.pending = undefined;
          if (
            handoff.row &&
            prompt.some((part: unknown) => typeof record(part)?.type === "string")
          ) {
            const token = { ...marker, nativeSessionId: params.sessionId };
            bridge.markers.set(token.clientMessageId, token);
            bridge.onMarked?.(handoff.sessionId, handoff.row, token);
          }
          return;
        }
        await writer.write(message);
      },
      async close() {
        stop("Grok rewind transport closed.");
        await writer.close();
      },
      async abort(reason) {
        stop(reason);
        await writer.abort(reason);
      },
    }),
  };
}

async function resolveTarget(session: Session, token: Token) {
  const prompts = new Map<number, string>();
  let offset = 0;
  let total: number | undefined;
  for (;;) {
    const page = pageSchema.parse(
      await session.native.request("_x.ai/session/updates", {
        sessionId: session.nativeId,
        cwd: session.native.cwd,
        offset,
        limit: 128,
      }),
    );
    if (total !== undefined && page.totalCount !== total)
      throw new Error("Grok history changed during rewind validation.");
    total = page.totalCount;
    for (const entry of page.updates) {
      if (isSyntheticNotification(entry)) continue;
      const envelope = record(entry);
      const params = record(envelope?.params);
      const update = record(params?.update);
      if (envelope?.method !== "session/update" || update?.sessionUpdate !== "user_message_chunk")
        continue;
      const parsed = userSchema.parse(params);
      if (parsed.sessionId !== session.nativeId)
        throw new Error("Grok returned a different session's history.");
      const marker = markerSchema.safeParse(parsed.update.content._meta?.[markerKey]);
      if (!marker.success)
        throw new Error(
          "This conversation includes older or native-generated messages without rewind identity. Start a new conversation to use Rewind.",
        );
      const index = parsed.update._meta.promptIndex;
      const prior = prompts.get(index);
      if (prior !== undefined && prior !== marker.data.clientMessageId)
        throw new Error("Grok returned conflicting prompt identities.");
      prompts.set(index, marker.data.clientMessageId);
    }
    offset += page.updates.length;
    if (!page.hasMore) {
      if (offset !== total) throw new Error("Grok returned incomplete rewind history.");
      break;
    }
    if (!page.updates.length || offset >= total)
      throw new Error("Grok returned invalid rewind pagination.");
  }
  const matches = [...prompts].filter(([, id]) => id === token.clientMessageId);
  if (matches.length !== 1)
    throw new Error("The selected message has no unique current Grok rewind point.");
  return matches[0]![0];
}

/** Paseo owns timeline retirement and replay after this provider request completes. */
export function withRewind(
  connection: ProviderConnection,
  bridge: RewindBridge,
  hostCapabilities: readonly string[],
): ProviderConnection {
  const enabled =
    hostCapabilities.includes("session.revert.conversation") &&
    connection.capabilities.includes("session.persistence");
  const capabilities = enabled
    ? [...connection.capabilities, "session.revert.conversation"]
    : connection.capabilities;
  const sessions = new Map<string, Session>();
  const reverting = new Set<string>();
  const configuring = new Map<string, string>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  bridge.onMarked = (sessionId, item, token) => {
    if (enabled && !bridge.ineligible.has(token.nativeSessionId))
      emit({ type: "timeline.item", sessionId, item: { ...item, revertToken: token } });
  };
  const off = connection.onEvent((original) => {
    let event = original;
    if (event.type === "request.completed" || event.type === "request.failed")
      configuring.delete(event.requestId);
    if (event.type === "session.opened") {
      const persistence = persistenceSchema.safeParse(event.persistence);
      const nativeId = persistence.success ? persistence.data.data.sessionId : undefined;
      const native = nativeId ? bridge.natives.get(nativeId) : undefined;
      if (native && nativeId) {
        sessions.set(event.sessionId, { nativeId, native, busy: false, ready: false });
        if (enabled && event.restoration === "core" && !bridge.ineligible.has(nativeId))
          event = {
            ...event,
            capabilities: [...event.capabilities, "session.revert.conversation"],
          };
      }
    }
    if ("sessionId" in event) {
      const session = sessions.get(event.sessionId);
      if (session) {
        if (event.type === "session.ready") session.ready = true;
        if (event.type === "session.turn") session.busy = event.state === "started";
        if (
          event.type === "session.prompt_result" &&
          (event.result.type === "failed" || event.result.type === "completed")
        ) {
          if (session.native.pending?.clientMessageId === event.clientMessageId)
            session.native.pending = undefined;
        }
        if (event.type === "timeline.item" && event.item.type === "user_message") {
          const handoff = session.native.pending;
          if (handoff && handoff.clientMessageId === event.item.clientMessageId)
            handoff.row = event.item;
        }
        if (event.type === "session.closed" || event.type === "session.runtime_failed")
          sessions.delete(event.sessionId);
      }
    }
    // ACP replays user rows before session.opened binds the host session.
    if (enabled && event.type === "timeline.item" && event.item.type === "user_message") {
      const item = event.item;
      const token = item.messageId ? bridge.markers.get(item.messageId) : undefined;
      const session = sessions.get(event.sessionId);
      if (
        token &&
        (!session || token.nativeSessionId === session.nativeId) &&
        !bridge.ineligible.has(token.nativeSessionId)
      )
        event = {
          ...event,
          item: {
            ...item,
            id: token.clientMessageId,
            clientMessageId: token.clientMessageId,
            revertToken: token,
          },
        };
    }
    emit(event);
  });
  return {
    version: connection.version,
    capabilities,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(input: ProviderInput) {
      const session = "sessionId" in input ? sessions.get(input.sessionId) : undefined;
      if (input.type === "session.revert") {
        let executing = false;
        let acquired = false;
        try {
          if (!enabled || input.scope !== "conversation")
            throw new Error("Only conversation rewind is supported.");
          if (
            !session ||
            !session.ready ||
            session.busy ||
            session.native.closed ||
            session.native.pending ||
            reverting.has(input.sessionId) ||
            [...configuring.values()].includes(input.sessionId)
          )
            throw new Error("Wait for Grok to finish before rewinding.");
          if (bridge.ineligible.has(session.nativeId))
            throw new Error(
              "This conversation includes messages without rewind identity. Start a new conversation to use Rewind.",
            );
          if (bridge.blocked.has(session.nativeId))
            throw new Error(
              "Grok rewind outcome needs review before this conversation can continue.",
            );
          const token = tokenSchema.parse(input.token);
          if (token.nativeSessionId !== session.nativeId)
            throw new Error("Rewind token belongs to a different Grok session.");
          reverting.add(input.sessionId);
          acquired = true;
          const before = pointsSchema.parse(
            await session.native.request("_x.ai/rewind/points", { sessionId: session.nativeId }),
          ).rewind_points;
          const index = await resolveTarget(session, token);
          if (!before.some((point) => point.prompt_index === index))
            throw new Error("Grok rewind point is stale.");
          const current = pointsSchema.parse(
            await session.native.request("_x.ai/rewind/points", { sessionId: session.nativeId }),
          ).rewind_points;
          if (JSON.stringify(current) !== JSON.stringify(before))
            throw new Error("Grok history changed before rewind.");
          executing = true;
          bridge.blocked.add(session.nativeId);
          const result = resultSchema.parse(
            await session.native.request("_x.ai/rewind/execute", {
              sessionId: session.nativeId,
              targetPromptIndex: index,
              force: true,
              mode: "conversation_only",
            }),
          );
          if (!result.success) {
            bridge.blocked.delete(session.nativeId);
            executing = false;
            throw new Error(result.error ?? "Grok could not rewind the conversation.");
          }
          if (result.target_prompt_index !== index || result.mode !== "conversation_only")
            throw new Error("Grok returned an unexpected rewind result.");
          const after = pointsSchema.parse(
            await session.native.request("_x.ai/rewind/points", { sessionId: session.nativeId }),
          ).rewind_points;
          if (
            JSON.stringify(after) !==
            JSON.stringify(before.filter((point) => point.prompt_index < index))
          )
            throw new Error("Grok did not confirm the requested rewind.");
          bridge.blocked.delete(session.nativeId);
          emit({ type: "request.completed", requestId: input.requestId });
        } catch (error) {
          emit({
            type: "request.failed",
            requestId: input.requestId,
            error: {
              message: executing
                ? `Grok rewind outcome needs review; further prompts are blocked: ${errorText(error)}`
                : errorText(error),
            },
          });
        } finally {
          if (acquired) reverting.delete(input.sessionId);
        }
        return;
      }
      if (input.type === "session.prompt" && session && enabled) {
        if (
          bridge.blocked.has(session.nativeId) ||
          reverting.has(input.sessionId) ||
          session.native.pending
        ) {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: {
              type: "failed",
              error: { message: "Grok has a pending prompt or rewind. Wait for it to finish." },
            },
          });
          return;
        }
        session.native.pending = {
          clientMessageId: input.prompt.clientMessageId,
          sessionId: input.sessionId,
        };
      }
      if (
        input.type === "session.configure" &&
        session &&
        (bridge.blocked.has(session.nativeId) || reverting.has(input.sessionId))
      ) {
        emit({
          type: "request.failed",
          requestId: input.requestId,
          error: { message: "Grok rewind must finish before configuration changes." },
        });
        return;
      }
      if (input.type === "session.configure") configuring.set(input.requestId, input.sessionId);
      try {
        await connection.send(input);
      } catch (error) {
        if (input.type === "session.configure") configuring.delete(input.requestId);
        if (
          input.type === "session.prompt" &&
          session?.native.pending?.clientMessageId === input.prompt.clientMessageId
        )
          session.native.pending = undefined;
        throw error;
      }
    },
    async close() {
      off();
      bridge.onMarked = undefined;
      listeners.clear();
      sessions.clear();
      await connection.close();
    },
  };
}
