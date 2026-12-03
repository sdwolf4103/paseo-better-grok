import type { AcpToolCallSnapshot, AcpTransformer } from "@getpaseo/plugin/server/acp";
import { resultText } from "../shared/result-text.js";

const protectedTools = new Set(["spawn_subagent", "get_command_or_subagent_output", "todo_write"]);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
const protectedIdentity = (tool: AcpToolCallSnapshot) =>
  [tool.name, tool.title].some((value) => value !== undefined && protectedTools.has(value));

function mcpIdentity(
  tool: AcpToolCallSnapshot,
  serverNames: readonly string[] | undefined,
): { server: string; name: string; output: unknown } | undefined {
  const input = record(tool.input);
  const output = record(tool.output);
  const native = output?.type === "MCP" ? output : undefined;
  const servers = serverNames ?? [];

  if (native) {
    if (
      typeof native.server_name === "string" &&
      native.server_name.length > 0 &&
      typeof native.tool_name === "string" &&
      native.tool_name.length > 0
    )
      return { server: native.server_name, name: native.tool_name, output: native.output };
  }

  if (input?.variant !== "UseTool" || typeof input.tool_name !== "string") return;
  const toolName = input.tool_name;
  const server = [...servers]
    .sort((a, b) => b.length - a.length)
    .find((candidate) => toolName.startsWith(`${candidate}__`));
  // Grok can load its own MCP servers outside Paseo's injected server list.
  const separator = toolName.indexOf("__");
  const resolvedServer = server ?? (separator > 0 ? toolName.slice(0, separator) : undefined);
  if (!resolvedServer) return;
  const name = toolName.slice(resolvedServer.length + 2);
  if (!name) return;
  return { server: resolvedServer, name, output: tool.output };
}

/** Present explicit Grok MCP tool envelopes as native Paseo text details. */
export const toolPresentation: AcpTransformer = {
  toolCall(tool, context) {
    if (
      protectedIdentity(tool) ||
      (context.previous !== undefined && protectedIdentity(context.previous))
    )
      return tool;

    const identity = mcpIdentity(tool, context.mcpServerNames);
    if (!identity) return tool;
    const title = `MCP ${identity.server.replaceAll("_", " ")}: ${identity.name.replaceAll("_", " ")}`;
    const raw = identity.output;
    const text = resultText(raw);
    const readable = text || (tool.status === "failed" ? "Tool failed" : "");
    return {
      ...tool,
      name: title,
      title,
      ...(tool.status === "failed" ? { output: { message: readable } } : {}),
      detail: { type: "plain_text", icon: "wrench", text: readable },
    };
  },
};
