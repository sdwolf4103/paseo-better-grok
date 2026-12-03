import { z } from "zod";

export const activitySchema = z.object({
  id: z.string(),
  kind: z.enum(["command", "monitor", "subagent"]),
  title: z.string(),
  role: z.string().optional(),
  status: z.enum(["running", "completed", "failed", "cancelled", "unknown"]),
  attemptId: z.string().optional(),
  command: z.string().optional(),
  output: z.string().default(""),
  progress: z.string().optional(),
  exitCode: z.number().nullable().optional(),
});
export const activitiesSchema = z.object({ items: z.array(activitySchema) });
export type Activity = z.infer<typeof activitySchema>;
export type Activities = z.infer<typeof activitiesSchema>;
export const activityMetadataKey = "grok-plan-approval/activities";
const savedActivitySchema = z.union([
  z.object({
    type: z.literal("plugin"),
    pluginId: z.literal("grok-plan-approval"),
    kind: z.literal("activities"),
    version: z.literal(1),
    data: activitiesSchema,
  }),
  z.object({
    type: z.literal("tool_call"),
    metadata: z.object({
      [activityMetadataKey]: activitiesSchema.extend({ version: z.literal(1) }),
    }),
  }),
]);

export function savedActivities(item: unknown): Activities | undefined {
  const parsed = savedActivitySchema.safeParse(item);
  if (!parsed.success) return;
  return parsed.data.type === "plugin"
    ? parsed.data.data
    : { items: parsed.data.metadata[activityMetadataKey].items };
}

export const activityKindLabels = { command: "Task", monitor: "Monitor", subagent: "Subagent" };
