import { describe, expect, it, vi } from "vitest";
import type {
  ProviderConnection,
  ProviderEvent,
  ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";
import { withActivityMetadata } from "./activity-metadata.js";
import { activityMetadataKey, savedActivities } from "../shared/activity.js";

type Tool = Extract<ProviderTimelineItem, { type: "tool_call" }>;
const tool = (id: string): Extract<Tool, { status: "running" | "completed" | "canceled" }> => ({
  type: "tool_call",
  id,
  callId: id,
  name: "Subagent: researcher Inspect",
  status: "running",
  error: null,
  detail: { type: "plain_text", icon: "bot", text: "" },
  metadata: { native: "preserved" },
});
const snapshot = (status = "running"): Extract<ProviderTimelineItem, { type: "plugin" }> => ({
  type: "plugin",
  id: "grok-activities",
  pluginId: "grok-plan-approval",
  kind: "activities",
  version: 1,
  data: {
    items: [{ id: "subagent:child", kind: "subagent", title: "Inspect", status, output: "" }],
  },
});
function harness() {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const source: ProviderConnection = {
    version: 1,
    capabilities: ["prompt.message"],
    send: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  const connection = withActivityMetadata(source);
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) listener(event);
  };
  const item = (item: ProviderTimelineItem, sessionId = "s") =>
    emit({ type: "timeline.item", sessionId, item });
  const rows = () =>
    events.flatMap((event) => (event.type === "timeline.item" ? [event.item] : []));
  return { connection, source, events, emit, item, rows, listeners };
}

describe("Activity snapshots on native tool metadata", () => {
  it("keeps running rows contiguous and preserves native identity and detail", () => {
    const h = harness();
    const spawn = tool("spawn");
    h.item(spawn);
    h.item(snapshot());
    h.item({ ...tool("read"), name: "Read" });
    expect(h.rows().every((item) => item.type === "tool_call")).toBe(true);
    expect(h.rows()[1]).toMatchObject({ ...spawn, metadata: { native: "preserved" } });
    expect(savedActivities(h.rows().at(-1))?.items[0].status).toBe("running");
    const saved = new Map(h.rows().map((item) => [item.id, item]));
    expect([...saved.values()].filter((item) => savedActivities(item))).toHaveLength(1);
    expect(savedActivities(saved.get("spawn"))).toBeUndefined();
    expect(spawn.metadata).toEqual({ native: "preserved" });
  });

  it("updates the newest row when an older child progresses, so tail restoration stays current", () => {
    const h = harness();
    h.item(tool("spawn"));
    h.item(snapshot());
    h.item(tool("read"));
    h.item({
      ...tool("spawn"),
      status: "completed",
      detail: { type: "plain_text", text: "Result" },
    });
    h.item(snapshot("completed"));
    expect(h.rows().at(-1)).toMatchObject({ id: "read", status: "running" });
    expect(savedActivities(h.rows().at(-1))?.items[0].status).toBe("completed");
    expect(h.rows().at(-2)).toMatchObject({ id: "spawn", detail: { text: "Result" } });
    h.item({ ...tool("read"), status: "completed" });
    expect(savedActivities(h.rows().at(-1))?.items[0].status).toBe("completed");
  });

  it("buffers activity replay until the first tool and keeps sessions isolated", () => {
    const h = harness();
    h.item(snapshot());
    expect(h.rows()).toEqual([]);
    h.item(tool("other"), "other");
    expect(savedActivities(h.rows().at(-1))).toBeUndefined();
    h.item(tool("spawn"));
    expect(savedActivities(h.rows().at(-1))?.items).toHaveLength(1);
    h.item({ ...snapshot(), data: { items: [] } });
    expect(savedActivities(h.rows().at(-1))).toEqual({ items: [] });
  });

  it("passes unrelated or invalid snapshots through and validates saved metadata versions", () => {
    const h = harness();
    const unrelated = { ...snapshot(), pluginId: "other" } as ProviderTimelineItem;
    const invalid = {
      ...snapshot(),
      data: { items: [{ status: "invalid" }] },
    } as ProviderTimelineItem;
    h.item(unrelated);
    h.item(invalid);
    expect(h.rows()).toEqual([unrelated, invalid]);
    expect(
      savedActivities({
        ...tool("a"),
        metadata: { [activityMetadataKey]: { version: 2, items: [] } },
      }),
    ).toBeUndefined();
  });

  it("clears closed-session state and disposes its subscription", async () => {
    const h = harness();
    h.item(tool("spawn"));
    h.item(snapshot());
    h.emit({ type: "session.closed", sessionId: "s" });
    h.item(tool("spawn"));
    expect(savedActivities(h.rows().at(-1))).toBeUndefined();
    await h.connection.close();
    expect(h.listeners.size).toBe(0);
    expect(h.source.close).toHaveBeenCalledOnce();
  });
});
