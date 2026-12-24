import type { PluginClientContext } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
const effectState = vi.hoisted(() => ({
  cleanups: [] as Array<() => void>,
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useEffect: (effect: () => void | (() => void)) => {
    const cleanup = effect();
    if (typeof cleanup === "function") effectState.cleanups.push(cleanup);
  },
  useSyncExternalStore: (_subscribe: () => () => void, getSnapshot: () => unknown) => getSnapshot(),
}));
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));
import { registerActivityPills } from "./activity-pills.js";
import { registerTaskPills } from "./tasks.js";
import { savedTasks } from "../shared/tasks.js";

const saved = (items: unknown[]) => ({
  type: "plugin",
  pluginId: "grok-plan-approval",
  kind: "tasks",
  version: 1,
  data: { items, changes: ["Completed: first"] },
});
const page = (items: unknown[]) => ({ entries: items.map((item) => ({ item })), hasOlder: false });
const first = { id: "0", text: "first", status: "completed", completed: true };
const second = { id: "1", text: "second", status: "pending", completed: false };
const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};
const textContent = (node: any): string => {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textContent).join("");
  return node?.props ? textContent(node.props.children) : "";
};
function setup() {
  let timeline!: (update: any) => void;
  let agentUpdate!: (update: any) => void;
  const update = vi.fn(),
    remove = vi.fn();
  const release = vi.fn(),
    unsubscribe = Object.assign(vi.fn(), { ready: Promise.resolve() });
  const refetch = vi.fn(async () => page([saved([first, second])]));
  const addComposerPill = vi.fn(() => ({ update, remove }));
  const client = {
    addComposerPill,
    paseo: {
      agents: {
        list: async () => ({
          entries: [
            {
              agent: { id: "a", workspaceId: "w", provider: "grok-plan-approval", status: "idle" },
            },
          ],
          subscription: { subscribe: () => () => {}, release },
        }),
        subscribe(listener: any) {
          agentUpdate = listener;
          return () => {};
        },
        ref: () => ({
          timeline: {
            refetch,
            subscribe(listener: any) {
              timeline = listener;
              return unsubscribe;
            },
          },
        }),
      },
    },
  };
  const cleanup = registerTaskPills(client as unknown as PluginClientContext);
  return {
    cleanup,
    update,
    remove,
    release,
    unsubscribe,
    refetch,
    addComposerPill,
    emit: (item: unknown) => timeline({ event: { type: "timeline", item } }),
    event: (event: unknown) => timeline({ event }),
    agent: (agent: unknown) => agentUpdate({ kind: "upsert", agent }),
  };
}

describe("Tasks composer snapshot", () => {
  it("restores completed counts, ignores unrelated rows, and hides on explicit empty snapshots", async () => {
    const h = setup();
    await settle();
    expect(h.addComposerPill).toHaveBeenCalledWith(
      expect.objectContaining({ id: "grok-tasks", workspaceId: "w", agentId: "a" }),
    );
    expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" });
    h.emit({ type: "todo", items: [second] });
    h.emit({ ...saved([second]), pluginId: "other" });
    expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" });
    h.emit(saved([first]));
    expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/1" });
    h.emit(saved([]));
    expect(h.update).toHaveBeenLastCalledWith({ visible: false, label: "Tasks 0/0" });
    await h.cleanup();
    expect(h.remove).toHaveBeenCalledOnce();
    expect(h.unsubscribe).toHaveBeenCalledOnce();
    expect(h.release).toHaveBeenCalledOnce();
  });
  it("keeps live state ahead of an old fetch and recovers after replacement", async () => {
    const h = setup();
    let resolve!: (value: ReturnType<typeof page>) => void;
    h.refetch.mockImplementationOnce(
      () =>
        new Promise((ok) => {
          resolve = ok;
        }),
    );
    await settle();
    h.emit(saved([]));
    resolve(page([saved([first, second])]));
    await settle();
    expect(h.update).toHaveBeenLastCalledWith({ visible: false, label: "Tasks 0/0" });
    h.event({ type: "replacement" });
    await settle();
    expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" });
    h.event({ type: "error", error: "offline" });
    expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" });
    h.agent({
      id: "a",
      workspaceId: "w",
      provider: "grok-plan-approval",
      status: "idle",
      archivedAt: "now",
    });
    expect(h.remove).toHaveBeenCalledOnce();
    await h.cleanup();
  });
  it("restores older snapshots through bounded pages without a tail fetch", async () => {
    const h = setup();
    const cursor = { epoch: "history", seq: 40 };
    h.refetch.mockResolvedValueOnce({
      entries: [{ item: { type: "assistant_message", text: "Recent output" } }],
      hasOlder: true,
      startCursor: cursor,
    } as any);
    await settle();
    await vi.waitFor(() => expect(h.refetch).toHaveBeenCalledTimes(2));
    expect(h.refetch).toHaveBeenNthCalledWith(1, {
      direction: "before",
      limit: 10,
      wholeTurns: false,
    });
    expect(h.refetch).toHaveBeenNthCalledWith(2, {
      direction: "before",
      cursor,
      limit: 10,
      wholeTurns: false,
    });
    expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" });
    h.event({ type: "subscription_restored" });
    await vi.waitFor(() => expect(h.refetch).toHaveBeenCalledTimes(3));
    expect(h.refetch).toHaveBeenLastCalledWith({
      direction: "before",
      limit: 10,
      wholeTurns: false,
    });
    await h.cleanup();
  });
  it("validates snapshots including explicit empty state", () => {
    expect(savedTasks(saved([]))).toEqual({ items: [], changes: ["Completed: first"] });
    expect(savedTasks(saved([{ text: "invalid", completed: "yes" }]))).toBeUndefined();
    expect(savedTasks({ ...saved([first]), version: 2 })).toBeUndefined();
  });

  it("preserves known state and reports a limit when older history remains past the scan cap", async () => {
    const h = setup();
    await vi.waitFor(() =>
      expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" }),
    );
    let seq = 1000;
    h.refetch.mockImplementation(
      async () =>
        ({
          entries: [{ item: { type: "assistant_message", text: "history" } }],
          hasOlder: true,
          startCursor: { epoch: "history", seq: (seq -= 10) },
        }) as any,
    );
    h.event({ type: "replacement" });
    await vi.waitFor(() => expect(h.refetch).toHaveBeenCalledTimes(7));
    expect(h.update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" });
    await h.cleanup();
  });

  it("presents empty state when backward history is definitively exhausted", async () => {
    const h = setup();
    h.refetch.mockImplementationOnce(
      async () =>
        ({
          entries: [{ item: { type: "assistant_message", text: "no snapshot" } }],
          hasOlder: false,
        }) as any,
    );
    await vi.waitFor(() => expect(h.refetch).toHaveBeenCalledOnce());
    expect(h.update).toHaveBeenLastCalledWith({ visible: false, label: "Tasks 0/0" });
    await h.cleanup();
  });

  it("keeps a capped-history warning through closed updates until live state arrives", async () => {
    effectState.cleanups.length = 0;
    let tracker!: (props: { workspaceId: string; agentId: string }) => null;
    let agentUpdate!: (update: any) => void;
    let timeline!: (update: any) => void;
    let content!: (props: any) => any;
    const update = vi.fn();
    const refetch = vi.fn(async () => ({
      entries: [{ item: { type: "assistant_message", text: "history" } }],
      hasOlder: true,
      startCursor: { epoch: "history", seq: refetch.mock.calls.length },
    }));
    const agent = {
      id: "closed-agent",
      workspaceId: "w",
      provider: "grok-plan-approval",
      status: "closed",
    };
    const client = {
      addComposerPillItem: vi.fn((contribution: { Component: typeof tracker }) => {
        tracker = contribution.Component;
        return vi.fn();
      }),
      addComposerPill: vi.fn((contribution: any) => {
        content = contribution.button.behavior.Content;
        return { update, remove: vi.fn() };
      }),
      paseo: {
        agents: {
          list: async () => ({
            entries: [{ agent }],
            subscription: { subscribe: () => () => {}, release: vi.fn() },
          }),
          subscribe: (listener: typeof agentUpdate) => {
            agentUpdate = listener;
            return vi.fn();
          },
          ref: () => ({
            timeline: {
              refetch,
              subscribe: (listener: typeof timeline) => {
                timeline = listener;
                return Object.assign(vi.fn(), { ready: Promise.resolve() });
              },
            },
          }),
        },
      },
    };
    const cleanup = registerTaskPills(client as unknown as PluginClientContext);
    await vi.waitFor(() => expect(tracker).toBeTypeOf("function"));
    expect(tracker({ workspaceId: "w", agentId: agent.id })).toBeNull();
    await vi.waitFor(() => expect(refetch).toHaveBeenCalledTimes(6));
    const readError = () =>
      textContent(content({ theme: { colors: {} }, layout: { compact: false } }));
    expect(readError()).toContain("Tasks history scan limit reached after 6 pages");

    agentUpdate({ kind: "upsert", agent });
    expect(readError()).toContain("Tasks history scan limit reached after 6 pages");
    expect(refetch).toHaveBeenCalledTimes(6);

    timeline({ event: { type: "timeline", item: saved([first, second]) } });
    expect(readError()).not.toContain("history scan limit");
    expect(update).toHaveBeenLastCalledWith({ visible: true, label: "Tasks 1/2" });
    timeline({ event: { type: "timeline", item: saved([]) } });
    expect(readError()).not.toContain("history scan limit");
    expect(update).toHaveBeenLastCalledWith({ visible: false, label: "Tasks 0/0" });

    for (const unmount of effectState.cleanups.splice(0)) unmount();
    await cleanup();
  });

  it("skips closed agents on fallback startup and limits concurrent timeline refetches", async () => {
    const resolvers = new Map<string, () => void>();
    let inFlight = 0;
    let maxInFlight = 0;
    const subscribed = new Set<string>();
    const refetched: string[] = [];
    const client = {
      addComposerPill: vi.fn(() => ({ update: vi.fn(), remove: vi.fn() })),
      paseo: {
        agents: {
          list: vi.fn(async () => ({
            entries: [
              {
                agent: {
                  id: "live-1",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "idle",
                },
              },
              {
                agent: {
                  id: "live-2",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "running",
                },
              },
              {
                agent: {
                  id: "live-3",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "idle",
                },
              },
              {
                agent: {
                  id: "live-4",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "idle",
                },
              },
              {
                agent: {
                  id: "closed-1",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "closed",
                },
              },
              {
                agent: {
                  id: "closed-2",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "closed",
                },
              },
            ],
            subscription: { subscribe: () => () => {}, release: vi.fn() },
          })),
          subscribe: () => () => {},
          ref: (id: string) => ({
            timeline: {
              refetch: vi.fn(
                () =>
                  new Promise((resolve) => {
                    refetched.push(id);
                    inFlight++;
                    maxInFlight = Math.max(maxInFlight, inFlight);
                    resolvers.set(id, () => {
                      inFlight--;
                      resolve(page([]));
                    });
                  }),
              ),
              subscribe: () => {
                subscribed.add(id);
                return Object.assign(vi.fn(), { ready: Promise.resolve() });
              },
            },
          }),
        },
      },
    };
    const cleanup = registerTaskPills(client as unknown as PluginClientContext);
    await vi.waitFor(() => expect(refetched).toHaveLength(2));
    expect(subscribed).toEqual(new Set(["live-1", "live-2", "live-3", "live-4"]));
    expect(maxInFlight).toBe(2);

    resolvers.get("live-1")!();
    await vi.waitFor(() => expect(refetched).toHaveLength(3));
    expect(maxInFlight).toBe(2);

    resolvers.get("live-2")!();
    await vi.waitFor(() => expect(refetched).toHaveLength(4));
    expect(maxInFlight).toBe(2);

    resolvers.get("live-3")!();
    resolvers.get("live-4")!();
    await settle();
    expect(refetched).not.toContain("closed-1");
    expect(refetched).not.toContain("closed-2");
    await cleanup();
  });

  it("does not apply a pending fetch to a pill detached before the fetch resolves", async () => {
    const taskUpdates = vi.fn();
    const taskRemoves = vi.fn();
    const activityUpdates = vi.fn();
    let resolve!: (value: ReturnType<typeof page>) => void;
    const client = {
      addComposerPill: vi.fn((contribution: { id: string }) => ({
        update: contribution.id === "grok-tasks" ? taskUpdates : activityUpdates,
        remove: contribution.id === "grok-tasks" ? taskRemoves : vi.fn(),
      })),
      paseo: {
        agents: {
          list: async () => ({
            entries: [
              {
                agent: {
                  id: "a",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "idle",
                },
              },
            ],
            subscription: { subscribe: () => () => {}, release: vi.fn() },
          }),
          subscribe: () => () => {},
          ref: () => ({
            timeline: {
              refetch: () => new Promise<ReturnType<typeof page>>((ok) => (resolve = ok)),
              subscribe: () => Object.assign(vi.fn(), { ready: Promise.resolve() }),
            },
          }),
        },
      },
    };
    const cleanupActivity = registerActivityPills(client as unknown as PluginClientContext);
    const cleanupTasks = registerTaskPills(client as unknown as PluginClientContext);
    await vi.waitFor(() => expect(resolve).toBeTypeOf("function"));
    await cleanupTasks();
    const updatesAtDetach = taskUpdates.mock.calls.length;
    resolve(page([saved([first, second])]));
    await settle();
    expect(taskRemoves).toHaveBeenCalledOnce();
    expect(taskUpdates).toHaveBeenCalledTimes(updatesAtDetach);
    await cleanupActivity();
  });

  it("shares one timeline subscription and refetch between activity and task pills", async () => {
    const updates = new Map<string, ReturnType<typeof vi.fn>>();
    const subscribe = vi.fn(() => Object.assign(vi.fn(), { ready: Promise.resolve() }));
    const refetch = vi.fn(async () =>
      page([
        saved([first, second]),
        {
          type: "plugin",
          pluginId: "grok-plan-approval",
          kind: "activities",
          version: 1,
          data: {
            items: [
              { id: "task:1", kind: "command", title: "build", status: "running", output: "" },
            ],
          },
        },
      ]),
    );
    const list = vi.fn(async () => ({
      entries: [
        { agent: { id: "a", workspaceId: "w", provider: "grok-plan-approval", status: "idle" } },
      ],
      subscription: { subscribe: () => () => {}, release: vi.fn() },
    }));
    const client = {
      addComposerPill: vi.fn((contribution: { id: string }) => {
        const update = vi.fn();
        updates.set(contribution.id, update);
        return { update, remove: vi.fn() };
      }),
      paseo: {
        agents: {
          list,
          subscribe: () => () => {},
          ref: () => ({ timeline: { refetch, subscribe } }),
        },
      },
    };
    const cleanupActivity = registerActivityPills(client as unknown as PluginClientContext);
    const cleanupTasks = registerTaskPills(client as unknown as PluginClientContext);
    await vi.waitFor(() =>
      expect(updates.get("grok-tasks")).toHaveBeenLastCalledWith({
        visible: true,
        label: "Tasks 1/2",
      }),
    );
    expect(updates.get("grok-activity")).toHaveBeenLastCalledWith({
      visible: true,
      label: "1 running",
    });
    expect(list).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledOnce();
    expect(refetch).toHaveBeenCalledOnce();
    await Promise.all([cleanupActivity(), cleanupTasks()]);
  });

  it("watches only the mounted agent when addComposerPillItem is supported", async () => {
    effectState.cleanups.length = 0;
    let tracker: ((props: { workspaceId: string; agentId: string }) => null) | undefined;
    const subscribed = new Map<string, ReturnType<typeof vi.fn>>();
    const refetched: string[] = [];
    const updates = new Map<string, ReturnType<typeof vi.fn>>();
    const removes = new Map<string, ReturnType<typeof vi.fn>>();
    const removeTracker = vi.fn();
    const client = {
      addComposerPillItem: vi.fn(function (this: unknown, contribution: { Component: any }) {
        expect(this).toBe(client);
        tracker = contribution.Component;
        return removeTracker;
      }),
      addComposerPill: vi.fn((contribution: { agentId: string }) => {
        const update = vi.fn();
        const remove = vi.fn();
        updates.set(contribution.agentId, update);
        removes.set(contribution.agentId, remove);
        return { update, remove };
      }),
      paseo: {
        agents: {
          list: vi.fn(async () => ({
            entries: [
              {
                agent: {
                  id: "idle-bg",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "idle",
                },
              },
              {
                agent: {
                  id: "closed-open",
                  workspaceId: "w",
                  provider: "grok-plan-approval",
                  status: "closed",
                },
              },
            ],
            subscription: { subscribe: () => () => {}, release: vi.fn() },
          })),
          subscribe: () => () => {},
          ref: (id: string) => ({
            timeline: {
              refetch: vi.fn(async () => {
                refetched.push(id);
                return page([saved([first, second])]);
              }),
              subscribe: () => {
                const unsub = Object.assign(vi.fn(), { ready: Promise.resolve() });
                subscribed.set(id, unsub);
                return unsub;
              },
            },
          }),
        },
      },
    };
    const cleanup = registerTaskPills(client as unknown as PluginClientContext);
    await settle();
    expect(tracker).toBeTypeOf("function");
    expect(subscribed.size).toBe(0);
    expect(refetched).toEqual([]);

    expect(tracker!({ workspaceId: "w", agentId: "closed-open" })).toBeNull();
    await vi.waitFor(() =>
      expect(updates.get("closed-open")).toHaveBeenLastCalledWith({
        visible: true,
        label: "Tasks 1/2",
      }),
    );
    expect([...subscribed.keys()]).toEqual(["closed-open"]);
    expect(refetched).toEqual(["closed-open"]);

    for (const unmount of effectState.cleanups.splice(0)) unmount();
    expect(subscribed.get("closed-open")).toHaveBeenCalledOnce();
    expect(removes.get("closed-open")).toHaveBeenCalledOnce();

    await cleanup();
    expect(removeTracker).toHaveBeenCalledOnce();
  });
});
