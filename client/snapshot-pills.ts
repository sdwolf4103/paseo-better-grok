import type { PluginClientContext, PluginButtonContentProps } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";

export interface SnapshotStore<T> {
  get(): T;
  getError(): string;
  subscribe(listener: () => void): () => void;
  set(data: T, error?: string): void;
}

export interface SnapshotPill<T> {
  id: string;
  title: string;
  icon: string;
  empty: T;
  decode(item: unknown): T | undefined;
  createStore(): SnapshotStore<T>;
  popover(
    store: ReturnType<SnapshotPill<T>["createStore"]>,
  ): ComponentType<PluginButtonContentProps>;
  present(data: T, closed: boolean): T;
  label(data: T): string;
  visible(data: T): boolean;
}

/** Own pills outside virtualized timeline rows so scrolling cannot remove live state. */
export function registerSnapshotPills<T>(client: PluginClientContext, options: SnapshotPill<T>) {
  const agents = new Map<
    string,
    { workspaceId: string; failed(): boolean; setClosed(closed: boolean): void; dispose(): void }
  >();
  let disposed = false;
  const watch = (agent: {
    id: string;
    workspaceId?: string;
    provider: string;
    status: string;
    archivedAt?: string | null;
  }) => {
    if (agent.provider !== "grok-plan-approval" || !agent.workspaceId || agent.archivedAt) {
      agents.get(agent.id)?.dispose();
      agents.delete(agent.id);
      return;
    }
    const existing = agents.get(agent.id);
    if (existing?.workspaceId === agent.workspaceId && !existing.failed()) {
      existing.setClosed(agent.status === "closed");
      return;
    }
    existing?.dispose();
    const store = options.createStore();
    const pill = client.addComposerPill({
      id: options.id,
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title: options.title,
        label: options.title,
        icon: options.icon,
        visible: false,
        behavior: { kind: "popover", Content: options.popover(store) },
      },
    });
    const handle = client.paseo.agents.ref(agent.id);
    let stopped = false;
    let failed = false;
    let runtimeClosed = agent.status === "closed";
    let revision = 0;
    const present = (snapshot: T, error = "") => {
      if (stopped) return;
      const data = options.present(snapshot, runtimeClosed);
      store.set(data, error);
      pill.update({ visible: options.visible(data) || !!error, label: options.label(data) });
    };
    const decode = options.decode;
    const refetch = async () => {
      const version = ++revision;
      try {
        // Before pages stay bounded when long-lived activity updates span the timeline.
        let page = await handle.timeline.refetch({
          direction: "before",
          limit: 10,
          wholeTurns: false,
        });
        while (!stopped && version === revision) {
          if (page.error) throw new Error(page.error);
          for (const entry of [...page.entries].reverse()) {
            const data = decode(entry.item);
            if (data) {
              present(data);
              return;
            }
          }
          if (!page.hasOlder || !page.startCursor) {
            present(options.empty);
            return;
          }
          page = await handle.timeline.refetch({
            direction: "before",
            cursor: page.startCursor,
            limit: 10,
            wholeTurns: false,
          });
        }
      } catch (error) {
        if (!stopped && version === revision)
          present(
            store.get(),
            `${options.title} unavailable: ${error instanceof Error ? error.message : String(error)}`,
          );
      }
    };
    const unsubscribe = handle.timeline.subscribe(({ event }) => {
      if (event.type === "timeline") {
        const data = decode(event.item);
        if (data) {
          revision++;
          present(data);
        }
      } else if (event.type === "replacement" || event.type === "subscription_restored") {
        void refetch();
      } else if (event.type === "error") {
        failed = true;
        revision++;
        present(store.get(), `${options.title} disconnected: ${event.error}`);
      }
    });
    void unsubscribe.ready.then(refetch).catch((error: unknown) => {
      if (!stopped) {
        failed = true;
        revision++;
        present(store.get(), `${options.title} unavailable: ${String(error)}`);
      }
    });
    agents.set(agent.id, {
      workspaceId: agent.workspaceId,
      failed: () => failed,
      setClosed(closed) {
        runtimeClosed = closed;
        if (closed) present(store.get());
      },
      dispose() {
        stopped = true;
        revision++;
        unsubscribe();
        pill.remove();
      },
    });
  };
  const unsubscribeAgents = client.paseo.agents.subscribe((update) => {
    if (disposed) return;
    if (update.kind === "upsert") watch(update.agent);
    else {
      agents.get(update.agentId)?.dispose();
      agents.delete(update.agentId);
    }
  });
  const listing = client.paseo.agents.list({ subscribe: {} });
  let releaseList: (() => void) | undefined;
  void listing
    .then((result) => {
      if (disposed) {
        void result.subscription.release();
        return;
      }
      for (const entry of result.entries) watch(entry.agent);
      releaseList = result.subscription.subscribe({
        snapshot(snapshot) {
          if (!snapshot.pageInfo.hasMore) {
            const ids = new Set(snapshot.entries.map((entry) => entry.agent.id));
            for (const [id, entry] of agents) {
              if (!ids.has(id)) {
                entry.dispose();
                agents.delete(id);
              }
            }
          }
          for (const entry of snapshot.entries) watch(entry.agent);
        },
        update() {},
        error(error) {
          console.error(`${options.title} agent list failed`, error);
        },
      });
    })
    .catch((error: unknown) => console.error(`${options.title} agent list failed`, error));
  return async () => {
    disposed = true;
    unsubscribeAgents();
    releaseList?.();
    for (const entry of agents.values()) entry.dispose();
    agents.clear();
    const result = await listing.catch(() => undefined);
    await result?.subscription.release();
  };
}
