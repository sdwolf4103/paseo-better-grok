import { expect, it, vi } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { withGrokReplyPresentation } from "./reply-presentation.js";
import { grokReplyId, grokReplyPresentation } from "../shared/reply-presentation.js";

it("projects only marked Grok replies without changing Markdown text", () => {
  const item = { type: "assistant_message" as const, text: "# Heading\n\n`code`" };
  expect(grokReplyPresentation(item)).toBeUndefined();
  expect(grokReplyPresentation({ ...item, messageId: "other-provider:m" })).toBeUndefined();
  expect(grokReplyPresentation({ ...item, messageId: "grok-plan-approval:reply" })).toBeUndefined();
  expect(grokReplyPresentation({ ...item, messageId: grokReplyId("m") })).toEqual({
    items: [{ type: "plugin", kind: "message", version: 1, data: { text: item.text } }],
  });
  expect(grokReplyId(grokReplyId("m"))).toBe(grokReplyId("m"));
});

it("retains native storage, stable stream identity, rewind tokens and lifecycle", async () => {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const native: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message", "timeline.plugin", "session.revert.conversation"],
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const connection = withGrokReplyPresentation(native);
  expect(connection.capabilities).toEqual(native.capabilities);
  const events: ProviderEvent[] = [];
  const off = connection.onEvent((event) => events.push(event));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  for (const text of ["# Partial", "# Complete\n\n`code`"])
    emit({
      type: "timeline.item",
      sessionId: "s",
      item: { type: "assistant_message", id: "a", text, revertToken: { native: "a" } },
    });
  emit({
    type: "timeline.item",
    sessionId: "s",
    item: { type: "assistant_message", id: "a", messageId: grokReplyId("a"), text: "replay" },
  });
  const user: ProviderEvent = {
    type: "timeline.item",
    sessionId: "s",
    item: { type: "user_message", id: "u", text: "prompt", revertToken: { native: "u" } },
  };
  emit(user);
  const first = events[0];
  const fallbackId =
    first?.type === "timeline.item" && first.item.type === "assistant_message"
      ? first.item.messageId
      : undefined;
  expect(fallbackId).toMatch(/^grok-plan-approval:reply:[0-9a-f-]{36}:a$/);
  expect(events.slice(0, 2)).toEqual(
    ["# Partial", "# Complete\n\n`code`"].map((text) => ({
      type: "timeline.item",
      sessionId: "s",
      item: {
        type: "assistant_message",
        id: "a",
        messageId: fallbackId,
        text,
        revertToken: { native: "a" },
      },
    })),
  );
  expect(events[2]).toMatchObject({ item: { id: "a", messageId: grokReplyId("a") } });
  expect(events[3]).toEqual(user);
  const cancel = { type: "session.interrupt" as const, requestId: "stop", sessionId: "s" };
  await connection.send(cancel);
  expect(native.send).toHaveBeenCalledWith(cancel);
  off();
  expect(listeners.size).toBe(0);
  await connection.close();
  expect(native.close).toHaveBeenCalledOnce();
});

it("keeps fallback identities distinct after reconnecting with a reset ACP counter", () => {
  const ids: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    let listener!: (event: ProviderEvent) => void;
    const connection = withGrokReplyPresentation({
      version: 1,
      capabilities: [],
      onEvent(fn) {
        listener = fn;
        return () => {};
      },
      send: async () => {},
      close: async () => {},
    });
    connection.onEvent((event) => {
      if (event.type === "timeline.item" && event.item.type === "assistant_message")
        ids.push(event.item.messageId!);
    });
    listener({
      type: "timeline.item",
      sessionId: "s",
      item: {
        type: "assistant_message",
        id: "agent_message_chunk:1",
        text: "reply",
      },
    });
  }
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toEqual(ids[1]);
});
