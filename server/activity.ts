import { open } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { z } from "zod";
import type { AcpStream, AcpStreamMessage, AcpTransformer } from "@getpaseo/plugin/server/acp";
import { activitiesSchema, type Activity } from "../shared/activity.js";

const snapshotMethod = "_grok_plugin/activities";
const outputLimit = 16_384;
const retainedFinished = 20;
const task = z.object({
  task_id: z.string(),
  command: z.string().optional(),
  description: z.string().optional(),
  monitor_description: z.string().optional(),
  kind: z.string().optional(),
  status: z.string().optional(),
  output_file: z.string().optional(),
  output: z.string().optional(),
  exit_code: z.number().nullable().optional(),
  signal: z.string().nullable().optional(),
  explicitly_killed: z.boolean().optional(),
});
const envelope = z.object({ sessionId: z.string(), update: z.record(z.string(), z.unknown()) });
const child = z.object({
  subagent_id: z.string(),
  attempt_id: z.string(),
  description: z.string().optional(),
  status: z.string().optional(),
  duration_ms: z.number().optional(),
  turn_count: z.number().optional(),
  tool_call_count: z.number().optional(),
  turns: z.number().optional(),
  tool_calls: z.number().optional(),
  output: z.string().optional(),
});
const tail = (text: string) => Buffer.from(text).subarray(-outputLimit).toString("utf8");
const status = (value: string | undefined): Activity["status"] => {
  if (value === "running" || value === "completed" || value === "failed") return value;
  if (value === "cancelled" || value === "canceled" || value === "killed") return "cancelled";
  return "unknown";
};

export const activityPresentation: AcpTransformer = {
  notification(notification) {
    if (notification.method !== snapshotMethod) return null;
    const data = activitiesSchema.safeParse(notification.params);
    if (!data.success) return null;
    return {
      type: "timeline",
      item: {
        type: "plugin",
        id: "grok-activities",
        pluginId: "grok-plan-approval",
        kind: "activities",
        version: 1,
        data: data.data,
      },
    };
  },
};

/** Keep background lifetimes separate from tool-call completion and ACP plan/todos. */
export function adaptActivities(source: AcpStream): AcpStream {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const opens = new Map<string | number, string | undefined>();
  const restores = new Set<string | number>();
  const items = new Map<string, Activity>();
  const files = new Map<string, string>();
  const attempts = new Map<string, string>();
  let sessionId: string | undefined;
  let controller: ReadableStreamDefaultController<AcpStreamMessage>;
  let closed = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopping: Promise<void> | undefined;
  const publish = () => {
    if (closed) return;
    const finished = [...items.values()].filter((item) => item.status !== "running");
    for (const item of finished.slice(0, Math.max(0, finished.length - retainedFinished))) {
      items.delete(item.id);
      files.delete(item.id);
      attempts.delete(item.id);
    }
    controller.enqueue({
      jsonrpc: "2.0",
      method: snapshotMethod,
      params: { sessionId, items: [...items.values()] },
    });
  };
  const stop = () => {
    if (stopping) return stopping;
    closed = true;
    clearInterval(timer);
    stopping = (async () => {
      await reader.cancel();
      await writer.close();
    })();
    return stopping;
  };
  const trackTask = (input: z.infer<typeof task>, completed = false) => {
    const id = `task:${input.task_id}`;
    const previous = items.get(id);
    const exitCode = input.exit_code !== undefined ? input.exit_code : previous?.exitCode;
    const nextStatus =
      completed || input.status === "completed"
        ? input.explicitly_killed
          ? "cancelled"
          : exitCode === 0
            ? "completed"
            : exitCode != null || input.signal
              ? "failed"
              : "unknown"
        : status(input.status ?? "running");
    if (
      previous &&
      previous.status !== "running" &&
      previous.status !== "unknown" &&
      nextStatus === "running"
    )
      return;
    items.delete(id);
    items.set(id, {
      ...previous,
      id,
      kind:
        input.kind === "monitor" || input.monitor_description
          ? "monitor"
          : (previous?.kind ?? "command"),
      title:
        input.description ??
        input.monitor_description ??
        previous?.title ??
        input.command ??
        input.task_id,
      status: nextStatus,
      ...(input.command !== undefined ? { command: input.command } : {}),
      output: input.output !== undefined ? tail(input.output) : (previous?.output ?? ""),
      ...(input.exit_code !== undefined ? { exitCode: input.exit_code } : {}),
    });
    // Read only CLI-owned terminal logs for this exact session, never a client-supplied path.
    const file = input.output_file;
    if (
      file &&
      basename(dirname(file)) === "terminal" &&
      basename(dirname(dirname(file))) === sessionId &&
      file.endsWith(".log")
    )
      files.set(id, file);
  };
  const update = (message: AcpStreamMessage) => {
    if (!("method" in message) || !message.method.startsWith("_x.ai/")) return;
    const parsed = envelope.safeParse(message.params);
    if (!parsed.success || parsed.data.sessionId !== sessionId) return;
    const u = parsed.data.update;
    if (u.sessionUpdate === "background_tasks") {
      const tasks = z.array(task).safeParse(u.tasks);
      if (!tasks.success) return;
      const liveIds = new Set(tasks.data.map((entry) => `task:${entry.task_id}`));
      for (const entry of items.values()) {
        if (entry.kind !== "subagent" && entry.status === "running" && !liveIds.has(entry.id))
          entry.status = "unknown";
      }
      for (const entry of tasks.data) trackTask(entry);
    } else if (u.sessionUpdate === "task_backgrounded" || u.sessionUpdate === "task_completed") {
      const entry = task.safeParse(u.sessionUpdate === "task_completed" ? u.task_snapshot : u);
      if (!entry.success) return;
      trackTask(entry.data, u.sessionUpdate === "task_completed");
    } else if (u.sessionUpdate === "monitor_event") {
      const event = z.object({ task_id: z.string(), event_text: z.string() }).safeParse(u);
      if (!event.success) return;
      const entry = items.get(`task:${event.data.task_id}`);
      if (!entry) return;
      entry.output = tail(`${entry.output}${event.data.event_text}\n`);
    } else if (
      ["subagent_spawned", "subagent_progress", "subagent_finished"].includes(
        String(u.sessionUpdate),
      )
    ) {
      const parsedChild = child.safeParse(u);
      if (!parsedChild.success) return;
      const entry = parsedChild.data;
      const id = `subagent:${entry.subagent_id}`;
      if (u.sessionUpdate !== "subagent_spawned" && attempts.get(id) !== entry.attempt_id) return;
      if (u.sessionUpdate === "subagent_spawned") attempts.set(id, entry.attempt_id);
      const previous = items.get(id);
      if (
        previous?.attemptId === entry.attempt_id &&
        ["completed", "failed", "cancelled"].includes(previous.status)
      )
        return;
      items.delete(id);
      items.set(id, {
        id,
        kind: "subagent",
        attemptId: entry.attempt_id,
        title: entry.description ?? previous?.title ?? entry.subagent_id,
        status: u.sessionUpdate === "subagent_finished" ? status(entry.status) : "running",
        output:
          entry.output !== undefined
            ? tail(entry.output)
            : u.sessionUpdate === "subagent_spawned"
              ? ""
              : (previous?.output ?? ""),
        progress: `${entry.turn_count ?? entry.turns ?? 0} turns · ${entry.tool_call_count ?? entry.tool_calls ?? 0} tools${entry.duration_ms !== undefined ? ` · ${Math.round(entry.duration_ms / 1000)}s` : ""}`,
      });
    } else return;
    publish();
  };
  const poll = async () => {
    if (closed || polling) return;
    polling = true;
    try {
      let changed = false;
      for (const [id, file] of files) {
        const entry = items.get(id);
        if (!entry || entry.status !== "running") continue;
        let handle;
        try {
          handle = await open(file, "r");
          const { size } = await handle.stat();
          const buffer = Buffer.alloc(Math.min(size, outputLimit));
          const { bytesRead } = await handle.read(
            buffer,
            0,
            buffer.length,
            Math.max(0, size - buffer.length),
          );
          const output = buffer.subarray(0, bytesRead).toString("utf8");
          // Completion may arrive while the read is in flight.
          if (
            !closed &&
            entry === items.get(id) &&
            entry.status === "running" &&
            output !== entry.output
          ) {
            entry.output = output;
            changed = true;
          }
        } catch {
          // The first log event can precede creation of the terminal file. Retry while live.
        } finally {
          await handle?.close();
        }
      }
      if (changed) publish();
    } finally {
      polling = false;
    }
  };
  return {
    readable: new ReadableStream({
      start(output) {
        controller = output;
        timer = setInterval(() => void poll(), 1000);
        void (async () => {
          try {
            while (!closed) {
              const next = await reader.read();
              if (closed) return;
              if (next.done) {
                for (const entry of items.values())
                  if (entry.status === "running") entry.status = "unknown";
                if (items.size) publish();
                await stop();
                output.close();
                return;
              }
              const message = next.value;
              let restored = false;
              if (!("method" in message) && message.id !== null && opens.has(message.id)) {
                const loadedId = opens.get(message.id);
                opens.delete(message.id);
                const restoring = restores.delete(message.id);
                if ("result" in message) {
                  restored = restoring;
                  const result = z
                    .object({ sessionId: z.string().optional() })
                    .safeParse(message.result);
                  sessionId = result.success ? (result.data.sessionId ?? loadedId) : loadedId;
                }
              }
              output.enqueue(message);
              if (restored && items.size) {
                // Historical spawn events do not establish a live process in a new connection.
                for (const entry of items.values())
                  if (entry.status === "running") entry.status = "unknown";
                publish();
              }
              update(message);
            }
          } catch (error) {
            if (!closed) output.error(error);
            await stop().catch(() => {});
          }
        })();
      },
      cancel: stop,
    }),
    writable: new WritableStream({
      async write(message) {
        if (
          "method" in message &&
          "id" in message &&
          message.id !== null &&
          ["session/new", "session/load"].includes(message.method)
        ) {
          const params = z.object({ sessionId: z.string().optional() }).parse(message.params);
          opens.set(message.id, params.sessionId);
          if (params.sessionId && sessionId !== params.sessionId) restores.add(message.id);
          if (params.sessionId) sessionId = params.sessionId;
        }
        try {
          await writer.write(message);
        } catch (error) {
          if (!closed) controller.error(error);
          await stop().catch(() => {});
          throw error;
        }
      },
      close: stop,
      abort: stop,
    }),
  };
}
