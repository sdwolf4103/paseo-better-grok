import { z } from "zod";
import type { AcpStream, AcpStreamMessage, AcpTransformer } from "@getpaseo/plugin/server/acp";

export const permissionModes = [
  {
    id: "grok-ask",
    label: "Ask",
    description: "Ask before tools that require approval. Plans always need review.",
    icon: "ShieldCheck",
  },
  {
    id: "grok-auto",
    label: "Auto-review",
    description: "Grok reviews tool safety automatically. Plans always need review.",
    icon: "Shield",
  },
  {
    id: "grok-always",
    label: "Always approve",
    description: "Allow tools automatically under Grok's native policy. Plans always need review.",
    icon: "ShieldAlert",
    isUnattended: true,
  },
] as const;

type Mode = (typeof permissionModes)[number]["id"];
const flags = (mode: Mode) => ({
  yoloMode: mode === "grok-always",
  autoMode: mode === "grok-auto",
});
const openParams = z.object({ cwd: z.string(), mcpServers: z.array(z.unknown()) }).passthrough();
const sessionParams = z.object({ sessionId: z.string() });
const modeParams = sessionParams.extend({
  modeId: z.enum(["grok-ask", "grok-auto", "grok-always"]),
});
const object = z.record(z.string(), z.unknown());

// The public SDK keeps selection/state; these hooks supply native composer presentation.
export const permissionModePresentation: AcpTransformer = {
  discover: (catalog) => ({ ...catalog, modes: permissionModes }),
  config: (state) => ({ ...state, modes: permissionModes }),
};

/** Supply Grok's missing ACP permission catalog using its acknowledged session/load flags. */
export function adaptPermissionModes(
  source: AcpStream,
  restoreMode: (cwd: string, sessionId: string) => Promise<Mode> = async () => "grok-ask",
): AcpStream {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const sessions = new Map<string, { params: z.infer<typeof openParams>; mode: Mode }>();
  const opens = new Map<string | number, { params: z.infer<typeof openParams>; mode: Mode }>();
  const changes = new Map<
    string | number,
    { sessionId: string; mode: Mode; timer: ReturnType<typeof setTimeout> }
  >();
  const prompts = new Map<string | number, string>();
  const permissions = new Map<string | number, string>();
  let controller: ReadableStreamDefaultController<AcpStreamMessage>;
  let closed = false;
  let closing: Promise<void> | undefined;
  const stop = () => {
    closed = true;
    for (const change of changes.values()) clearTimeout(change.timer);
    return (closing ??= (async () => {
      await reader.cancel();
      await writer.close();
    })());
  };
  const nativeWrite = async (message: AcpStreamMessage) => {
    try {
      await writer.write(message);
    } catch (error) {
      if (!closed) controller.error(error);
      await stop().catch(() => {});
      throw error;
    }
  };
  const resetAsk = (sessionId: string) =>
    nativeWrite({
      jsonrpc: "2.0",
      method: "_x.ai/yolo_mode_changed",
      params: { sessionId, yolo_mode: false, auto_mode: false, permission_mode: "ask" },
    });
  const busy = (sessionId: string) =>
    [...prompts.values(), ...permissions.values()].includes(sessionId) ||
    [...changes.values()].some((change) => change.sessionId === sessionId);
  const reject = (id: string | number | null, message: string) =>
    controller.enqueue({ jsonrpc: "2.0", id, error: { code: -32602, message } });

  return {
    readable: new ReadableStream({
      start(output) {
        controller = output;
        void (async () => {
          try {
            while (!closed) {
              const next = await reader.read();
              if (closed) return;
              if (next.done) {
                await stop();
                output.close();
                return;
              }
              let message = next.value;
              if ("method" in message) {
                const session = sessionParams.safeParse(message.params);
                // A resident load replays core and vendor history before its ACK.
                // Preserve requests and other sessions while keeping the live timeline intact.
                if (
                  !("id" in message) &&
                  session.success &&
                  [...changes.values()].some(
                    (change) => change.sessionId === session.data.sessionId,
                  ) &&
                  (message.method === "session/update" ||
                    (message.method.startsWith("_x.ai/") &&
                      z
                        .object({ update: z.object({ sessionUpdate: z.string() }) })
                        .safeParse(message.params).success))
                )
                  continue;
                if (
                  message.method === "session/update" &&
                  z
                    .object({
                      update: z.object({ sessionUpdate: z.literal("current_mode_update") }),
                    })
                    .safeParse(message.params).success
                )
                  continue;
                if (
                  message.method === "session/request_permission" &&
                  "id" in message &&
                  message.id !== null &&
                  session.success
                )
                  permissions.set(message.id, session.data.sessionId);
              } else if (message.id !== null) {
                const id = message.id;
                prompts.delete(id);
                const change = changes.get(message.id);
                if (change) {
                  clearTimeout(change.timer);
                  changes.delete(message.id);
                  if ("error" in message)
                    throw new Error(
                      "Grok could not confirm approval mode; reconnect before continuing.",
                    );
                  if ("result" in message) {
                    object.parse(message.result);
                    const session = sessions.get(change.sessionId);
                    if (!session) throw new Error("Grok permission session disappeared");
                    session.mode = change.mode;
                    message = { jsonrpc: "2.0", id: message.id, result: {} };
                  }
                }
                const opening = opens.get(id);
                if (opening) {
                  opens.delete(id);
                  if ("result" in message) {
                    const { params, mode } = opening;
                    const result = object.parse(message.result);
                    const sessionId = z.string().parse(result.sessionId ?? params.sessionId);
                    sessions.set(sessionId, { params, mode });
                    message = {
                      ...message,
                      result: {
                        ...result,
                        modes: {
                          currentModeId: mode,
                          availableModes: permissionModes.map(({ id, label, description }) => ({
                            id,
                            name: label,
                            description,
                          })),
                        },
                      },
                    };
                  }
                }
              }
              output.enqueue(message);
            }
          } catch (error) {
            if (!closed) output.error(error);
            await stop().catch(() => {});
          }
        })();
      },
      cancel: stop,
    }),
    writable: new WritableStream({
      async write(message) {
        if (closed) throw new Error("Grok permission transport is closed");
        if ("method" in message && "id" in message && message.id !== null) {
          if (message.method === "session/new" || message.method === "session/load") {
            const params = openParams.parse(message.params);
            let mode: Mode = "grok-ask";
            if (message.method === "session/load") {
              const { sessionId } = sessionParams.parse(params);
              mode = await restoreMode(params.cwd, sessionId);
              if (closed) throw new Error("Grok permission transport is closed");
              if (mode === "grok-ask") await resetAsk(sessionId);
            }
            opens.set(message.id, { params, mode });
            message = {
              ...message,
              params: {
                ...params,
                _meta: { ...object.parse(params._meta ?? {}), ...flags(mode) },
              },
            };
          } else if (message.method === "session/set_mode") {
            const parsed = modeParams.safeParse(message.params);
            const session = parsed.success ? sessions.get(parsed.data.sessionId) : undefined;
            if (!parsed.success || !session) {
              reject(message.id, "Unknown Grok approval mode or session");
              return;
            }
            const { sessionId, modeId } = parsed.data;
            if ([...changes.values()].some((change) => change.sessionId === sessionId)) {
              reject(message.id, "Wait for the approval mode change to finish.");
              return;
            }
            if (session.mode === modeId) {
              controller.enqueue({ jsonrpc: "2.0", id: message.id, result: {} });
              return;
            }
            if (busy(sessionId)) {
              reject(message.id, "Finish or stop the current turn before switching approval mode.");
              return;
            }
            const timer = setTimeout(() => {
              controller.error(
                new Error("Grok approval mode change timed out; reconnect before continuing."),
              );
              void stop().catch(() => {});
            }, 30_000);
            changes.set(message.id, { sessionId, mode: modeId, timer });
            // Grok 1.0.97 ignores autoMode:false on load. Its native session-scoped
            // notification clears Auto, followed by a load round trip before exposing Ask.
            if (modeId === "grok-ask") await resetAsk(sessionId);
            // Retain only load inputs. Session creation metadata can contain one-shot instructions.
            message = {
              ...message,
              method: "session/load",
              params: {
                sessionId,
                cwd: session.params.cwd,
                mcpServers: session.params.mcpServers,
                _meta: flags(modeId),
              },
            };
          } else if (message.method === "session/prompt") {
            const { sessionId } = sessionParams.parse(message.params);
            if ([...changes.values()].some((change) => change.sessionId === sessionId)) {
              reject(message.id, "Wait for the approval mode change to finish.");
              return;
            }
            prompts.set(message.id, sessionId);
          }
        } else if (!("method" in message) && message.id !== null) {
          permissions.delete(message.id);
        }
        await nativeWrite(message);
      },
      close: stop,
      abort: stop,
    }),
  };
}
