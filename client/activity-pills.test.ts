import type { PluginClientContext } from "@getpaseo/plugin/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

const activityMocks = vi.hoisted(() => ({ stores: [] as any[] }));
vi.mock("./activity.js", () => ({
  createActivityStore: vi.fn(() => {
    const store = {
      data: { items: [] as unknown[] },
      error: "",
      get() {
        return this.data;
      },
      getError() {
        return this.error;
      },
      set(data: { items: unknown[] }, error = "") {
        this.data = { ...data };
        this.error = error;
      },
    };
    activityMocks.stores.push(store);
    return store;
  }),
  SubagentRow: vi.fn(() => null),
  activityPopover: vi.fn((store: unknown) => ({ store })),
}));

vi.mock("./rewind.js", () => ({ registerRewind: () => {} }));
vi.mock("./tasks.js", () => ({ registerTaskPills: () => async () => {}, TaskHistory: () => null }));
vi.mock("./plan-review.js", () => ({ PlanReviewCard: vi.fn(() => null) }));
vi.mock("./tool-row.js", () => ({ CompactToolRow: vi.fn(() => null) }));
vi.mock("./compaction.js", () => ({ CompactionRow: vi.fn(() => null) }));
vi.mock("./markdown.js", () => ({ GrokMessage: vi.fn(() => null), messageSchema: {} }));

import contribute from "../index.client.js";
import { activityMetadataKey } from "../shared/activity.js";

type Agent = {
  id: string;
  workspaceId?: string;
  provider: string;
  status: string;
  archivedAt?: string | null;
};
type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function activity(id: string, status = "running") {
  return { id, kind: "command", title: id, status, output: "" };
}
function pluginActivity(items: unknown[]) {
  return {
    type: "plugin",
    pluginId: "grok-plan-approval",
    kind: "activities",
    version: 1,
    data: { items },
  };
}
function page(items: unknown[] = []) {
  return { entries: items.map((item) => ({ item })), hasOlder: false, startCursor: null };
}
function timelineEvent(agentId: string, item: unknown) {
  return { agentId, event: { type: "timeline", provider: "grok-plan-approval", item } };
}
function agent(id: string, overrides: Partial<Agent> = {}): Agent {
  return {
    id,
    workspaceId: `workspace-${id}`,
    provider: "grok-plan-approval",
    status: "idle",
    ...overrides,
  };
}

function setup(
  initialAgents: Agent[] = [],
  refetchImpl?: (agentId: string) => Promise<unknown>,
  listing?: Promise<any>,
) {
  const pillByAgent = new Map<
    string,
    { contribution: any; update: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> }
  >();
  const timelineListeners = new Map<string, (event: any) => void>();
  const timelineUnsubs = new Map<string, ReturnType<typeof vi.fn>>();
  const refetches = new Map<string, ReturnType<typeof vi.fn>>();
  const refs = new Map<string, any>();
  const agentListener = vi.fn();
  const unsubscribeAgents = vi.fn();
  const releaseList = vi.fn();
  const releaseOwnedList = vi.fn();
  const listPromise =
    listing ??
    Promise.resolve({
      entries: initialAgents.map((entry) => ({ agent: entry })),
      subscription: {
        subscribe: () => releaseList,
        release: releaseOwnedList,
      },
    });
  const client = {
    addTimelineTransformer: vi.fn(),
    addTimelineRenderer: vi.fn(),
    addComposerPill: vi.fn((contribution: any) => {
      const registration = { contribution, update: vi.fn(), remove: vi.fn() };
      pillByAgent.set(contribution.agentId, registration);
      return registration;
    }),
    paseo: {
      agents: {
        subscribe: (listener: (update: any) => void) => {
          agentListener.mockImplementation(listener);
          return unsubscribeAgents;
        },
        list: vi.fn(() => listPromise),
        ref: vi.fn((id: string) => {
          if (refs.has(id)) return refs.get(id);
          const refetch = vi.fn(() => (refetchImpl ? refetchImpl(id) : Promise.resolve(page())));
          const unsubscribe = vi.fn() as ReturnType<typeof vi.fn> & { ready: Promise<void> };
          unsubscribe.ready = Promise.resolve();
          const timeline = {
            refetch,
            subscribe: (listener: (event: any) => void) => {
              timelineListeners.set(id, listener);
              timelineUnsubs.set(id, unsubscribe);
              return unsubscribe;
            },
          };
          const handle = { timeline };
          refs.set(id, handle);
          refetches.set(id, refetch);
          return handle;
        }),
      },
    },
  };
  const cleanup = contribute(client as unknown as PluginClientContext);
  return {
    client,
    cleanup,
    pillByAgent,
    timelineListeners,
    timelineUnsubs,
    refetches,
    refs,
    agentListener,
    unsubscribeAgents,
    releaseList,
    releaseOwnedList,
  };
}
async function settle() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  activityMocks.stores.length = 0;
});

describe("Grok activity composer pills", () => {
  it("restores and updates activity from native tool metadata without a plugin row", async () => {
    const saved = {
      type: "tool_call",
      metadata: { [activityMetadataKey]: { version: 1, items: [activity("child")] } },
    };
    const h = setup([agent("a")], async () => page([saved]));
    await settle();
    expect(h.pillByAgent.get("a")?.update).toHaveBeenLastCalledWith({
      visible: true,
      label: "1 running",
    });
    const completed = {
      ...saved,
      metadata: { [activityMetadataKey]: { version: 1, items: [activity("child", "completed")] } },
    };
    h.timelineListeners.get("a")!(timelineEvent("a", completed));
    expect(activityMocks.stores[0].data.items).toEqual([activity("child", "completed")]);
    expect(h.pillByAgent.get("a")?.update).toHaveBeenLastCalledWith({
      visible: true,
      label: "Grok activity",
    });
    await h.cleanup();
  });

  it("hides only activity snapshots while retaining composer restoration and Plan review", async () => {
    const source = pluginActivity([activity("saved")]);
    const original = structuredClone(source);
    const h = setup([agent("a")], async () => page([source]));
    await settle();
    expect(h.client.addTimelineRenderer.mock.calls.map(([renderer]) => renderer.kind)).toEqual([
      "tool-result",
      "compaction",
      "message",
      "plan-review",
      "activities",
      "subagent",
      "tasks",
    ]);
    const renderer = h.client.addTimelineRenderer.mock.calls.find(
      ([entry]) => entry.kind === "activities",
    )![0];
    expect(renderer.version).toBe(1);
    expect(renderer.schema.parse(source.data)).toEqual(source.data);
    expect(renderer.Component({ item: source })).toBeNull();
    expect(source).toEqual(original);
    expect(h.pillByAgent.get("a")?.update).toHaveBeenLastCalledWith({
      visible: true,
      label: "1 running",
    });
    expect(activityMocks.stores[0].data.items).toEqual(source.data.items);
    await h.cleanup();
  });

  it("keeps native todos and unrelated timeline entries out of activity pills", async () => {
    const h = setup([agent("a")], async () =>
      page([
        { type: "todo", id: "native-todo", title: "Native todo" },
        {
          type: "plugin",
          pluginId: "other-plugin",
          kind: "activities",
          version: 1,
          data: { items: [activity("wrong-plugin")] },
        },
        {
          type: "plugin",
          pluginId: "grok-plan-approval",
          kind: "other",
          version: 1,
          data: { items: [activity("wrong-kind")] },
        },
      ]),
    );
    await settle();
    expect(h.pillByAgent.get("a")?.update).toHaveBeenLastCalledWith({
      visible: false,
      label: "Grok activity",
    });
    expect(activityMocks.stores[0].data).toEqual({ items: [] });
    const callsBeforeTodo = h.pillByAgent.get("a")?.update.mock.calls.length;

    h.timelineListeners.get("a")?.(timelineEvent("a", { type: "todo", id: "live-todo" }));
    expect(h.pillByAgent.get("a")?.update).toHaveBeenCalledTimes(callsBeforeTodo);
    expect(activityMocks.stores[0].data).toEqual({ items: [] });
    await h.cleanup();
  });

  it("isolates each eligible agent and removes pills on deletion or archive", async () => {
    const h = setup([agent("first"), agent("other", { provider: "other-provider" })]);
    await settle();
    expect([...h.pillByAgent.keys()]).toEqual(["first"]);

    h.agentListener({ kind: "upsert", agent: agent("second") });
    await settle();
    expect([...h.pillByAgent.keys()]).toEqual(["first", "second"]);
    h.timelineListeners.get("first")?.(
      timelineEvent("first", pluginActivity([activity("first-item")])),
    );
    h.timelineListeners.get("second")?.(
      timelineEvent("second", pluginActivity([activity("second-item")])),
    );
    expect(activityMocks.stores[0].data.items).toEqual([activity("first-item")]);
    expect(activityMocks.stores[1].data.items).toEqual([activity("second-item")]);

    h.agentListener({ kind: "remove", agentId: "first" });
    expect(h.pillByAgent.get("first")?.remove).toHaveBeenCalledOnce();
    h.agentListener({
      kind: "upsert",
      agent: agent("second", { archivedAt: "2026-01-01T00:00:00Z" }),
    });
    expect(h.pillByAgent.get("second")?.remove).toHaveBeenCalledOnce();
    await h.cleanup();
  });

  it("does not let an older refetch overwrite newer live activity", async () => {
    const older = deferred<unknown>();
    const h = setup([agent("a")], () => older.promise);
    await settle();
    expect(h.refetches.get("a")).toHaveBeenCalledOnce();

    const latest = [activity("live")];
    h.timelineListeners.get("a")?.(timelineEvent("a", pluginActivity(latest)));
    older.resolve(page([pluginActivity([activity("stale")])]));
    await settle();

    expect(activityMocks.stores[0].data.items).toEqual(latest);
    await h.cleanup();
  });

  it.each(["replacement", "subscription_restored"])(
    "refetches timeline activity after %s",
    async (eventType) => {
      let calls = 0;
      const h = setup([agent("a")], async () => {
        calls++;
        return page([pluginActivity([activity(`snapshot-${calls}`)])]);
      });
      await vi.waitFor(() => expect(h.refetches.get("a")).toHaveBeenCalledOnce());
      h.timelineListeners.get("a")?.({ agentId: "a", event: { type: eventType } });
      await vi.waitFor(() => expect(h.refetches.get("a")).toHaveBeenCalledTimes(2));
      await vi.waitFor(() =>
        expect(activityMocks.stores[0].data.items).toEqual([activity("snapshot-2")]),
      );
      await h.cleanup();
    },
  );

  it("rebuilds a failed timeline subscription on the next agent update", async () => {
    const h = setup([agent("a")]);
    await settle();
    const first = h.pillByAgent.get("a")!;
    h.timelineListeners.get("a")?.({
      agentId: "a",
      event: { type: "error", error: "connection lost" },
    });
    expect(activityMocks.stores[0].error).toContain("disconnected");
    h.agentListener({ kind: "upsert", agent: agent("a") });
    await settle();
    expect(first.remove).toHaveBeenCalledOnce();
    expect(h.client.addComposerPill).toHaveBeenCalledTimes(2);
    h.timelineListeners.get("a")?.(timelineEvent("a", pluginActivity([activity("recovered")])));
    expect(activityMocks.stores[1].data.items).toEqual([activity("recovered")]);
    await h.cleanup();
  });

  it("preserves background work during idle and marks it unknown when the runtime closes", async () => {
    const h = setup([agent("a")]);
    await settle();
    h.timelineListeners.get("a")?.(timelineEvent("a", pluginActivity([activity("live")])));
    h.agentListener({ kind: "upsert", agent: agent("a", { status: "idle" }) });
    expect(activityMocks.stores[0].data.items[0].status).toBe("running");
    h.agentListener({ kind: "upsert", agent: agent("a", { status: "closed" }) });
    expect(activityMocks.stores[0].data.items[0].status).toBe("unknown");
    await h.cleanup();
  });

  it("releases a late agent-list subscription without creating pills after cleanup", async () => {
    const listing = deferred<any>();
    const lateRelease = vi.fn();
    const h = setup([], undefined, listing.promise);
    const cleanup = h.cleanup();

    listing.resolve({
      entries: [{ agent: agent("late") }],
      subscription: { subscribe: vi.fn(), release: lateRelease },
    });
    await cleanup;

    expect(lateRelease).toHaveBeenCalled();
    expect(h.client.addComposerPill).not.toHaveBeenCalled();
  });

  it("releases subscriptions and ignores a refetch that resolves after cleanup", async () => {
    const pending = deferred<unknown>();
    const h = setup([agent("a")], () => pending.promise);
    await settle();
    const pill = h.pillByAgent.get("a")!;
    const updatesBeforeCleanup = pill.update.mock.calls.length;
    await h.cleanup();

    expect(h.unsubscribeAgents).toHaveBeenCalledOnce();
    expect(h.releaseList).toHaveBeenCalledOnce();
    expect(h.releaseOwnedList).toHaveBeenCalledOnce();
    expect(h.timelineUnsubs.get("a")).toHaveBeenCalledOnce();
    expect(pill.remove).toHaveBeenCalledOnce();

    pending.resolve(page([pluginActivity([activity("late")])]));
    await settle();
    h.agentListener({ kind: "upsert", agent: agent("late-agent") });
    await settle();
    expect(pill.update).toHaveBeenCalledTimes(updatesBeforeCleanup);
    expect(h.pillByAgent.has("late-agent")).toBe(false);
    expect(h.client.addComposerPill).toHaveBeenCalledOnce();
  });
});
