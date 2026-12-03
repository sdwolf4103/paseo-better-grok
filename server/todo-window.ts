import type { AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";

type Todo = Extract<ProviderTimelineItem, { type: "todo" }>["items"][number];

// Grok sends partial tool inputs and a full ACP plan. Only the plan feeds Tasks.
export const todoPresentation: AcpTransformer = {
  toolCall(tool, context) {
    if ((tool.name ?? context.previous?.name ?? tool.title) !== "todo_write") return tool;
    return {
      ...tool,
      name: tool.name ?? "todo_write",
      detail: { type: "plain_text", text: "Updating Grok tasks" },
    };
  },
};

/** Project the full ACP plan without changing its positional item IDs. */
export function withTodoWindow(connection: ProviderConnection): ProviderConnection {
  const sessions = new Map<string, { items: Todo[]; cut: number }>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const unsubscribe = connection.onEvent((event) => {
    if (
      event.type === "timeline.item" &&
      event.item.type === "tool_call" &&
      ["todo_write", "Updating plan"].includes(event.item.name) &&
      event.item.status !== "failed" &&
      event.item.status !== "canceled"
    )
      return;
    if (event.type === "session.closed" || event.type === "session.runtime_failed")
      sessions.delete(event.sessionId);
    if (
      event.type === "timeline.item" &&
      event.item.type === "todo" &&
      event.item.id === "acp-plan"
    ) {
      const items = event.item.items;
      const previous = sessions.get(event.sessionId);
      const firstIncomplete = items.findIndex(
        (item) => !(item.status ? item.status === "completed" : item.completed),
      );
      const leadingCompleted = firstIncomplete === -1 ? items.length : firstIncomplete;
      const samePrefix =
        previous &&
        previous.items.length <= items.length &&
        previous.items.every(
          (item, index) => item.id === items[index].id && item.text === items[index].text,
        );
      let cut = leadingCompleted;
      if (samePrefix) {
        cut =
          items.length === previous.items.length
            ? previous.cut
            : Math.min(leadingCompleted, previous.items.length);
      }
      // A reopened old task must become visible even when the window was already advanced.
      cut = Math.min(cut, leadingCompleted);
      sessions.set(event.sessionId, { items, cut });
      event = { ...event, item: { ...event.item, items: items.slice(cut) } };
    }
    for (const listener of listeners) listener(event);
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
      if (input.type === "session.open") sessions.delete(input.sessionId);
      return connection.send(input);
    },
    async close() {
      unsubscribe();
      listeners.clear();
      sessions.clear();
      await connection.close();
    },
  };
}
