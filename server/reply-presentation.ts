import { randomUUID } from "node:crypto";
import type { ProviderConnection } from "@getpaseo/plugin/server/provider";
import { grokReplyId } from "../shared/reply-presentation.js";

/** Keep native storage; identify this provider's replies for client-only presentation. */
export function withGrokReplyPresentation(connection: ProviderConnection): ProviderConnection {
  // ACP's fallback counter restarts with each connection.
  const epoch = randomUUID();
  return {
    version: connection.version,
    capabilities: connection.capabilities,
    onEvent(listener) {
      return connection.onEvent((event) => {
        if (event.type === "timeline.item" && event.item.type === "assistant_message") {
          listener({
            ...event,
            item: {
              ...event.item,
              messageId: grokReplyId(event.item.messageId ?? `${epoch}:${event.item.id}`),
            },
          });
        } else listener(event);
      });
    },
    send(input) {
      return connection.send(input);
    },
    close() {
      return connection.close();
    },
  };
}
