import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";

/** Filter only explicitly marked synthetic replay notifications before provenance is reduced. */
export function filterSyntheticNotifications(source: AcpStream): AcpStream {
  return {
    writable: source.writable,
    readable: source.readable.pipeThrough(
      new TransformStream<AcpStreamMessage, AcpStreamMessage>({
        transform(message, controller) {
          if (!isSyntheticNotification(message)) controller.enqueue(message);
        },
      }),
    ),
  };
}

function isSyntheticNotification(message: AcpStreamMessage): boolean {
  if (!("method" in message) || "id" in message || message.method !== "session/update")
    return false;
  const params = message.params;
  if (!params || typeof params !== "object" || !("update" in params)) return false;
  const update = params.update;
  if (!update || typeof update !== "object") return false;
  const updateRecord = update as Record<string, unknown>;
  if (!("_meta" in updateRecord)) return false;
  const meta = updateRecord._meta;
  return (
    updateRecord.sessionUpdate === "user_message_chunk" &&
    !!meta &&
    typeof meta === "object" &&
    "hideFromScrollback" in meta &&
    meta.hideFromScrollback === true &&
    "syntheticPrompt" in meta &&
    meta.syntheticPrompt === true
  );
}
