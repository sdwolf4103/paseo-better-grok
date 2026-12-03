import { z } from "zod";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { activitiesSchema, type Activity } from "../shared/activity.js";
import { resultText } from "../shared/result-text.js";
import { subagentTitle } from "../shared/tool-display.js";

type Tool = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type Spawn = { tool: Tool; data: Activity; childId?: string; attemptId?: string };
type Wait = { tool: Tool; ids?: string[]; visible?: boolean };
type Session = {
  spawns: Map<string, Spawn>;
  waits: Map<string, Wait>;
  activities: Map<string, Activity>;
  activitySnapshot?: Extract<ProviderTimelineItem, { type: "plugin" }>;
  replaying: boolean;
};
const inputSchema = z.object({
  description: z.string().optional(),
  subagent_type: z.string().optional(),
  task_ids: z.array(z.string()).optional(),
  variant: z.string().optional(),
});
const textSchema = z.object({ type: z.literal("Text"), text: z.string() });
const taskSchema = z.object({
  task_id: z.string().optional(),
  attempt_id: z.string().optional(),
  command: z.string().optional(),
  status: z.string().optional(),
  output: z.unknown().optional(),
  error: z.unknown().optional(),
  exit_code: z.number().nullable().optional(),
});
const taskOutputSchema = z.object({
  type: z.literal("TaskOutput"),
  Result: z.union([taskSchema, z.array(taskSchema)]),
});
const childIdPattern =
  /^Subagent started in background\.\nsubagent_id: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/m;
const terminal = (status: Activity["status"]) =>
  ["completed", "failed", "cancelled"].includes(status);
const rawOutput = (tool: Tool) => (tool.detail.type === "unknown" ? tool.detail.output : undefined);
const results = (tool: Tool) => {
  const parsed = taskOutputSchema.safeParse(rawOutput(tool));
  return parsed.success
    ? Array.isArray(parsed.data.Result)
      ? parsed.data.Result
      : [parsed.data.Result]
    : [];
};
const findChild = (state: Session, id: string) =>
  [...state.spawns.values()].find((spawn) => spawn.childId === id);
const activityOutput = (text: string) => {
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - 16_384);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString("utf8", start);
};

/** Classify native task IDs before replacing their transport envelopes. */
export function withSubagentRows(connection: ProviderConnection): ProviderConnection {
  const sessions = new Map<string, Session>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const session = (id: string) => {
    let state = sessions.get(id);
    if (!state) {
      state = { spawns: new Map(), waits: new Map(), activities: new Map(), replaying: false };
      sessions.set(id, state);
    }
    return state;
  };
  const publish = (sessionId: string, spawn: Spawn) => {
    const status =
      spawn.data.status === "unknown"
        ? spawn.tool.status
        : spawn.data.status === "cancelled"
          ? "canceled"
          : spawn.data.status;
    const name = `Subagent:${spawn.data.role ? ` ${spawn.data.role}` : ""} ${spawn.data.title}`;
    const text = [spawn.data.status === "unknown" ? "背景狀態待確認" : "", spawn.data.output]
      .filter(Boolean)
      .join("\n\n");
    const item: Tool = {
      ...spawn.tool,
      name,
      detail: { type: "plain_text", icon: "bot", text },
      ...(status === "failed"
        ? { status, error: { message: text || "Subagent failed." } }
        : { status, error: null }),
    };
    emit({ type: "timeline.item", sessionId, item });
  };
  const refresh = (sessionId: string, spawn: Spawn) => {
    const state = session(sessionId);
    const activity = spawn.childId && state.activities.get(`subagent:${spawn.childId}`);
    if (spawn.tool.status === "failed" || spawn.tool.status === "canceled") return;
    if (!activity || (spawn.attemptId !== undefined && spawn.attemptId !== activity.attemptId))
      return;
    spawn.attemptId = activity.attemptId;
    // Delayed progress must not replace a terminal result or a failed spawn.
    if (terminal(spawn.data.status)) return;
    spawn.data = {
      ...activity,
      role: spawn.data.role ?? activity.role,
      id: spawn.tool.id,
      status: state.replaying && activity.status === "running" ? "unknown" : activity.status,
    };
    publish(sessionId, spawn);
  };
  const publishWait = (sessionId: string, state: Session, wait: Wait) => {
    const tool = wait.tool;
    const taskResults = results(tool);
    const task = taskResults.length === 1 ? taskResults[0] : undefined;
    const activity = wait.ids?.length === 1 && state.activities.get(`task:${wait.ids[0]}`);
    const command = task?.command ?? (activity ? activity.command : undefined);
    const isCommand =
      command !== undefined &&
      !subagentTitle(command) &&
      !wait.ids?.some((id) => findChild(state, id)) &&
      (!wait.ids || wait.ids.length <= 1) &&
      (!task?.task_id || !wait.ids || wait.ids.includes(task.task_id));
    const output = taskResults
      .map((result, index) => {
        const text =
          typeof result.output === "string"
            ? result.output
            : resultText(result.output ?? result.error);
        return taskResults.length > 1 ? `${result.command ?? `Task ${index + 1}`}\n${text}` : text;
      })
      .join("\n\n");
    const text =
      tool.status === "failed"
        ? resultText(task?.error) || output || resultText(tool.error)
        : taskResults.length
          ? output
          : resultText(rawOutput(tool));
    const item: Tool = {
      ...tool,
      name: "Task output",
      detail: isCommand
        ? {
            type: "shell",
            command,
            output: text,
            ...(task?.exit_code !== undefined ? { exitCode: task.exit_code } : {}),
          }
        : {
            type: "plain_text",
            icon: "square_terminal",
            text,
          },
      ...(tool.status === "failed"
        ? { status: "failed", error: { message: text } }
        : { status: tool.status, error: null }),
    };
    emit({ type: "timeline.item", sessionId, item });
  };
  const flush = (sessionId: string, state: Session) => {
    for (const wait of state.waits.values())
      if (wait.visible === undefined) {
        wait.visible = true;
        publishWait(sessionId, state, wait);
      }
  };
  const publishActivities = (sessionId: string, state: Session) => {
    emit({
      type: "timeline.item",
      sessionId,
      item: {
        ...(state.activitySnapshot ?? {
          type: "plugin",
          id: "grok-activities",
          pluginId: "grok-plan-approval",
          kind: "activities",
          version: 1,
        }),
        data: { items: [...state.activities.values()] },
      },
    });
  };
  const mergeWait = (sessionId: string, state: Session, wait: Wait) => {
    if (wait.tool.status !== "completed") return;
    for (const result of results(wait.tool)) {
      const id = result.task_id ?? (wait.ids?.length === 1 ? wait.ids[0] : undefined);
      if (!id || !wait.ids?.includes(id)) continue;
      const spawn = findChild(state, id);
      if (
        !spawn ||
        terminal(spawn.data.status) ||
        (state.activities.get(`subagent:${id}`)?.attemptId !== undefined &&
          state.activities.get(`subagent:${id}`)?.attemptId !== spawn.attemptId)
      )
        continue;
      if (result.attempt_id !== undefined && result.attempt_id !== spawn.attemptId) continue;
      const status =
        result.status === "cancelled" || result.status === "canceled"
          ? "cancelled"
          : result.status === "completed" || result.status === "failed"
            ? result.status
            : undefined;
      // A completed wait can report a child that is still running.
      if (!status) continue;
      spawn.data = { ...spawn.data, status, output: resultText(result.output ?? result.error) };
      state.activities.set(`subagent:${id}`, {
        ...spawn.data,
        id: `subagent:${id}`,
        output: activityOutput(spawn.data.output),
      });
      publish(sessionId, spawn);
      publishActivities(sessionId, state);
    }
  };
  const unsubscribe = connection.onEvent((event) => {
    if (event.type === "session.closed" || event.type === "session.runtime_failed") {
      const state = sessions.get(event.sessionId);
      if (state) {
        flush(event.sessionId, state);
        let changed = false;
        for (const spawn of state.spawns.values())
          if (spawn.data.status === "running") {
            spawn.data = { ...spawn.data, status: "unknown" };
            if (spawn.childId) {
              state.activities.set(`subagent:${spawn.childId}`, {
                ...spawn.data,
                id: `subagent:${spawn.childId}`,
                output: activityOutput(spawn.data.output),
              });
              changed = true;
            }
            publish(event.sessionId, spawn);
          }
        if (changed) publishActivities(event.sessionId, state);
      }
      sessions.delete(event.sessionId);
    }
    if (event.type === "session.turn" && event.state !== "started") {
      const state = sessions.get(event.sessionId);
      if (state) flush(event.sessionId, state);
    }
    if (event.type === "session.ready") {
      const state = session(event.sessionId);
      flush(event.sessionId, state);
      state.replaying = false;
    }
    if (event.type !== "timeline.item") {
      emit(event);
      return;
    }
    const { sessionId, item } = event;
    const state = session(sessionId);
    if (
      item.type === "plugin" &&
      item.pluginId === "grok-plan-approval" &&
      item.kind === "activities" &&
      item.version === 1
    ) {
      const parsed = activitiesSchema.safeParse(item.data);
      if (parsed.success) {
        state.activitySnapshot = item;
        state.activities = new Map(
          parsed.data.items.map((entry) => {
            const spawn = [...state.spawns.values()].find(
              (candidate) => `subagent:${candidate.childId}` === entry.id,
            );
            const retained =
              spawn && terminal(spawn.data.status) && spawn.attemptId === entry.attemptId
                ? { ...entry, status: spawn.data.status, output: activityOutput(spawn.data.output) }
                : state.replaying && entry.kind === "subagent" && entry.status === "running"
                  ? { ...entry, status: "unknown" as const }
                  : entry;
            return [entry.id, retained];
          }),
        );
        for (const spawn of state.spawns.values()) refresh(sessionId, spawn);
        publishActivities(sessionId, state);
        return;
      }
    }
    if (item.type !== "tool_call") {
      emit(event);
      return;
    }
    const input = inputSchema.safeParse(item.detail.type === "unknown" ? item.detail.input : null);
    let spawn = state.spawns.get(item.callId);
    if (spawn || item.name === "spawn_subagent") {
      if (!spawn) {
        spawn = {
          tool: item,
          data: {
            id: item.id,
            kind: "subagent",
            title: input.success ? (input.data.description ?? "Subagent") : "Subagent",
            status: "running",
            output: "",
          },
        };
        state.spawns.set(item.callId, spawn);
      }
      spawn.tool = item;
      if (input.success && input.data.description) spawn.data.title = input.data.description;
      if (input.success && input.data.subagent_type) spawn.data.role = input.data.subagent_type;
      const named = /^\[subagent:([^\]]+)\]/.exec(item.name);
      if (named) spawn.data.role = named[1];
      const text = textSchema.safeParse(rawOutput(item));
      const childId = text.success ? childIdPattern.exec(text.data.text)?.[1] : undefined;
      if (childId && !spawn.childId && item.status === "completed") {
        spawn.childId = childId;
        spawn.data.output = "";
      }
      if (item.status === "failed" || item.status === "canceled") {
        spawn.data = {
          ...spawn.data,
          status: item.status === "failed" ? "failed" : "cancelled",
          output:
            resultText(rawOutput(item)) || resultText(item.error) || "Subagent launch interrupted.",
        };
      } else if (!spawn.childId) {
        spawn.data.status =
          item.status === "completed" ? "completed" : state.replaying ? "unknown" : "running";
        spawn.data.output = resultText(rawOutput(item));
      } else if (state.replaying && !terminal(spawn.data.status)) spawn.data.status = "unknown";
      publish(sessionId, spawn);
      if (item.status !== "failed" && item.status !== "canceled") refresh(sessionId, spawn);
      return;
    }
    let wait = state.waits.get(item.callId);
    if (
      !wait &&
      (item.name === "get_command_or_subagent_output" ||
        (input.success && input.data.variant === "TaskOutput") ||
        z.object({ type: z.literal("TaskOutput") }).safeParse(rawOutput(item)).success)
    ) {
      wait = { tool: item };
      state.waits.set(item.callId, wait);
    }
    if (wait) {
      wait.tool = item;
      if (wait.ids === undefined && input.success && input.data.task_ids !== undefined)
        wait.ids = input.data.task_ids;
      if (wait.visible === undefined) {
        const ids = wait.ids;
        if (ids !== undefined) {
          wait.ids = ids;
          wait.visible = !ids.length || !ids.every((id) => findChild(state, id));
        } else if (item.status !== "running") wait.visible = true;
      }
      if (item.status === "failed" || item.status === "canceled") wait.visible = true;
      const taskResults = results(item);
      if (
        item.status === "completed" &&
        rawOutput(item) != null &&
        (!taskResults.length || taskResults.some((result) => result.status === undefined))
      ) {
        const completed = wait.ids?.every((id) => {
          const child = findChild(state, id);
          return child && terminal(child.data.status);
        });
        if (!completed) wait.visible = true;
      }
      if (
        wait.visible === false &&
        taskResults.some((result) => {
          const id = result.task_id ?? (wait.ids?.length === 1 ? wait.ids[0] : undefined);
          const child = id && findChild(state, id);
          return (
            !id ||
            !wait.ids?.includes(id) ||
            !child ||
            (state.activities.get(`subagent:${id}`)?.attemptId !== undefined &&
              state.activities.get(`subagent:${id}`)?.attemptId !== child.attemptId) ||
            (result.attempt_id !== undefined && result.attempt_id !== child.attemptId)
          );
        })
      )
        wait.visible = true;
      if (wait.visible === false) mergeWait(sessionId, state, wait);
      else if (wait.visible) publishWait(sessionId, state, wait);
      return;
    }
    emit(event);
  });
  return {
    version: connection.version,
    capabilities: connection.capabilities,
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send(input) {
      if (input.type === "session.open") {
        const previous = sessions.get(input.sessionId);
        if (previous) flush(input.sessionId, previous);
        sessions.delete(input.sessionId);
        session(input.sessionId).replaying = input.history === "replay";
      }
      return connection.send(input);
    },
    async close() {
      for (const [id, state] of sessions) flush(id, state);
      unsubscribe();
      listeners.clear();
      sessions.clear();
      await connection.close();
    },
  };
}
