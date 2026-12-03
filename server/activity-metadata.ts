import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { activityMetadataKey, savedActivities, type Activities } from "../shared/activity.js";

type Tool = Extract<ProviderTimelineItem, { type: "tool_call" }>;
type Session = { seen: Set<string>; host?: Tool; snapshot?: Activities };

/** Hidden plugin rows still split Paseo's tool groups and receive timeline spacing. */
export function withActivityMetadata(connection: ProviderConnection): ProviderConnection {
  const sessions = new Map<string, Session>();
  const listeners = new Set<(event: ProviderEvent) => void>();
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const attach = (tool: Tool, snapshot: Activities): Tool => ({
    ...tool,
    metadata: {
      ...tool.metadata,
      [activityMetadataKey]: { version: 1, ...snapshot },
    },
  });
  const unsubscribe = connection.onEvent((event) => {
    if (event.type === "session.closed" || event.type === "session.runtime_failed")
      sessions.delete(event.sessionId);
    if (event.type === "timeline.item") {
      const { sessionId, item } = event;
      let state = sessions.get(sessionId);
      if (!state) {
        state = { seen: new Set() };
        sessions.set(sessionId, state);
      }
      const snapshot = item.type === "plugin" ? savedActivities(item) : undefined;
      if (snapshot) {
        state.snapshot = snapshot;
        // Replay can deliver activity before its first tool; retain it until that tool arrives.
        if (!state.host) return;
        state.host = attach(state.host, snapshot);
        event = { ...event, item: state.host };
      } else if (item.type === "tool_call") {
        const isHost = !state.seen.has(item.id) || state.host?.id === item.id;
        state.seen.add(item.id);
        if (isHost) {
          if (state.host && state.host.id !== item.id && state.snapshot) {
            // Move the snapshot so finished output is stored on only one native row.
            const metadata = { ...state.host.metadata };
            delete metadata[activityMetadataKey];
            emit({ ...event, item: { ...state.host, metadata } });
          }
          state.host = state.snapshot ? attach(item, state.snapshot) : item;
          event = { ...event, item: state.host };
        }
      }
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
