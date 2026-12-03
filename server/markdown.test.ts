import { expect, it, vi } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { withGrokMarkdown } from "./markdown.js";

it("scopes reply rendering to the Grok connection and retains streamed IDs, lifecycle, and cleanup", async () => {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const native: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "timeline.plugin"],
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const connection = withGrokMarkdown(native);
  const events: ProviderEvent[] = [];
  const off = connection.onEvent((e) => events.push(e));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  for (const [id, text] of [
    ["first", "# Partial"],
    ["first", "# Answer\n\n`result`"],
    ["second", "Separate answer"],
  ])
    emit({ type: "timeline.item", sessionId: "s", item: { type: "assistant_message", id, text } });
  expect(events.map((e) => (e.type === "timeline.item" ? e.item : null))).toEqual([
    {
      type: "plugin",
      id: "first",
      pluginId: "grok-plan-approval",
      kind: "message",
      version: 1,
      data: { text: "# Partial" },
    },
    {
      type: "plugin",
      id: "first",
      pluginId: "grok-plan-approval",
      kind: "message",
      version: 1,
      data: { text: "# Answer\n\n`result`" },
    },
    {
      type: "plugin",
      id: "second",
      pluginId: "grok-plan-approval",
      kind: "message",
      version: 1,
      data: { text: "Separate answer" },
    },
  ]);
  emit({
    type: "timeline.item",
    sessionId: "s",
    item: {
      type: "assistant_message",
      id: "revertible",
      text: "Reply",
      revertToken: { native: "message" },
    },
  });
  expect(events.at(-1)).toMatchObject({ item: { revertToken: { native: "message" } } });
  const plan: ProviderEvent = {
    type: "timeline.item",
    sessionId: "s",
    item: {
      type: "plugin",
      id: "plan",
      pluginId: "grok-plan-approval",
      kind: "plan-review",
      version: 1,
      data: {},
    },
  };
  emit(plan);
  expect(events.at(-1)).toBe(plan);
  const error: ProviderEvent = {
    type: "session.runtime_failed",
    sessionId: "s",
    error: { message: "Closed" },
  };
  emit(error);
  expect(events.at(-1)).toBe(error);
  const interrupt = { type: "session.interrupt" as const, requestId: "stop", sessionId: "s" };
  await connection.send(interrupt);
  expect(native.send).toHaveBeenCalledWith(interrupt);
  off();
  expect(listeners.size).toBe(0);
  await connection.close();
  expect(native.close).toHaveBeenCalledOnce();
});
