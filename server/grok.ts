import { once } from "node:events";
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import { adaptCompaction } from "./compaction.js";
import { adaptActivities } from "./activity.js";
import { filterSyntheticNotifications } from "./notifications.js";
import { adaptUsage } from "./usage.js";
import { adaptPlanRequests } from "./plan-transport.js";
import { adaptQuestionRequests } from "./question-transport.js";
import { adaptPermissionModes } from "./permission-modes.js";
import { readSessionMode } from "./session-mode.js";
import type { PlanReviewBridge } from "./plan-review.js";
import { adaptRewindTransport, type RewindBridge } from "./rewind.js";

export async function connectGrok(
  launch: ProviderLaunch,
  bridge?: PlanReviewBridge,
  rewind?: RewindBridge,
) {
  const child = spawnProcess(launch.command, launch.args, { env: launch.env, stdio: "pipe" });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.stderr.resume();
  await once(child, "spawn");
  const waitForClose = async (timeoutMs: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        closed.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const source = adaptUsage(
    filterSyntheticNotifications(
      ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
    ),
  );
  return adaptCompaction(
    adaptActivities(
      adaptPermissionModes(
        adaptPlanRequests(
          adaptQuestionRequests(rewind ? adaptRewindTransport(source, rewind) : source),
          async () => {
            child.stdin.end();
            if (child.exitCode === null && child.signalCode === null)
              await terminateProcess(child, "SIGTERM");
            if (await waitForClose(1000)) return;
            await terminateProcess(child);
            if (!(await waitForClose(2000)))
              throw new Error("Grok did not close after termination");
          },
          bridge,
        ),
        (cwd, sessionId) => readSessionMode(cwd, sessionId, launch.env),
      ),
    ),
  );
}
