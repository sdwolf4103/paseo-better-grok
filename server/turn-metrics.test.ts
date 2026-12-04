import { expect, it, vi } from "vitest";
import type { ProviderConnection, ProviderEvent } from "@getpaseo/plugin/server/provider";
import { withTurnMetrics } from "./turn-metrics.js";

function harness() {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const native: ProviderConnection = {
    version: 1,
    capabilities: [],
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  let time = 10;
  const connection = withTurnMetrics(native, () => time);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  return { connection, emit, events, native, setTime: (value: number) => (time = value) };
}

const turn = (
  sessionId: string,
  turnId: string,
  state: "started" | "completed" | "failed" | "canceled",
  extra: Record<string, unknown> = {},
): ProviderEvent => ({ type: "session.turn", sessionId, turnId, state, ...extra }) as ProviderEvent;

it("passes native assistant chunks and completion unchanged while adding public turn metrics", () => {
  const h = harness();
  h.emit(turn("s", "t", "started"));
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
        revertToken: { native: "token" },
      },
    },
  ];
  for (const chunk of chunks) h.emit(chunk);
  expect(h.events).toEqual([turn("s", "t", "started"), ...chunks]);
  h.setTime(5_010);
  h.emit(turn("s", "t", "completed", { metrics: [{ label: "Tokens", value: "10" }] }));
  expect(h.events).toEqual([
    turn("s", "t", "started"),
    ...chunks,
    {
      ...turn("s", "t", "completed", {
        metrics: [
          { label: "Tokens", value: "10" },
          { label: "Elapsed", value: "5.0s" },
        ],
      }),
    },
  ]);
  expect(h.events.filter((event) => event.type === "timeline.item")).toEqual(chunks);
});

it("keeps the first start time when the native turn-start event repeats", () => {
  const h = harness();
  h.emit(turn("s", "t", "started"));
  h.setTime(2_510);
  h.emit(turn("s", "t", "started"));
  h.setTime(5_010);
  h.emit(turn("s", "t", "completed"));
  expect(h.events.at(-1)).toMatchObject({ metrics: [{ label: "Elapsed", value: "5.0s" }] });
});

it("isolates sessions and turn IDs and passes replay completions without invented timing", () => {
  const h = harness();
  h.emit(turn("s", "other", "started"));
  h.emit(turn("elsewhere", "t", "started"));
  h.setTime(1_010);
  h.emit(turn("s", "t", "completed"));
  expect(h.events.at(-1)).toEqual(turn("s", "t", "completed"));
  h.emit(turn("s", "other", "completed"));
  expect(h.events.at(-1)).toMatchObject({ metrics: [{ label: "Elapsed", value: "1.0s" }] });
  h.emit(turn("elsewhere", "t", "completed"));
  expect(h.events.at(-1)).toMatchObject({ metrics: [{ label: "Elapsed", value: "1.0s" }] });
});

it("fans events out to concurrent listeners and honors unsubscribe", () => {
  const h = harness();
  const first: ProviderEvent[] = [];
  const second: ProviderEvent[] = [];
  const removeFirst = h.connection.onEvent((event) => first.push(event));
  h.connection.onEvent((event) => second.push(event));
  h.emit(turn("s", "t", "started"));
  removeFirst();
  h.setTime(1_010);
  h.emit(turn("s", "t", "completed"));
  expect(first).toEqual([turn("s", "t", "started")]);
  expect(second.at(-1)).toMatchObject({
    type: "session.turn",
    state: "completed",
    metrics: [{ label: "Elapsed", value: "1.0s" }],
  });
});

it("forwards terminal events emitted while the inner connection closes", async () => {
  const h = harness();
  const closed: ProviderEvent = { type: "session.closed", sessionId: "s" };
  vi.mocked(h.native.close).mockImplementation(async () => {
    h.emit(closed);
  });
  await h.connection.close();
  expect(h.events).toEqual([closed]);
  h.emit(closed);
  expect(h.events).toEqual([closed]);
});

it("clears failed, canceled, runtime-failed, closed and explicitly closed turn state", async () => {
  for (const boundary of [
    turn("s", "t", "failed"),
    turn("s", "t", "canceled"),
    {
      type: "session.runtime_failed",
      sessionId: "s",
      error: { message: "failed" },
    } as ProviderEvent,
    { type: "session.closed", sessionId: "s" } as ProviderEvent,
  ]) {
    const h = harness();
    h.emit(turn("s", "t", "started"));
    h.setTime(1_010);
    h.emit(boundary);
    h.setTime(5_010);
    h.emit(turn("s", "t", "completed"));
    expect(h.events.at(-1)).toEqual(turn("s", "t", "completed"));
    await h.connection.close();
    expect(h.native.close).toHaveBeenCalledOnce();
  }
});
