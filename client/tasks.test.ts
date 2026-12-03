import type { PluginClientContext } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View" }));
vi.mock("@getpaseo/plugin/client/ui", () => ({ ScrollView: "ScrollView" }));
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
});
