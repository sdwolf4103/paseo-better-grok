import type { PluginServerContext } from "@getpaseo/plugin/server";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { connectGrok } from "./server/grok.js";
import { withActivityMetadata } from "./server/activity-metadata.js";
import { activityPresentation } from "./server/activity.js";
import { compactionPresentation } from "./server/compaction.js";
import { permissionModePresentation } from "./server/permission-modes.js";
import { withPlanReviews, type PlanReviewBridge } from "./server/plan-review.js";
import { withSubagentRows } from "./server/subagent-rows.js";
import { withGrokReplyPresentation } from "./server/reply-presentation.js";
import { withTurnMetrics } from "./server/turn-metrics.js";
import { withHiddenThinking } from "./server/thinking.js";
import { todoPresentation } from "./server/todo-window.js";
import { withGrokTasks } from "./server/tasks.js";
import { toolPresentation } from "./server/tool-presentation.js";
import { RewindBridge, withRewind } from "./server/rewind.js";

const identity = {
  id: "grok-plan-approval",
  label: "Grok · Plan approval",
  transformers: [
    permissionModePresentation,
    activityPresentation,
    compactionPresentation,
    todoPresentation,
    toolPresentation,
  ],
};

export default function contribute(server: PluginServerContext) {
  const provider = runAcpProvider({ ...identity, command: ["grok", "agent", "stdio"] });
  server.registerProvider({
    ...provider,
    launchWrap: false,
    async connect(request) {
      const launch = request.launch;
      if (!launch) throw new Error("Grok requires a daemon-resolved launch command");
      if (!request.capabilities.includes("timeline.plugin"))
        throw new Error("Update Paseo to use plan review comments");
      const bridge: PlanReviewBridge = { decisions: new Map() };
      const rewind = new RewindBridge();
      // Keep unattended auto-accept unset: each Plan waits for the permission response.
      const connection = await runAcpProvider({
        ...identity,
        connector: () => connectGrok(launch, bridge, rewind),
      }).connect(request);
      return withGrokReplyPresentation(
        withTurnMetrics(
          withActivityMetadata(
            withHiddenThinking(
              withSubagentRows(
                withGrokTasks(
                  withPlanReviews(withRewind(connection, rewind, request.capabilities), bridge),
                ),
              ),
            ),
          ),
        ),
      );
    },
  });
  return () => {};
}
