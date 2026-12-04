import { describe, expect, it, vi } from "vitest";

const { copyText, toast } = vi.hoisted(() => ({
  copyText: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("react-native", () => ({
  Linking: { openURL: vi.fn() },
  Platform: { OS: "ios" },
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  processColor: () => 0,
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Markdown: "Markdown",
  copyText,
  useToast: () => toast,
}));
import { GrokMarkdown, GrokMessage } from "./markdown.js";
import { hostMarkdown, markdownLink, markdownText, markdownTokens } from "./markdown-model.js";

const theme = {
  colors: {
    foreground: "#000000",
    foregroundMuted: "#666666",
    border: "#cccccc",
  },
} as never;
const findTestId = (element: unknown, testID: string): Record<string, unknown> | undefined => {
  if (!element || typeof element !== "object") return undefined;
  const node = element as { props?: Record<string, unknown> };
  if (node.props?.testID === testID) return node.props;
  const children = node.props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findTestId(child, testID);
    if (found) return found;
  }
};

describe("cross-platform Grok Markdown", () => {
  it("parses headings, nested emphasis, code, entities and reference links", () => {
    const tokens = markdownTokens(
      "# **Heading** &amp; text\n\nA `&amp; <tag>` [reference][r] and \\*escaped\\*.\n\n[r]: https://example.com",
    );
    const heading = tokens[0];
    expect(heading).toMatchObject({
      type: "heading",
      depth: 1,
      tokens: [expect.objectContaining({ type: "strong" }), expect.anything()],
    });
    const paragraph = tokens.find((token) => token.type === "paragraph");
    expect(paragraph).toMatchObject({
      tokens: expect.arrayContaining([
        expect.objectContaining({ type: "codespan", text: "&amp; <tag>" }),
        expect.objectContaining({ type: "link", href: "https://example.com" }),
      ]),
    });
    expect(markdownText("&amp; &#x1f600; &lt;script&gt;")).toBe("& 😀 <script>");
  });
  it("retains GFM task lists, nested lists, and incomplete streaming input", () => {
    expect(markdownTokens("- [x] **done**\n- [ ] pending\n  - `nested`\n")[0]).toMatchObject({
      type: "list",
      items: [
        expect.objectContaining({ task: true, checked: true }),
        expect.objectContaining({ task: true, checked: false }),
      ],
    });
    for (const source of [
      "",
      "# ",
      "Text `partial",
      "**partial",
      "[partial](https://",
      "```ts\nconst x =",
    ])
      expect(() => markdownTokens(source)).not.toThrow();
  });
  it("keeps rich tables, images, fenced code, math and HTML with the host renderer", () => {
    for (const source of [
      "|a|b|\n|-|-|\n|1|2|",
      "![alt](https://example.com/x.png)",
      "```js\nconst x = 1;\n```",
      "$x^2$",
      "<details>hello</details>",
      "> ![nested](https://example.com/x.png)",
      "- $nested$",
    ]) {
      const token = markdownTokens(source)[0];
      expect(hostMarkdown(token), source).toBe(true);
    }
    for (const source of [
      "## Heading",
      "Read `$HOME` and `\\(literal)`",
      "- **bold** `code`",
      "> regular quote",
      "Text with [link](https://example.com)",
    ])
      expect(hostMarkdown(markdownTokens(source)[0]), source).toBe(false);
  });
  it("keeps copy action on reply renderer only and uses compact touch sizing with retry feedback", async () => {
    const markdown = GrokMarkdown({ text: "Activity detail", theme });
    expect(findTestId(markdown, "grok-copy-reply")).toBeUndefined();

    const reply = GrokMessage({
      item: {
        type: "plugin",
        kind: "message",
        version: 1,
        data: { text: "# Answer\n\n**raw Markdown**", elapsed: "5.0s" },
      },
      theme,
      layout: { compact: true, platform: "ios" },
      agentId: "agent",
      host: { id: "host", label: "Host" },
    });
    expect(findTestId(reply, "grok-reply-elapsed")).toMatchObject({
      accessibilityLabel: "Elapsed 5.0s",
      children: "5.0s",
    });
    const button = findTestId(reply, "grok-copy-reply")!;
    expect(button).toMatchObject({
      accessibilityRole: "button",
      accessibilityLabel: "Copy reply Markdown",
      style: expect.objectContaining({ minHeight: 44, minWidth: 44 }),
    });
    copyText.mockRejectedValueOnce(new Error("denied")).mockResolvedValueOnce(undefined);
    await (button.onPress as () => void)();
    expect(copyText).toHaveBeenNthCalledWith(1, "# Answer\n\n**raw Markdown**");
    expect(toast.error).toHaveBeenCalledWith("Unable to copy reply Markdown. Try again.");
    await (button.onPress as () => void)();
    expect(copyText).toHaveBeenCalledTimes(2);
    expect(toast.show).toHaveBeenCalledWith("Reply Markdown copied.", { variant: "success" });
  });

  it("only activates safe HTTP(S) and email links", () => {
    for (const value of [
      "javascript:alert(1)",
      "java&#x73;cript:alert(1)",
      "data:text/html,hello",
      "file:///etc/passwd",
      "https://ex\nample.com",
      "//example.com",
    ])
      expect(markdownLink(value)).toBeUndefined();
    for (const value of [
      "https://example.com",
      "http://127.0.0.1:58820",
      "mailto:hello@example.com",
    ])
      expect(markdownLink(value)).toBe(value);
  });
});
