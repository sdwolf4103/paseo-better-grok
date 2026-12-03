import { z } from "zod";

export const planReviewSchema = z.object({
  permissionId: z.string().min(1),
  plan: z.string(),
  status: z.enum(["pending", "approved", "changes_requested", "abandoned", "cancelled", "failed"]),
  feedback: z.string().optional(),
  error: z.string().optional(),
});

export type PlanReviewData = z.infer<typeof planReviewSchema>;
