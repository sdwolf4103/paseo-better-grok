import type { PluginClientContext } from "@getpaseo/plugin/client";
import { savedActivities } from "../shared/activity.js";
import { activityPopover, createActivityStore } from "./activity.js";
import { registerSnapshotPills } from "./snapshot-pills.js";

export function registerActivityPills(client: PluginClientContext) {
  return registerSnapshotPills(client, {
    id: "grok-activity",
    title: "Grok activity",
    icon: "Activity",
    empty: { items: [] },
    decode: savedActivities,
    createStore: createActivityStore,
    popover: activityPopover,
    present: (snapshot, closed) =>
      closed
        ? {
            items: snapshot.items.map((item) =>
              item.status === "running" ? { ...item, status: "unknown" as const } : item,
            ),
          }
        : snapshot,
    label: (data) => {
      const running = data.items.filter((item) => item.status === "running").length;
      return running ? `${running} running` : "Grok activity";
    },
    visible: (data) => data.items.length > 0,
  });
}
