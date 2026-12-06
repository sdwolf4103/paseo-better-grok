import { grokReplyPresentation } from "./shared/reply-presentation.js";
import { registerRewind } from "./client/rewind.js";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { registerTaskPills, TaskHistory } from "./client/tasks.js";
import { tasksSchema } from "./shared/tasks.js";
import { registerActivityPills } from "./client/activity-pills.js";
import { SubagentRow } from "./client/activity.js";
import { activitiesSchema, activitySchema } from "./shared/activity.js";
import { PlanReviewCard } from "./client/plan-review.js";
import { planReviewSchema } from "./shared/plan-review.js";
import { compactTool, hiddenPlanUpdate, toolRowSchema } from "./shared/tool-display.js";
import { CompactToolRow } from "./client/tool-row.js";
import { GrokMessage, messageSchema } from "./client/markdown.js";
import { CompactionRow } from "./client/compaction.js";
import { compactionSchema } from "./shared/compaction.js";

export default function contribute(client: PluginClientContext) {
  registerRewind(client);
  client.addTimelineTransformer({
    id: "grok-reply-colors",
    query: { itemType: "assistant_message" },
    transform: ({ item }) => grokReplyPresentation(item),
  });
  client.addTimelineTransformer({
    id: "compact-grok-tools",
    query: { itemType: "tool_call" },
    transform({ item }) {
      if (hiddenPlanUpdate(item)) return { items: [] };
      const data = compactTool(item);
      if (data) return { items: [{ type: "plugin", kind: "tool-result", version: 1, data }] };
    },
  });
  client.addTimelineRenderer({
    kind: "tool-result",
    version: 1,
    schema: toolRowSchema,
    Component: CompactToolRow,
  });
  client.addTimelineRenderer({
    kind: "compaction",
    version: 1,
    schema: compactionSchema,
    Component: CompactionRow,
  });
  client.addTimelineRenderer({
    kind: "message",
    version: 1,
    schema: messageSchema,
    Component: GrokMessage,
  });
  client.addTimelineRenderer({
    kind: "plan-review",
    version: 1,
    schema: planReviewSchema,
    Component: PlanReviewCard,
  });
  client.addTimelineRenderer({
    kind: "activities",
    version: 1,
    schema: activitiesSchema,
    // Keep saved snapshots for composer restoration without a duplicate conversation card.
    Component: () => null,
  });
  client.addTimelineRenderer({
    kind: "subagent",
    version: 1,
    schema: activitySchema,
    Component: SubagentRow,
  });
  client.addTimelineRenderer({
    kind: "tasks",
    version: 1,
    schema: tasksSchema,
    Component: TaskHistory,
  });
  const cleanups = [registerActivityPills(client), registerTaskPills(client)];
  return async () => {
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  };
}
