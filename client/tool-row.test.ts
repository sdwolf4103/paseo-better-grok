import { describe, expect, it } from "vitest";
import {
  compactTool,
  hiddenPlanUpdate,
  resultMarkdown,
  subagentTitle,
  type DisplayTool,
} from "../shared/tool-display.js";

const tool = (
  name: string,
  input: unknown,
  output: unknown,
  status: DisplayTool["status"] = "completed",
): DisplayTool => ({ name, status, detail: { type: "unknown", input, output } });

describe("compact Grok tool presentation", () => {
  it("hides only recognized routine plan updates and retains errors and manual approval", () => {
    expect(hiddenPlanUpdate(tool("Updating plan", { variant: "TodoWrite" }, null))).toBe(true);
    expect(hiddenPlanUpdate(tool("Updating plan", { variant: "TodoWrite" }, null, "failed"))).toBe(
      false,
    );
    expect(hiddenPlanUpdate(tool("Updating plan", {}, null))).toBe(false);
    expect(hiddenPlanUpdate(tool("_x.ai/exit_plan_mode", { plan: "Review" }, null))).toBe(false);
  });
  it("omits native task metadata while waiting for an unfinished child", () => {
    expect(
      compactTool(
        tool(
          "[subagent:keeper] Review (01a23b9a)",
          { variant: "TaskOutput" },
          { type: "TaskOutput", Result: { task_id: "private-child", status: "running" } },
        ),
      ),
    ).toEqual({ title: "Subagent: keeper Review", output: "", status: "running" });
  });
  it("renders the screenshot TaskOutput as a role and description with Markdown only", () => {
    const result = compactTool(
      tool(
        "[subagent:keeper] 更新 Thinking 完成方向 (01a23b9a)",
        { variant: "TaskOutput", task_ids: ["native-child"] },
        {
          type: "TaskOutput",
          Result: {
            task_id: "native-child",
            command: "[subagent:keeper] 更新 Thinking 完成方向",
            status: "completed",
            output: "# Result\n\n**Done**",
            exit_code: 0,
          },
        },
      ),
    );
    expect(result).toEqual({
      title: "Subagent: keeper 更新 Thinking 完成方向",
      output: "# Result\n\n**Done**",
      status: "completed",
    });
    expect(JSON.stringify(result)).not.toContain("native-child");
  });
  it("handles initial task waits, missing spawn context, and nested Text output", () => {
    expect(
      compactTool(tool("Get task output", { variant: "TaskOutput" }, null, "running")),
    ).toEqual({ title: "Task output", output: "", status: "running" });
    expect(
      compactTool(
        tool(
          "Get task output",
          {},
          {
            type: "TaskOutput",
            Result: {
              command: "[subagent:explorer] Read docs",
              output: { type: "Text", text: "- Evidence" },
            },
          },
        ),
      )?.output,
    ).toBe("- Evidence");
    expect(subagentTitle("[subagent:keeper] Review (01a23b9a-c7a5-7510-969b-fbeaeb7e4232)")).toBe(
      "Subagent: keeper Review",
    );
  });
  it("unwraps MCP transport and result envelopes without showing tool inputs", () => {
    const input = {
      variant: "UseTool",
      tool_name: "agent_browser__agent_browser_close",
      tool_input: { session: "private-session" },
    };
    expect(compactTool(tool("agent_browser__agent_browser_close", input, null, "running"))).toEqual(
      { title: "MCP agent browser: agent browser close", status: "running", output: "" },
    );
    const result = compactTool(
      tool("agent_browser__agent_browser_close", input, {
        type: "MCP",
        server_name: "agent_browser",
        tool_name: "agent_browser_close",
        output: {
          OkayOutput: JSON.stringify({ data: { closed: true }, error: null, success: true }),
        },
      }),
    );
    expect(result).toEqual({
      title: "MCP agent browser: agent browser close",
      status: "completed",
      output: "- **closed:** true",
    });
    expect(JSON.stringify(result)).not.toContain("private-session");
  });
  it("preserves MCP text blocks, empty results, structured data, and errors", () => {
    expect(resultMarkdown({ content: [{ type: "text", text: "## Evidence\n\n`verified`" }] })).toBe(
      "## Evidence\n\n`verified`",
    );
    expect(resultMarkdown({ success: false, data: null, error: "Connection failed" })).toBe(
      "Connection failed",
    );
    expect(resultMarkdown({ OkayOutput: "" })).toBe("");
    expect(resultMarkdown({ count: 2, matches: ["a", "b"] })).toContain("**count:** 2");
    expect(
      compactTool({
        ...tool("MCP", { variant: "UseTool", tool_name: "browser__close" }, null, "failed"),
        error: { message: "Denied" },
      })?.output,
    ).toBe("Denied");
    expect(
      compactTool(
        tool(
          "MCP",
          { variant: "UseTool", tool_name: "browser__close" },
          { ErrOutput: "Canceled" },
          "canceled",
        ),
      ),
    ).toMatchObject({ status: "canceled", output: "Canceled" });
  });
  it("retains native views for ordinary tools and malformed envelopes", () => {
    for (const t of [
      tool("read_file", { path: "README.md" }, "text"),
      tool("use_tool", { variant: "UseTool", tool_name: "no-server" }, null),
      tool("_x.ai/exit_plan_mode", { plan: "Review" }, null),
    ])
      expect(compactTool(t)).toBeUndefined();
  });
});
