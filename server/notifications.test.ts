import { describe, expect, it } from "vitest";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { filterSyntheticNotifications } from "./notifications.js";

const notification = (update: unknown, params: Record<string, unknown> = {}) => ({
  jsonrpc: "2.0" as const,
  method: "session/update",
  params: { sessionId: "native", ...params, update },
});
const synthetic = notification({
  sessionUpdate: "user_message_chunk",
  content: { type: "text", text: "<system-reminder>completed</system-reminder>" },
  _meta: { hideFromScrollback: true, syntheticPrompt: true },
});

function streamHarness() {
  let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
  const outgoing: AcpStreamMessage[] = [];
  const source = filterSyntheticNotifications({
    readable: new ReadableStream<AcpStreamMessage>({
      start(controller) {
        incoming = controller;
      },
    }),
    writable: new WritableStream<AcpStreamMessage>({
      write(message) {
        outgoing.push(message);
      },
    }),
  });
  return {
    source,
    incoming: (message: AcpStreamMessage) => incoming.enqueue(message),
    finish: () => incoming.close(),
    outgoing,
  };
}

describe("synthetic ACP notification filtering", () => {
  it("drops only user chunks with both explicit true metadata flags", async () => {
    const h = streamHarness();
    const reader = h.source.readable.getReader();
    const ordinary = notification({
      sessionUpdate: "user_message_chunk",
      content: { type: "text", text: "<system-reminder>literal preservation</system-reminder>" },
      _meta: { hideFromScrollback: false, syntheticPrompt: false },
    });
    const variants: AcpStreamMessage[] = [
      ordinary,
      notification({ sessionUpdate: "user_message_chunk", _meta: { hideFromScrollback: true } }),
      notification({ sessionUpdate: "user_message_chunk", _meta: { syntheticPrompt: true } }),
      notification({
        sessionUpdate: "user_message_chunk",
        _meta: { hideFromScrollback: "true", syntheticPrompt: true },
      }),
      notification({
        sessionUpdate: "agent_message_chunk",
        _meta: { hideFromScrollback: true, syntheticPrompt: true },
      }),
      notification(
        {
          sessionUpdate: "user_message_chunk",
          _meta: { hideFromScrollback: false, syntheticPrompt: false },
        },
        { _meta: { isReplay: true } },
      ),
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: { update: { sessionUpdate: "user_message_chunk", _meta: null } },
      },
      { jsonrpc: "2.0", id: "req", method: "session/update", params: synthetic.params },
      { jsonrpc: "2.0", id: "response", result: {} },
      { jsonrpc: "2.0", id: "error", error: { code: -1, message: "failure" } },
    ];
    for (const message of [synthetic, ...variants]) h.incoming(message);
    h.finish();
    const retained = await Promise.all(variants.map(() => reader.read()));
    expect(retained.map(({ value }) => value)).toEqual(variants);
    await reader.cancel();
    const request: AcpStreamMessage = { jsonrpc: "2.0", id: "out", method: "session/load" };
    await h.source.writable.getWriter().write(request);
    expect(h.outgoing).toEqual([request]);
  });

  it("filters before public replay reduction without disturbing ready or persistence", async () => {
    const events: ProviderEvent[] = [];
    const provider = runAcpProvider({
      id: "notifications-test",
      label: "Notifications test",
      connector: () => {
        let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
        return filterSyntheticNotifications({
          readable: new ReadableStream<AcpStreamMessage>({
            start(controller) {
              incoming = controller;
            },
          }),
          writable: new WritableStream<AcpStreamMessage>({
            write(message) {
              if (!("method" in message) || !("id" in message)) return;
              if (message.method === "session/load") {
                incoming.enqueue(
                  notification({
                    sessionUpdate: "user_message_chunk",
                    content: {
                      type: "text",
                      text: "<system-reminder>literal-preservation-probe</system-reminder>",
                    },
                    messageId: "ordinary",
                    _meta: { modelId: "model", promptIndex: 0 },
                  }),
                );
                incoming.enqueue(
                  notification({
                    sessionUpdate: "user_message_chunk",
                    content: {
                      type: "text",
                      text: "<system-reminder>task completed</system-reminder>",
                    },
                    messageId: "synthetic",
                    _meta: {
                      modelId: "model",
                      promptIndex: 1,
                      hideFromScrollback: true,
                      syntheticPrompt: true,
                    },
                  }),
                );
              }
              incoming.enqueue({
                jsonrpc: "2.0",
                id: message.id,
                result:
                  message.method === "initialize"
                    ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
                    : message.method === "session/load"
                      ? { _meta: { persistence: "preserved" } }
                      : {},
              });
            },
          }),
        });
      },
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "session.persistence"],
    });
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "s",
        history: "replay",
        persistence: { version: 1, data: { sessionId: "native" } },
        config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.some((event) => event.type === "session.ready")).toBe(true);
      const messages = events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "user_message" ? [event.item] : [],
      );
      expect(messages.map((message) => message.text)).toEqual([
        "<system-reminder>literal-preservation-probe</system-reminder>",
      ]);
      expect(events.find((event) => event.type === "session.opened")).toMatchObject({
        persistence: { version: 1, data: { sessionId: "native" } },
      });
    } finally {
      await connection.close();
    }
  });
});
