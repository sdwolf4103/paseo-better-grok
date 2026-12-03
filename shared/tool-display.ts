import { z } from "zod";

export const toolRowSchema = z.object({
  title: z.string(),
  output: z.string(),
  status: z.enum(["running", "completed", "failed", "canceled"]),
});
export type ToolRow = z.infer<typeof toolRowSchema>;
export type DisplayTool = {
  name: string;
  status: ToolRow["status"];
  error?: unknown;
  detail: { type: string; input?: unknown; output?: unknown; text?: string };
};
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const label = (value: string) => value.replaceAll("_", " ");

/** Strip Grok's transport envelopes while keeping the actual result readable. */
export function resultMarkdown(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") {
    try {
      return resultMarkdown(JSON.parse(value));
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map(resultMarkdown).filter(Boolean).join("\n\n");
  const object = record(value);
  if (!object) return String(value);
  if (object.type === "Text" && typeof object.text === "string") return object.text;
  if (typeof object.message === "string" && Object.keys(object).length === 1) return object.message;
  if ("OkayOutput" in object) return resultMarkdown(object.OkayOutput);
  if ("ErrOutput" in object) return resultMarkdown(object.ErrOutput);
  if (Array.isArray(object.content)) {
    const blocks = object.content.map((block) => {
      const content = record(block);
      return content?.type === "text" ? resultMarkdown(content.text) : resultMarkdown(block);
    });
    return blocks.filter(Boolean).join("\n\n");
  }
  if (typeof object.success === "boolean" && "data" in object && "error" in object)
    return resultMarkdown(object.success ? object.data : (object.error ?? object.data));
  return Object.entries(object)
    .map(
      ([key, content]) =>
        `- **${label(key)}:** ${resultMarkdown(content).replaceAll("\n", "\n  ")}`,
    )
    .join("\n");
}

export function subagentTitle(title: string): string | undefined {
  const match = /^\[subagent(?::([^\]]+))?\]\s*(.*)$/.exec(title);
  if (!match) return;
  const description = match[2].replace(/\s+\([0-9a-f]{8}(?:-[0-9a-f-]+)?\)$/, "");
  return `Subagent:${match[1] ? ` ${match[1]}` : ""}${description ? ` ${description}` : ""}`;
}

export function hiddenPlanUpdate(tool: DisplayTool): boolean {
  return (
    tool.status !== "failed" &&
    tool.status !== "canceled" &&
    tool.detail.type === "unknown" &&
    record(tool.detail.input)?.variant === "TodoWrite"
  );
}

/** Recognize Grok envelopes so other providers' generic tools retain their native view. */
export function compactTool(tool: DisplayTool): ToolRow | undefined {
  if (tool.detail.type !== "unknown") return;
  const input = record(tool.detail.input);
  const output = record(tool.detail.output);
  const task = output?.type === "TaskOutput" ? record(output.Result) : undefined;
  const childTitle =
    subagentTitle(tool.name) ??
    (typeof task?.command === "string" ? subagentTitle(task.command) : undefined);
  if ((childTitle && output?.type === "TaskOutput") || input?.variant === "TaskOutput")
    return {
      title: childTitle ?? "Task output",
      status: tool.status === "completed" && task?.status === "running" ? "running" : tool.status,
      output: resultMarkdown(
        tool.error ?? (task ? (task.output ?? task.error) : tool.detail.output),
      ),
    };
  const nativeMcp =
    output?.type === "MCP" &&
    typeof output.server_name === "string" &&
    typeof output.tool_name === "string"
      ? output
      : undefined;
  const fullName =
    input?.variant === "UseTool" && typeof input.tool_name === "string"
      ? input.tool_name
      : nativeMcp && typeof nativeMcp.tool_name === "string"
        ? `${nativeMcp.server_name}__${nativeMcp.tool_name}`
        : undefined;
  if (!fullName) return;
  const separator = fullName.indexOf("__");
  if (separator < 1 || separator === fullName.length - 2) return;
  const server = fullName.slice(0, separator);
  const name = fullName.slice(separator + 2);
  return {
    title: `MCP ${label(server)}: ${label(name)}`,
    status: tool.status,
    output: resultMarkdown(tool.error ?? (nativeMcp ? nativeMcp.output : tool.detail.output)),
  };
}
