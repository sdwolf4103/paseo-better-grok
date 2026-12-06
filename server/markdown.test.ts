import { expect, it, vi } from "vitest";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import contribute from "../index.server.js";
import { connectGrok } from "./grok.js";

vi.mock("@getpaseo/plugin/server/acp", () => ({
  runAcpProvider: (provider: { connector?: () => Promise<ProviderConnection> }) => ({
    connect: async () => (provider.connector ? provider.connector() : undefined),
  }),
}));
vi.mock("./grok.js", () => ({ connectGrok: vi.fn() }));

it("registers Grok streams as native assistant messages without duplicate plugin replies", async () => {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const native: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "timeline.plugin"],
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  vi.mocked(connectGrok).mockResolvedValue(native as never);

  let registration: Parameters<PluginServerContext["registerProvider"]>[0] | undefined;
  contribute({
    registerProvider: vi.fn((provider) => (registration = provider)),
  } as unknown as PluginServerContext);
  expect(registration).toBeDefined();
  const events: ProviderEvent[] = [];
  const connection = await registration!.connect({
    capabilities: ["prompt.message", "timeline.plugin"],
    launch: { command: ["grok", "agent", "stdio"] },
  } as unknown as Parameters<NonNullable<typeof registration>["connect"]>[0]);
  const off = connection.onEvent((event) => events.push(event));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };

  emit({ type: "session.turn", sessionId: "s", turnId: "t", state: "started" });
  const chunks: ProviderEvent[] = [
    {
      type: "timeline.item",
      sessionId: "s",
      item: { type: "assistant_message", id: "a", messageId: "m", text: "# Partial" },
    },
    {
      type: "timeline.item",
      sessionId: "s",
      item: {
        type: "assistant_message",
        id: "a",
        messageId: "m",
        text: "# Complete",
        revertToken: { native: "message" },
      },
    },
  ];
  for (const chunk of chunks) emit(chunk);
  const completed: ProviderEvent = {
    type: "session.turn",
    sessionId: "s",
    turnId: "t",
    state: "completed",
    metrics: [{ label: "Tokens", value: "10" }],
  };
  emit(completed);
  const legacy: ProviderEvent = {
    type: "timeline.item",
    sessionId: "s",
    item: {
      type: "plugin",
      id: "old",
      pluginId: "grok-plan-approval",
      kind: "message",
      version: 1,
      data: { text: "historical reply" },
    },
  };
  emit(legacy);

  expect(events.slice(1, 3)).toEqual(
    chunks.map((event) =>
      event.type === "timeline.item"
        ? { ...event, item: { ...event.item, messageId: "grok-plan-approval:reply:m" } }
        : event,
    ),
  );
  expect(events).toHaveLength(5);
  expect(events[3]).toMatchObject({
    type: "session.turn",
    state: "completed",
    metrics: [
      { label: "Tokens", value: "10" },
      { label: "Elapsed", value: expect.any(String) },
    ],
  });
  expect(events[4]).toEqual(legacy);
  expect(
    events.filter(
      (event) =>
        event.type === "timeline.item" &&
        event.item.type === "plugin" &&
        event.item.kind === "message",
    ),
  ).toEqual([legacy]);

  const cancel = { type: "session.interrupt" as const, requestId: "stop", sessionId: "s" };
  await connection.send(cancel);
  expect(native.send).toHaveBeenCalledWith(cancel);
  off();
  await connection.close();
  expect(native.close).toHaveBeenCalledOnce();
  expect(listeners.size).toBe(0);
});
