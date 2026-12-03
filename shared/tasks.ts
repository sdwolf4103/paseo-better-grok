import { z } from "zod";

export const taskSchema = z.object({
  id: z.string().optional(),
  text: z.string(),
  completed: z.boolean(),
  status: z.enum(["pending", "in_progress", "completed"]).optional(),
  activeForm: z.string().optional(),
});
export const tasksSchema = z.object({
  items: z.array(taskSchema),
  changes: z.array(z.string()),
});
export type Tasks = z.infer<typeof tasksSchema>;
export type Task = z.infer<typeof taskSchema>;
const savedTasksSchema = z.object({
  type: z.literal("plugin"),
  pluginId: z.literal("grok-plan-approval"),
  kind: z.literal("tasks"),
  version: z.literal(1),
  data: tasksSchema,
});
export function savedTasks(item: unknown): Tasks | undefined {
  const parsed = savedTasksSchema.safeParse(item);
  return parsed.success ? parsed.data.data : undefined;
}
export function taskStatus(item: Task) {
  return item.status ?? (item.completed ? "completed" : "pending");
}
