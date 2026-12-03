import { z } from "zod";

export const compactionSchema = z.object({
  operationId: z.string(),
  nativeId: z.string().optional(),
  status: z.enum(["running", "completed", "failed", "cancelled", "unknown"]),
});
export type Compaction = z.infer<typeof compactionSchema>;
