import { createHash } from "node:crypto";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { taskStatus, type Task, type Tasks } from "../shared/tasks.js";
import { withTodoWindow } from "./todo-window.js";

function changes(previous: Task[] | undefined, items: Task[]): string[] {
  if (!items.length) return ["Tasks cleared"];
  if (!previous?.length) return [`Created ${items.length} task${items.length === 1 ? "" : "s"}`];
  const old = new Map(previous.map((item, index) => [item.id ?? String(index), item]));
  const result: string[] = [];
  for (const [index, item] of items.entries()) {
    const before = old.get(item.id ?? String(index));
    if (!before || before.text !== item.text) result.push(`Added: ${item.text}`);
    else if (taskStatus(before) !== taskStatus(item))
      result.push(
        `${{ pending: "Reopened", in_progress: "Started", completed: "Completed" }[taskStatus(item)]}: ${item.text}`,
      );
  }
  return result.length ? result : ["Tasks updated"];
}

/** Keep the current Tasks window while owning history and the composer presentation. */
export function withGrokTasks(source: ProviderConnection): ProviderConnection {
  const restoring = new Map<string, string>();
  const sessions = new Map<string, { anchor?: string; sequence: number; data?: Tasks }>();
  const state = (id: string) => {
    let value = sessions.get(id);
    if (!value) {
      value = { sequence: 0 };
      sessions.set(id, value);
    }
    return value;
  };
  // Capture native TodoWrite identity before the window suppresses its routine tool row.
  const window = withTodoWindow({
    ...source,
    onEvent(listener) {
      return source.onEvent((event) => {
        if (
          event.type === "timeline.item" &&
          event.item.type === "tool_call" &&
          ["todo_write", "Updating plan"].includes(event.item.name)
        ) {
          const current = state(event.sessionId);
          if (current.anchor !== event.item.callId) {
            current.anchor = event.item.callId;
          }
        }
        listener(event);
      });
    },
  });
  const listeners = new Set<(event: ProviderEvent) => void>();
  const unsubscribe = window.onEvent((event) => {
    if (event.type === "request.failed") {
      for (const [sessionId, requestId] of restoring) {
        if (requestId === event.requestId) {
          restoring.delete(sessionId);
          sessions.delete(sessionId);
        }
      }
    }
    if (event.type === "session.closed" || event.type === "session.runtime_failed")
      sessions.delete(event.sessionId);
    if (
      event.type === "timeline.item" &&
      event.item.type === "todo" &&
      event.item.id === "acp-plan"
    ) {
      const current = state(event.sessionId);
      const items = event.item.items;
      if (current.data && JSON.stringify(current.data.items) === JSON.stringify(items)) return;
      const data = { items, changes: changes(current.data?.items, items) };
      current.data = data;
      // Include the entire notice so replay can never overwrite it with different history.
      const id = createHash("sha256")
        .update(JSON.stringify([current.anchor, ++current.sequence, data]))
        .digest("hex");
      event = {
        ...event,
        item: {
          type: "plugin",
          id: `grok-tasks:${id}`,
          pluginId: "grok-plan-approval",
          kind: "tasks",
          version: 1,
          data,
        },
      };
    }
    // A skip-history reopen still needs the old plans to calculate the next transition.
    if (
      event.type === "session.ready" ||
      event.type === "session.runtime_failed" ||
      event.type === "session.closed"
    )
      restoring.delete(event.sessionId);
    if (event.type === "timeline.item" && restoring.has(event.sessionId)) return;
    for (const listener of listeners) listener(event);
  });
  return {
    version: window.version,
    capabilities: window.capabilities,
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async send(input) {
      if (input.type === "session.open") {
        sessions.delete(input.sessionId);
        restoring.delete(input.sessionId);
        if (input.history === "skip" && input.persistence) {
          restoring.set(input.sessionId, input.requestId);
          try {
            return await window.send({ ...input, history: "replay" });
          } catch (error) {
            restoring.delete(input.sessionId);
            throw error;
          }
        }
      }
      return window.send(input);
    },
    async close() {
      unsubscribe();
      listeners.clear();
      sessions.clear();
      restoring.clear();
      await window.close();
    },
  };
}
