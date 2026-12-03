import { describe, expect, it } from "vitest";
import {
  runAcpProvider,
  type AcpStreamMessage,
  type AcpToolCallSnapshot,
} from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { resultText } from "../shared/result-text.js";
import { toolPresentation } from "./tool-presentation.js";

const snapshot = (overrides: Partial<AcpToolCallSnapshot> = {}): AcpToolCallSnapshot => ({
  id: "call-id",
  name: "agent_browser__agent_browser_close",
  title: "agent_browser__agent_browser_close",
  status: "in_progress",
  input: { variant: "UseTool", tool_name: "agent_browser__agent_browser_close" },
  output: null,
  locations: [],
  ...overrides,
});
const context = { sessionId: "session", mcpServerNames: ["agent_browser"] };

describe("MCP tool presentation", () => {
  it("uses the longest configured server prefix and preserves native call identity", () => {
    const tool = snapshot({
      name: "agent_browser__agent_browser_close",
      input: { variant: "UseTool", tool_name: "agent_browser__agent_browser_close" },
    });
    const result = toolPresentation.toolCall!(tool, {
      ...context,
      mcpServerNames: ["agent", "agent_browser"],
    });
    expect(result).toMatchObject({
      id: "call-id",
      name: "MCP agent browser: agent browser close",
      title: "MCP agent browser: agent browser close",
      status: "in_progress",
      detail: {
        type: "plain_text",
        icon: "wrench",
        text: "",
      },
    });
  });

  it("uses authoritative MCP output and preserves markup text", () => {
    const result = toolPresentation.toolCall!(
      snapshot({
        name: "unrelated_native_name",
        title: "unrelated title",
        input: { variant: "UseTool", tool_name: "other__wrong_tool" },
        output: {
          type: "MCP",
          server_name: "agent_browser",
          tool_name: "agent_browser_close",
          output: { type: "plain_text", icon: "wrench", text: "## Done\n\n`closed`" },
        },
      }),
      context,
    );
    expect(result.detail).toEqual({
      type: "plain_text",
      icon: "wrench",
      text: "## Done\n\n`closed`",
    });
  });

  it("supports Grok-owned MCP servers and leaves malformed envelopes unchanged", () => {
    const tool = snapshot();
    expect(toolPresentation.toolCall!(tool, { sessionId: "session" })).toMatchObject({
      name: "MCP agent browser: agent browser close",
      detail: { type: "plain_text" },
    });
    const malformed = snapshot({ input: { variant: "UseTool", tool_name: "agent_browser__" } });
    expect(toolPresentation.toolCall!(malformed, context)).toBe(malformed);
    const ordinary = snapshot({ input: { tool_name: "agent_browser__agent_browser_close" } });
    expect(toolPresentation.toolCall!(ordinary, context)).toBe(ordinary);
    const grokOwned = snapshot({
      output: {
        type: "MCP",
        server_name: "other",
        tool_name: "tool",
        output: "Readable",
      },
    });
    expect(toolPresentation.toolCall!(grokOwned, context)).toMatchObject({
      name: "MCP other: tool",
      detail: { type: "plain_text", text: "Readable" },
    });
  });

  it.each(["spawn_subagent", "get_command_or_subagent_output", "todo_write"])(
    "protects %s across updates",
    (name) => {
      const original = snapshot({ name, title: name });
      expect(toolPresentation.toolCall!(original, context)).toBe(original);
      const protectedUpdate = snapshot();
      expect(toolPresentation.toolCall!(protectedUpdate, { ...context, previous: original })).toBe(
        protectedUpdate,
      );
    },
  );

  it("formats known envelopes, plain wrench wrappers, and generic structured output", () => {
    expect(
      resultText({ OkayOutput: JSON.stringify({ content: [{ type: "text", text: "**ok**" }] }) }),
    ).toBe("**ok**");
    expect(resultText({ type: "plain_text", icon: "wrench", text: "plain\ntext" })).toBe(
      "plain\ntext",
    );
    expect(resultText({ count: 2, matches: ["a", "b"] })).toBe(
      '{\n  "count": 2,\n  "matches": [\n    "a",\n    "b"\n  ]\n}',
    );
    expect(resultText("ordinary\ntext")).toBe("ordinary\ntext");
    expect(resultText({ content: [{ type: "resource_link", uri: "file:///result" }] })).toContain(
      "file:///result",
    );
  });

  it("transforms failed calls into readable public ACP errors and tracks updates", async () => {
    const updates = [
      {
        sessionUpdate: "tool_call" as const,
        toolCallId: "native-failure",
        title: "agent_browser__agent_browser_close",
        kind: "other",
        status: "in_progress" as const,
        rawInput: { variant: "UseTool", tool_name: "agent_browser__agent_browser_close" },
      },
      {
        sessionUpdate: "tool_call_update" as const,
        toolCallId: "native-failure",
        status: "in_progress" as const,
        rawOutput: {
          type: "MCP",
          server_name: "agent_browser",
          tool_name: "agent_browser_close",
          output: null,
        },
      },
      {
        sessionUpdate: "tool_call_update" as const,
        toolCallId: "native-failure",
        status: "failed" as const,
        rawOutput: {
          type: "MCP",
          server_name: "agent_browser",
          tool_name: "agent_browser_close",
          output: { ErrOutput: { message: "Connection refused" } },
        },
      },
    ];
    let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
    const provider = runAcpProvider({
      id: "tool-test",
      label: "Tool test",
      transformers: [toolPresentation],
      connector: () => ({
        readable: new ReadableStream<AcpStreamMessage>({
          start(controller) {
            incoming = controller;
          },
        }),
        writable: new WritableStream<AcpStreamMessage>({
          write(message) {
            if (!("method" in message) || !("id" in message)) return;
            if (message.method === "session/prompt")
              for (const update of updates)
                incoming.enqueue({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId: "native", update },
                });
            incoming.enqueue({
              jsonrpc: "2.0",
              id: message.id,
              result:
                message.method === "initialize"
                  ? { protocolVersion: 1, agentCapabilities: {} }
                  : message.method === "session/prompt"
                    ? { stopReason: "end_turn" }
                    : { sessionId: "native" },
            });
          },
        }),
      }),
    });
    const connection = await provider.connect({ versions: [1], capabilities: ["prompt.message"] });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "boundary",
        history: "skip",
        config: {
          cwd: "/workspace",
          env: {},
          mcpServers: {},
          settings: {},
          persist: false,
        },
      });
      await expect.poll(() => events.some((event) => event.type === "session.opened")).toBe(true);
      await connection.send({
        type: "session.prompt",
        sessionId: "boundary",
        prompt: {
          clientMessageId: "prompt",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "run" }] },
        },
      });
      await expect
        .poll(
          () =>
            events.filter(
              (event) => event.type === "timeline.item" && event.item.type === "tool_call",
            ).length,
        )
        .toBe(3);
      const rows = events.flatMap((event) =>
        event.type === "timeline.item" && event.item.type === "tool_call" ? [event.item] : [],
      );
      expect(rows.map((row) => [row.id, row.callId])).toEqual([
        ["native-failure", "native-failure"],
        ["native-failure", "native-failure"],
        ["native-failure", "native-failure"],
      ]);
      expect(rows.map((row) => row.detail)).toEqual([
        {
          type: "plain_text",
          icon: "wrench",
          text: "",
        },
        {
          type: "plain_text",
          icon: "wrench",
          text: "",
        },
        {
          type: "plain_text",
          icon: "wrench",
          text: "Connection refused",
        },
      ]);
      expect(rows.at(-1)).toMatchObject({
        name: "MCP agent browser: agent browser close",
        status: "failed",
        error: { message: "Connection refused" },
      });
    } finally {
      await connection.close();
    }
  });
});
