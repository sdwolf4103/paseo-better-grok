import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";

type Reply = Extract<ProviderTimelineItem, { type: "plugin" }> & {
  data: { text: string };
};
type Turn = { startedAt: number; reply?: Reply };

const now = () => performance.now();

function elapsed(milliseconds: number) {
  const seconds = Math.max(0, milliseconds) / 1000;
  return seconds < 60
    ? `${seconds.toFixed(1)}s`
    : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

function isGrokReply(item: ProviderTimelineItem): item is Reply {
  return (
    item.type === "plugin" &&
    item.pluginId === "grok-plan-approval" &&
    item.kind === "message" &&
    item.version === 1 &&
    typeof item.data === "object" &&
    item.data !== null &&
    !Array.isArray(item.data) &&
    typeof item.data.text === "string"
  );
}

/** Add elapsed time to completed Grok replies and preserve public turn metrics. */
export function withTurnMetrics(
  connection: ProviderConnection,
  clock: () => number = now,
): ProviderConnection {
  const starts = new Map<string, Map<string, Turn>>();
  const sessionTurns = (sessionId: string) => {
    let turns = starts.get(sessionId);
    if (!turns) {
      turns = new Map();
      starts.set(sessionId, turns);
    }
    return turns;
  };
  const listeners = new Set<(event: ProviderEvent) => void>();
  const off = connection.onEvent((event) => {
    if (event.type === "session.turn") {
      const turns = starts.get(event.sessionId);
      if (event.state === "started") {
        const session = sessionTurns(event.sessionId);
        if (!session.has(event.turnId)) session.set(event.turnId, { startedAt: clock() });
      } else {
        const turn = turns?.get(event.turnId);
        if (event.state === "completed" && turn) {
          const value = elapsed(clock() - turn.startedAt);
          const reply = turn.reply;
          if (reply) {
            const replyEvent: ProviderEvent = {
              type: "timeline.item",
              sessionId: event.sessionId,
              item: {
                ...reply,
                data: Object.assign({}, reply.data, { elapsed: value }),
              },
            };
            for (const listener of listeners) listener(replyEvent);
          }
          event = {
            ...event,
            metrics: [...(event.metrics ?? []), { label: "Elapsed", value }],
          };
        }
        turns?.delete(event.turnId);
        if (turns?.size === 0) starts.delete(event.sessionId);
      }
    } else if (event.type === "session.closed" || event.type === "session.runtime_failed") {
      starts.delete(event.sessionId);
    } else if (event.type === "timeline.item" && isGrokReply(event.item)) {
      const turns = starts.get(event.sessionId);
      const turn = turns && [...turns.values()].at(-1);
      if (turn) turn.reply = event.item;
    }
    for (const listener of listeners) listener(event);
  });
  return {
    version: connection.version,
    capabilities: connection.capabilities,
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send(input) {
      return connection.send(input);
    },
    async close() {
      try {
        await connection.close();
      } finally {
        off();
        listeners.clear();
        starts.clear();
      }
    },
  };
}
