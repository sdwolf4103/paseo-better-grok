import { useEffect, type ComponentType } from "react";
import type { PluginClientContext, PluginButtonContentProps } from "@getpaseo/plugin/client";

const PAGE_LIMIT = 10;
const MAX_REFETCH_PAGES = 6;
const MAX_CONCURRENT_REFETCHES = 2;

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

type AgentRecord = {
  id: string;
  workspaceId?: string;
  provider: string;
  status: string;
  archivedAt?: string | null;
};

type ComposerPillItemContribution = {
  id: string;
  title: string;
  Component: ComponentType<{ workspaceId: string; agentId: string }>;
};

type ClientWithPillItem = PluginClientContext & {
  addComposerPillItem?: (contribution: ComposerPillItemContribution) => (() => void) | void;
};

type AnyPill = SnapshotPill<any>;

interface PillBinding {
  options: AnyPill;
  store: SnapshotStore<any>;
  pill: ReturnType<PluginClientContext["addComposerPill"]>;
  liveRevision: number;
  present(snapshot: unknown, error?: string): void;
  remove(): void;
}

interface AgentWatcher {
  workspaceId: string;
  failed(): boolean;
  isTimelineClosed(): boolean;
  setClosed(closed: boolean): void;
  attachPill(options: AnyPill): void;
  detachPill(options: AnyPill): void;
  dispose(): void;
}

interface RefetchJob {
  cancelled: boolean;
  run(): Promise<void>;
}

interface SnapshotHub {
  register(options: AnyPill): () => Promise<void>;
}

const hubs = new WeakMap<PluginClientContext, SnapshotHub>();

function isEligibleProvider(agent: AgentRecord): agent is AgentRecord & { workspaceId: string } {
  return agent.provider === "grok-plan-approval" && !!agent.workspaceId && !agent.archivedAt;
}

function createHub(client: PluginClientContext): SnapshotHub {
  const pills = new Set<AnyPill>();
  const knownAgents = new Map<string, AgentRecord>();
  const watchers = new Map<string, AgentWatcher>();
  const mountedCounts = new Map<string, number>();
  const refreshingAgents = new Set<string>();
  const refetchQueue: RefetchJob[] = [];
  let inFlightRefetches = 0;
  let disposed = false;

  const pumpQueue = () => {
    while (!disposed && inFlightRefetches < MAX_CONCURRENT_REFETCHES && refetchQueue.length > 0) {
      const job = refetchQueue.shift()!;
      if (job.cancelled) continue;
      inFlightRefetches++;
      void job.run().finally(() => {
        inFlightRefetches--;
        pumpQueue();
      });
    }
  };

  const enqueueRefetch = (run: () => Promise<void>): RefetchJob => {
    const job: RefetchJob = { cancelled: false, run };
    if (!disposed && inFlightRefetches < MAX_CONCURRENT_REFETCHES) {
      inFlightRefetches++;
      void job.run().finally(() => {
        inFlightRefetches--;
        pumpQueue();
      });
      return job;
    }
    refetchQueue.push(job);
    return job;
  };

  const clientWithPillItem = client as ClientWithPillItem;
  const trackMounted = typeof clientWithPillItem.addComposerPillItem === "function";

  const shouldWatch = (agent: AgentRecord): boolean => {
    if (!isEligibleProvider(agent)) return false;
    if (trackMounted) return (mountedCounts.get(agent.id) ?? 0) > 0;
    return agent.status !== "closed";
  };

  const createWatcher = (agent: AgentRecord & { workspaceId: string }): AgentWatcher => {
    const handle = client.paseo.agents.ref(agent.id);
    const bindings = new Map<AnyPill, PillBinding>();
    let stopped = false;
    let failed = false;
    let timelineClosed = false;
    let timelineReady = false;
    let runtimeClosed = agent.status === "closed";
    let fetchRevision = 0;
    let activeJob: RefetchJob | undefined;
    let refetchRunning = false;
    let rerunRequested = false;

    const addBinding = (options: AnyPill) => {
      if (stopped || bindings.has(options)) return;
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
      const binding: PillBinding = {
        options,
        store,
        pill,
        liveRevision: 0,
        present(snapshot, error = "") {
          if (stopped) return;
          const data = options.present(snapshot, runtimeClosed);
          store.set(data, error);
          pill.update({
            visible: options.visible(data) || !!error,
            label: options.label(data),
          });
        },
        remove() {
          pill.remove();
        },
      };
      bindings.set(options, binding);
    };

    for (const options of pills) addBinding(options);

    const stopTimeline = () => {
      if (timelineClosed) return;
      timelineClosed = true;
      unsubscribe();
    };

    const runRefetch = async () => {
      if (stopped || bindings.size === 0) return;
      refetchRunning = true;
      rerunRequested = false;
      const version = ++fetchRevision;
      const remaining = new Map<PillBinding, number>();
      for (const binding of bindings.values()) {
        remaining.set(binding, binding.liveRevision);
      }
      try {
        let cursor: unknown;
        let historyExhausted = false;
        // Before pages stay bounded when long-lived activity updates span the timeline.
        for (
          let pageIndex = 0;
          pageIndex < MAX_REFETCH_PAGES && !stopped && version === fetchRevision;
          pageIndex++
        ) {
          const page = await handle.timeline.refetch(
            cursor
              ? {
                  direction: "before",
                  cursor: cursor as never,
                  limit: PAGE_LIMIT,
                  wholeTurns: false,
                }
              : { direction: "before", limit: PAGE_LIMIT, wholeTurns: false },
          );
          if (stopped || version !== fetchRevision) return;
          if (page.error) throw new Error(page.error);
          for (const entry of [...page.entries].reverse()) {
            for (const [binding, expectedRevision] of remaining) {
              if (binding.liveRevision !== expectedRevision) {
                remaining.delete(binding);
                continue;
              }
              const data = binding.options.decode(entry.item);
              if (data) {
                binding.present(data);
                remaining.delete(binding);
              }
            }
            if (remaining.size === 0) return;
          }
          if (!page.hasOlder || !page.startCursor) {
            historyExhausted = true;
            break;
          }
          cursor = page.startCursor;
        }
        if (!stopped && version === fetchRevision && !historyExhausted) {
          for (const [binding, expectedRevision] of remaining) {
            if (binding.liveRevision === expectedRevision) {
              binding.present(
                binding.store.get(),
                `${binding.options.title} history scan limit reached after ${MAX_REFETCH_PAGES} pages`,
              );
            }
          }
        } else if (!stopped && version === fetchRevision) {
          for (const [binding, expectedRevision] of remaining) {
            if (binding.liveRevision === expectedRevision) {
              binding.present(binding.options.empty);
            }
          }
        }
      } catch (error) {
        if (!stopped && version === fetchRevision) {
          const message = error instanceof Error ? error.message : String(error);
          for (const [binding, expectedRevision] of remaining) {
            if (binding.liveRevision === expectedRevision) {
              binding.present(
                binding.store.get(),
                `${binding.options.title} unavailable: ${message}`,
              );
            }
          }
        }
      } finally {
        refetchRunning = false;
        activeJob = undefined;
        if (!stopped && rerunRequested) {
          rerunRequested = false;
          scheduleRefetch();
        }
      }
    };

    const scheduleRefetch = () => {
      if (stopped || timelineClosed || bindings.size === 0) return;
      if (refetchRunning) {
        rerunRequested = true;
        return;
      }
      if (activeJob && !activeJob.cancelled) return;
      activeJob = enqueueRefetch(runRefetch);
    };

    const unsubscribe = handle.timeline.subscribe(({ event }) => {
      if (stopped) return;
      if (event.type === "timeline") {
        for (const binding of bindings.values()) {
          const data = binding.options.decode(event.item);
          if (data) {
            binding.liveRevision++;
            binding.present(data);
          }
        }
      } else if (event.type === "replacement" || event.type === "subscription_restored") {
        scheduleRefetch();
      } else if (event.type === "error") {
        failed = true;
        fetchRevision++;
        if (activeJob) activeJob.cancelled = true;
        stopTimeline();
        for (const binding of bindings.values()) {
          binding.liveRevision++;
          binding.present(
            binding.store.get(),
            `${binding.options.title} disconnected: ${event.error}`,
          );
        }
      }
    });

    void unsubscribe.ready
      .then(() => {
        timelineReady = true;
        scheduleRefetch();
      })
      .catch((error: unknown) => {
        if (!stopped) {
          failed = true;
          fetchRevision++;
          if (activeJob) activeJob.cancelled = true;
          stopTimeline();
          for (const binding of bindings.values()) {
            binding.liveRevision++;
            binding.present(
              binding.store.get(),
              `${binding.options.title} unavailable: ${String(error)}`,
            );
          }
        }
      });

    return {
      workspaceId: agent.workspaceId,
      failed: () => failed,
      isTimelineClosed: () => timelineClosed,
      setClosed(closed) {
        runtimeClosed = closed;
        if (closed) {
          for (const binding of bindings.values()) {
            binding.present(binding.store.get(), binding.store.getError());
          }
          if (!trackMounted) {
            fetchRevision++;
            if (activeJob) activeJob.cancelled = true;
            stopTimeline();
          }
        }
      },
      attachPill(options) {
        if (stopped || bindings.has(options)) return;
        addBinding(options);
        if (timelineReady && !timelineClosed) scheduleRefetch();
      },
      detachPill(options) {
        const binding = bindings.get(options);
        if (!binding) return;
        bindings.delete(options);
        binding.liveRevision++;
        binding.remove();
      },
      dispose() {
        stopped = true;
        fetchRevision++;
        if (activeJob) activeJob.cancelled = true;
        stopTimeline();
        for (const binding of bindings.values()) binding.remove();
        bindings.clear();
      },
    };
  };

  const syncAgent = (agent: AgentRecord) => {
    if (disposed) return;
    knownAgents.set(agent.id, agent);
    const existing = watchers.get(agent.id);
    if (!isEligibleProvider(agent)) {
      existing?.dispose();
      watchers.delete(agent.id);
      return;
    }
    if (trackMounted && (mountedCounts.get(agent.id) ?? 0) === 0) {
      existing?.dispose();
      watchers.delete(agent.id);
      return;
    }
    if (
      existing?.workspaceId === agent.workspaceId &&
      !existing.failed() &&
      !(existing.isTimelineClosed() && agent.status !== "closed")
    ) {
      existing.setClosed(agent.status === "closed");
      return;
    }
    if (!shouldWatch(agent)) {
      existing?.dispose();
      watchers.delete(agent.id);
      return;
    }
    existing?.dispose();
    watchers.set(agent.id, createWatcher(agent));
  };

  const removeAgent = (agentId: string) => {
    knownAgents.delete(agentId);
    watchers.get(agentId)?.dispose();
    watchers.delete(agentId);
  };

  const mountAgent = (agentId: string) => {
    if (disposed) return;
    mountedCounts.set(agentId, (mountedCounts.get(agentId) ?? 0) + 1);
    const known = knownAgents.get(agentId);
    if (known) {
      syncAgent(known);
      return;
    }
    const handle = client.paseo.agents.ref(agentId) as {
      current?: () => AgentRecord | null;
      refresh?: () => Promise<{ agent?: AgentRecord | null } | null>;
    };
    const current = handle.current?.();
    if (current) {
      syncAgent(current);
      return;
    }
    if (typeof handle.refresh !== "function" || refreshingAgents.has(agentId)) return;
    refreshingAgents.add(agentId);
    void handle
      .refresh()
      .then((result) => {
        refreshingAgents.delete(agentId);
        if (disposed || (mountedCounts.get(agentId) ?? 0) === 0) return;
        if (result?.agent) syncAgent(result.agent);
      })
      .catch(() => {
        refreshingAgents.delete(agentId);
      });
  };

  const unmountAgent = (agentId: string) => {
    const next = (mountedCounts.get(agentId) ?? 0) - 1;
    if (next > 0) {
      mountedCounts.set(agentId, next);
      return;
    }
    mountedCounts.delete(agentId);
    watchers.get(agentId)?.dispose();
    watchers.delete(agentId);
  };

  let removeMountTracker: (() => void) | undefined;
  if (trackMounted) {
    function ActiveAgentTracker({ agentId }: { agentId: string }) {
      useEffect(() => {
        mountAgent(agentId);
        return () => {
          unmountAgent(agentId);
        };
      }, [agentId]);
      return null;
    }
    const cleanupTracker = clientWithPillItem.addComposerPillItem!({
      id: "grok-snapshot-tracker",
      title: "Grok status",
      Component: ActiveAgentTracker,
    });
    if (typeof cleanupTracker === "function") removeMountTracker = cleanupTracker;
  }

  const unsubscribeAgents = client.paseo.agents.subscribe((update) => {
    if (disposed) return;
    if (update.kind === "upsert") syncAgent(update.agent);
    else removeAgent(update.agentId);
  });

  const listing = client.paseo.agents.list({ subscribe: {} });
  let releaseList: (() => void) | undefined;
  void listing
    .then((result) => {
      if (disposed) {
        void result.subscription.release();
        return;
      }
      for (const entry of result.entries) syncAgent(entry.agent);
      releaseList = result.subscription.subscribe({
        snapshot(snapshot) {
          if (!snapshot.pageInfo.hasMore) {
            const ids = new Set(snapshot.entries.map((entry) => entry.agent.id));
            for (const id of knownAgents.keys()) {
              if (!ids.has(id)) removeAgent(id);
            }
          }
          for (const entry of snapshot.entries) syncAgent(entry.agent);
        },
        update() {},
        error(error) {
          console.error("Grok snapshot agent list failed", error);
        },
      });
    })
    .catch((error: unknown) => console.error("Grok snapshot agent list failed", error));

  const disposeHub = async () => {
    disposed = true;
    hubs.delete(client);
    for (const job of refetchQueue) job.cancelled = true;
    refetchQueue.length = 0;
    removeMountTracker?.();
    unsubscribeAgents();
    releaseList?.();
    for (const watcher of watchers.values()) watcher.dispose();
    watchers.clear();
    knownAgents.clear();
    mountedCounts.clear();
    const result = await listing.catch(() => undefined);
    await result?.subscription.release();
  };

  return {
    register(options: AnyPill) {
      pills.add(options);
      for (const watcher of watchers.values()) watcher.attachPill(options);
      let unregistered = false;
      return async () => {
        if (unregistered) return;
        unregistered = true;
        pills.delete(options);
        for (const watcher of watchers.values()) watcher.detachPill(options);
        if (pills.size === 0) {
          await disposeHub();
        }
      };
    },
  };
}

/** Own pills outside virtualized timeline rows so scrolling cannot remove live state. */
export function registerSnapshotPills<T>(client: PluginClientContext, options: SnapshotPill<T>) {
  let hub = hubs.get(client);
  if (!hub) {
    hub = createHub(client);
    hubs.set(client, hub);
  }
  return hub.register(options);
}
