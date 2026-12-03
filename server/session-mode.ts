import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

const policyEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("turn_started"), yolo_mode: z.boolean() }),
  z.object({ type: z.literal("yolo_toggled"), enabled: z.boolean() }),
]);

/** Grok 1.0.97 omits approval policy from its ACP load response. */
export async function readSessionMode(
  cwd: string,
  sessionId: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<"grok-ask" | "grok-always"> {
  if (!isAbsolute(cwd) || !z.uuid().safeParse(sessionId).success) return "grok-ask";
  const home = env.GROK_HOME || join(env.HOME || homedir(), ".grok");
  const directory = encodeURIComponent(cwd).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  let always = false;
  try {
    const file = await open(join(home, "sessions", directory, sessionId, "events.jsonl"), "r");
    try {
      for await (const line of file.readLines()) {
        if (!line.trim()) continue;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          // An incomplete event cannot establish permission to restore Always.
          always = false;
          continue;
        }
        const event = policyEvent.safeParse(value);
        if (event.success)
          always = event.data.type === "turn_started" ? event.data.yolo_mode : event.data.enabled;
        else if (
          value &&
          typeof value === "object" &&
          "type" in value &&
          (value.type === "turn_started" || value.type === "yolo_toggled")
        )
          always = false;
      }
    } finally {
      await file.close();
    }
  } catch {
    return "grok-ask";
  }
  return always ? "grok-always" : "grok-ask";
}
