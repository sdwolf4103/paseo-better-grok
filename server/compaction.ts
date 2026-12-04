import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AcpStream, AcpStreamMessage, AcpTransformer } from "@getpaseo/plugin/server/acp";
import { compactionSchema, type Compaction } from "../shared/compaction.js";

const snapshotMethod = "_grok_plugin/compaction";
const envelope = z
  .object({ sessionId: z.string(), update: z.record(z.string(), z.unknown()) })
  .passthrough();
const vendorEvent = z.enum([
  "auto_compact_started",
  "auto_compact_completed",
  "auto_compact_failed",
  "auto_compact_cancelled",
  "auto_compact_canceled",
]);
const sessionParams = z.object({ sessionId: z.string() });
const openParams = z.object({ sessionId: z.string().optional() });
const promptParams = z.object({
  sessionId: z.string(),
  prompt: z.array(z.object({ type: z.string(), text: z.string().optional() }).passthrough()),
});
type Row = Compaction;
type PendingPrompt = {
  sessionId: string;
  operationId: string;
  manual: boolean;
  superseded: boolean;
};

export const compactionPresentation: AcpTransformer = {
  notification(notification, context) {
    if (notification.method !== snapshotMethod) {
      if (notification.method === "_x.ai/session_notification") {
        const params = envelope.safeParse(notification.params);
        if (
          params.success &&
          vendorEvent.safeParse(params.data.update.sessionUpdate).success &&
          (params.data.update.compactionId === undefined ||
            typeof params.data.update.compactionId === "string")
        )
          return [];
      }
      return null;
    }
    const data = compactionSchema.safeParse(notification.params);
    if (!data.success) return null;
    return {
      type: "timeline",
      item: {
        type: "plugin",
        id: `grok-compaction-${context.sessionId}-${data.data.operationId}`,
        pluginId: "grok-plan-approval",
        kind: "compaction",
        version: 1,
        data: data.data,
      },
    };
  },
};

/** Project native compaction lifecycle onto operation-scoped plugin timeline items. */
export function adaptCompaction(source: AcpStream): AcpStream {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const rows = new Map<string, Map<string, Row>>();
  const active = new Map<string, string>();
  const prompts = new Map<string | number, PendingPrompt>();
  const opens = new Map<string | number, { kind: "new" | "load"; sessionId?: string }>();
  const knownSessions = new Set<string>();
  let controller: ReadableStreamDefaultController<AcpStreamMessage>;
  let closed = false;
  let stopping: Promise<void> | undefined;
  const epoch = randomUUID();
  let nextNativeOperation = 0;
  const nativeOperationId = (nativeId?: string) =>
    `native:${epoch}:${nativeId === undefined ? `anonymous:${++nextNativeOperation}` : `id:${nativeId}`}`;
  const row = (sessionId: string, operationId: string) => rows.get(sessionId)?.get(operationId);
  const publish = (sessionId: string, operationId: string) => {
    const value = row(sessionId, operationId);
    if (closed || !value) return;
    try {
      controller.enqueue({
        jsonrpc: "2.0",
        method: snapshotMethod,
        params: { sessionId, ...value },
      });
    } catch {
      // A canceled consumer cannot receive updates; source cleanup must still proceed.
    }
  };
  const save = (sessionId: string, value: Row) => {
    let history = rows.get(sessionId);
    if (!history) rows.set(sessionId, (history = new Map()));
    history.set(value.operationId, value);
    publish(sessionId, value.operationId);
  };
  const setStatus = (
    sessionId: string,
    operationId: string,
    status: Row["status"],
    reconcileUnknown = false,
  ) => {
    const previous = row(sessionId, operationId);
    if (
      !previous ||
      (previous.status !== "running" && !(reconcileUnknown && previous.status === "unknown"))
    )
      return;
    save(sessionId, { ...previous, status });
  };
  const setUnknownActive = (sessionId: string) => {
    const operationId = active.get(sessionId);
    if (operationId) setStatus(sessionId, operationId, "unknown");
  };
  const setNativeId = (sessionId: string, operationId: string, nativeId: string | undefined) => {
    const previous = row(sessionId, operationId);
    if (!previous || !nativeId || previous.nativeId === nativeId) return;
    if (previous.nativeId) return;
    save(sessionId, { ...previous, nativeId });
  };
  const begin = (sessionId: string, operationId: string, nativeId?: string) => {
    const previous = row(sessionId, operationId);
    if (previous) {
      if (previous.nativeId && nativeId && previous.nativeId !== nativeId) return;
      if (previous.status === "running") setNativeId(sessionId, operationId, nativeId);
      else if (previous.status === "unknown" && active.get(sessionId) === operationId) {
        save(sessionId, {
          ...previous,
          ...(nativeId ? { nativeId } : {}),
          status: "running",
        });
      }
      return;
    }
    setUnknownActive(sessionId);
    active.set(sessionId, operationId);
    save(sessionId, { operationId, ...(nativeId ? { nativeId } : {}), status: "running" });
  };
  const findOperation = (sessionId: string, nativeId?: string) => {
    if (nativeId !== undefined) {
      for (const value of rows.get(sessionId)?.values() ?? [])
        if (value.nativeId === nativeId) return value.operationId;
    }
    const current = active.get(sessionId);
    const previous = current ? row(sessionId, current) : undefined;
    if (
      previous &&
      (previous.status === "completed" ||
        previous.status === "failed" ||
        previous.status === "cancelled")
    )
      return nativeId === undefined ? current : undefined;
    if (
      nativeId !== undefined &&
      previous?.nativeId !== undefined &&
      previous.nativeId !== nativeId
    )
      return undefined;
    return current;
  };
  const finish = (sessionId: string, status: Row["status"], nativeId?: string) => {
    const operationId = findOperation(sessionId, nativeId) ?? nativeOperationId(nativeId);
    if (!row(sessionId, operationId)) {
      save(sessionId, { operationId, ...(nativeId !== undefined ? { nativeId } : {}), status });
    } else {
      setNativeId(sessionId, operationId, nativeId);
      setStatus(sessionId, operationId, status, true);
    }
  };
  const isReplay = (params: Record<string, unknown>, update: Record<string, unknown>) => {
    const replayMeta = z.object({ isReplay: z.boolean().optional() });
    const outer = replayMeta.safeParse(params._meta);
    const inner = replayMeta.safeParse(update._meta);
    return (
      (outer.success && outer.data.isReplay === true) ||
      (inner.success && inner.data.isReplay === true)
    );
  };
  const validNativeId = (update: Record<string, unknown>) =>
    update.compactionId === undefined || typeof update.compactionId === "string"
      ? (update.compactionId as string | undefined)
      : undefined;
  const observeVendor = (message: AcpStreamMessage) => {
    if (
      !("method" in message) ||
      "id" in message ||
      message.method !== "_x.ai/session_notification"
    )
      return false;
    const parsed = envelope.safeParse(message.params);
    if (!parsed.success || !knownSessions.has(parsed.data.sessionId)) return false;
    const { sessionId, update } = parsed.data;
    if (!vendorEvent.safeParse(update.sessionUpdate).success) return false;
    if (update.compactionId !== undefined && typeof update.compactionId !== "string") return false;
    const nativeId = validNativeId(update);
    if (isReplay(parsed.data as Record<string, unknown>, update)) return true;
    if (update.sessionUpdate === "auto_compact_started") {
      const matched = findOperation(sessionId, nativeId);
      const previous = matched ? row(sessionId, matched) : undefined;
      const operationId =
        matched &&
        (nativeId !== undefined ||
          !previous ||
          previous.status === "running" ||
          previous.status === "unknown")
          ? matched
          : nativeOperationId(nativeId);
      begin(sessionId, operationId, nativeId);
      return true;
    }
    finish(
      sessionId,
      update.sessionUpdate === "auto_compact_completed"
        ? "completed"
        : update.sessionUpdate === "auto_compact_failed"
          ? "failed"
          : "cancelled",
      nativeId,
    );
    return true;
  };
  const observeStandard = (message: AcpStreamMessage) => {
    if (!("method" in message) || "id" in message || message.method !== "session/update")
      return false;
    const params = z
      .object({ sessionId: z.string(), update: z.record(z.string(), z.unknown()) })
      .passthrough()
      .safeParse(message.params);
    if (!params.success || params.data.update.sessionUpdate !== "compaction_update") return false;
    const { sessionId, update } = params.data;
    if (!knownSessions.has(sessionId)) return true;
    const lifecycle = z
      .object({
        compactionId: z.string(),
        status: z.enum(["in_progress", "completed", "failed", "cancelled"]),
      })
      .safeParse(update);
    if (!lifecycle.success) return true;
    const nativeId = lifecycle.data.compactionId;
    const replay = isReplay(params.data as Record<string, unknown>, update);
    if (replay) {
      if (lifecycle.data.status === "in_progress") return true;
      const operationId = `native:${nativeId}`;
      save(sessionId, {
        operationId,
        nativeId,
        status:
          lifecycle.data.status === "completed"
            ? "completed"
            : lifecycle.data.status === "cancelled"
              ? "cancelled"
              : "failed",
      });
      return true;
    }
    if (lifecycle.data.status === "in_progress") {
      const operationId = findOperation(sessionId, nativeId) ?? nativeOperationId(nativeId);
      begin(sessionId, operationId, nativeId);
      return true;
    }
    if (["completed", "failed", "cancelled"].includes(lifecycle.data.status)) {
      finish(
        sessionId,
        lifecycle.data.status === "completed"
          ? "completed"
          : lifecycle.data.status === "cancelled"
            ? "cancelled"
            : "failed",
        nativeId,
      );
    }
    return true;
  };
  const markAllUnknown = () => {
    for (const sessionId of knownSessions) setUnknownActive(sessionId);
  };
  const stop = () => {
    if (stopping) return stopping;
    markAllUnknown();
    closed = true;
    stopping = (async () => {
      await reader.cancel();
      await writer.close();
    })();
    return stopping;
  };

  return {
    readable: new ReadableStream({
      start(output) {
        controller = output;
        void (async () => {
          try {
            while (!closed) {
              const next = await reader.read();
              if (closed) return;
              if (next.done) {
                markAllUnknown();
                await stop();
                output.close();
                return;
              }
              const message = next.value;
              const vendorObserved = observeVendor(message);
              const standardObserved = !vendorObserved && observeStandard(message);
              if (vendorObserved) output.enqueue(message);
              if (standardObserved || vendorObserved) continue;
              if ("id" in message && message.id !== null) {
                const open = opens.get(message.id);
                if (open && ("result" in message || "error" in message)) {
                  if ("result" in message) {
                    if (open.kind === "new") {
                      const result = openParams.safeParse(message.result);
                      if (result.success && result.data.sessionId)
                        knownSessions.add(result.data.sessionId);
                    } else if (open.sessionId) knownSessions.add(open.sessionId);
                  }
                  opens.delete(message.id);
                }
                const pending = prompts.get(message.id);
                if (pending && ("result" in message || "error" in message)) {
                  prompts.delete(message.id);
                  const status =
                    "error" in message && pending.manual
                      ? "failed"
                      : z
                            .object({ stopReason: z.string().optional() })
                            .safeParse("result" in message ? message.result : undefined).data
                            ?.stopReason === "cancelled"
                        ? "cancelled"
                        : "unknown";
                  setStatus(pending.sessionId, pending.operationId, status, true);
                  const activeOperationId = active.get(pending.sessionId);
                  if (
                    !pending.superseded &&
                    activeOperationId &&
                    activeOperationId !== pending.operationId
                  )
                    setStatus(
                      pending.sessionId,
                      activeOperationId,
                      status === "failed" ? "unknown" : status,
                      true,
                    );
                }
              }
              output.enqueue(message);
            }
          } catch (error) {
            markAllUnknown();
            if (!closed) output.error(error);
            await stop().catch(() => {});
          }
        })();
      },
      cancel: stop,
    }),
    writable: new WritableStream({
      async write(message) {
        if ("method" in message && "id" in message && message.id !== null) {
          if (message.method === "session/new") opens.set(message.id, { kind: "new" });
          if (message.method === "session/load") {
            const params = openParams.safeParse(message.params);
            if (params.success && params.data.sessionId)
              opens.set(message.id, { kind: "load", sessionId: params.data.sessionId });
          }
          if (message.method === "session/prompt") {
            const params = promptParams.safeParse(message.params);
            if (params.success) {
              const { sessionId } = params.data;
              knownSessions.add(sessionId);
              const operationId = `${epoch}:${typeof message.id}:${String(message.id)}`;
              const text = params.data.prompt
                .filter((block) => block.type === "text")
                .map((block) => block.text ?? "")
                .join("\n");
              const manual = /^\/compact(?:\s|$)/.test(text.trimStart());
              for (const pending of prompts.values())
                if (pending.sessionId === sessionId) pending.superseded = true;
              if (manual) begin(sessionId, operationId);
              else {
                setUnknownActive(sessionId);
                active.set(sessionId, operationId);
              }
              prompts.set(message.id, { sessionId, operationId, manual, superseded: false });
            }
          }
        }
        if ("method" in message && message.method === "session/cancel") {
          const params = sessionParams.safeParse(message.params);
          if (params.success) setUnknownActive(params.data.sessionId);
        }
        await writer.write(message);
      },
      close: stop,
      abort: stop,
    }),
  };
}
