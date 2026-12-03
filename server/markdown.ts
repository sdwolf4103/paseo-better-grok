import type { ProviderConnection } from "@getpaseo/plugin/server/provider";

/** Give this provider's replies a scoped renderer without changing ACP message boundaries. */
export function withGrokMarkdown(connection: ProviderConnection): ProviderConnection {
  return {
    version: connection.version,
    capabilities: connection.capabilities,
    onEvent(listener) {
      return connection.onEvent((event) => {
        if (event.type === "timeline.item" && event.item.type === "assistant_message") {
          listener({
            ...event,
            item: {
              type: "plugin",
              id: event.item.id,
              ...(event.item.revertToken !== undefined
                ? { revertToken: event.item.revertToken }
                : {}),
              pluginId: "grok-plan-approval",
              kind: "message",
              version: 1,
              data: { text: event.item.text },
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
