import type { ProviderConnection } from "@getpaseo/plugin/server/provider";

/** Hide Grok's reasoning after ACP reduction so message boundaries stay intact. */
export function withHiddenThinking(connection: ProviderConnection): ProviderConnection {
  return {
    version: connection.version,
    capabilities: connection.capabilities,
    onEvent(listener) {
      return connection.onEvent((event) => {
        if (event.type === "timeline.item" && event.item.type === "reasoning") return;
        listener(event);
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
