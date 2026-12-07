import { describe, expect, it, vi } from "vitest";

const { copyText, toast, platform, openURL } = vi.hoisted(() => ({
  copyText: vi.fn(),
  toast: { show: vi.fn(), error: vi.fn() },
  platform: { OS: "ios" },
  openURL: vi.fn(),
}));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("react-native", () => ({
  Linking: { openURL },
  Platform: platform,
  Pressable: "Pressable",
  Text: "Text",
  View: "View",
  processColor: (value: string) => (value === "#000000" ? 0x000000 : 0xffffff),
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
  it("uses theme colors for native full and compact headings, code and links", () => {
    for (const platformName of ["ios", "android"]) {
      platform.OS = platformName;
      for (const foreground of ["#000000", "#ffffff"]) {
        const dark = foreground === "#ffffff";
        const expectedHeading = dark ? "#b294e8" : "#7652a3";
        const expectedCode = dark ? "#6bb6c9" : "#176c80";
        for (const compact of [false, true]) {
          const tree = GrokMarkdown({
            text: "# Heading\n\n`code` [link](https://example.com)",
            theme: { colors: { ...theme.colors, foreground } } as never,
            compact,
          });
          expect(findTestId(tree, "grok-markdown-heading")?.style).toMatchObject({
            color: expectedHeading,
          });
          expect(findTestId(tree, "grok-markdown-code")?.style).toMatchObject({
            color: expectedCode,
          });
          const link = (function findLink(node: unknown): Record<string, unknown> | undefined {
            if (!node || typeof node !== "object") return undefined;
            const props = (node as { props?: Record<string, unknown> }).props;
            if (props?.accessibilityRole === "link") return props;
            const children = props?.children;
            for (const child of Array.isArray(children) ? children : [children]) {
              const found = findLink(child);
              if (found) return found;
            }
          })(tree)!;
          expect(link.style).toMatchObject({
            color: dark ? "#93b4ff" : "#2459b8",
            textDecorationLine: "underline",
            textDecorationStyle: "dashed",
          });
          expect(link.href).toBeUndefined();
          expect(link.onPress).toBeTypeOf("function");
        }
      }
    }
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
      accessibilityLabel: "Copy this message as Markdown",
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

const regressionTheme = (foreground = "#000000") =>
  ({ colors: { foreground, border: "#cccccc" } }) as never;
function find(
  node: unknown,
  predicate: (props: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (!node || typeof node !== "object") return;
  const props = (node as { props?: Record<string, unknown> }).props;
  if (props && predicate(props)) return props;
  const children = props?.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const result = find(child, predicate);
    if (result) return result;
  }
}

describe("newer native full-message Markdown regression", () => {
  it("preserves web host full rendering and custom compact routing", () => {
    platform.OS = "web";
    const full = GrokMarkdown({ text: "# Full text", theme: regressionTheme() });
    expect(find(full, (props) => props.children === "# Full text" && !props.testID)).toBeDefined();
    platform.OS = "ios";
    const compact = GrokMarkdown({ text: "# Compact", theme: regressionTheme(), compact: true });
    expect(find(compact, (props) => props.testID === "grok-compact-markdown")).toBeDefined();
    expect(find(compact, (props) => props.testID === "grok-markdown-heading")?.style).toMatchObject(
      { color: "#7652a3" },
    );
  });

  it("renders native full headings, inline code and safe links with theme colors", () => {
    for (const platformName of ["ios", "android"]) {
      platform.OS = platformName;
      for (const foreground of ["#000000", "#ffffff"]) {
        const dark = foreground === "#ffffff";
        const headingColor = dark ? "#b294e8" : "#7652a3";
        const codeColor = dark ? "#6bb6c9" : "#176c80";
        const full = GrokMarkdown({
          text: "# Heading\n\n`code` [link](https://example.com)",
          theme: regressionTheme(foreground),
        });
        expect(
          find(full, (props) => props.testID === "grok-markdown-heading")?.style,
        ).toMatchObject({ color: headingColor });
        expect(find(full, (props) => props.testID === "grok-markdown-code")?.style).toMatchObject({
          color: codeColor,
        });
        const link = find(full, (props) => props.accessibilityRole === "link");
        expect(link?.style).toMatchObject({
          color: dark ? "#93b4ff" : "#2459b8",
          textDecorationLine: "underline",
          textDecorationStyle: "dashed",
        });
        expect(link?.onPress).toBeTypeOf("function");
      }
    }
  });

  it("does not duplicate task-list markers in native full, compact and web compact rendering", () => {
    const cases = [
      ["tight", "- [x] done\n- [ ] pending", ["☑", "☐"]],
      ["loose", "- [x] done\n\n- [ ] pending", ["☑", "☐"]],
      ["nested", "- parent\n  - [x] nested done\n\n  - [ ] nested pending", ["•", "☑", "☐"]],
      ["ordered", "3. [x] done\n\n4. [ ] pending", ["☑", "☐"]],
    ] as const;
    for (const platformName of ["ios", "android"]) {
      platform.OS = platformName;
      for (const compact of [false, true]) {
        for (const [name, text, markers] of cases) {
          const tree = GrokMarkdown({ text, theme: regressionTheme(), compact });
          const rendered = JSON.stringify(tree);
          for (const marker of markers)
            expect(rendered.split(marker), `${name}, ${compact}`).toHaveLength(2);
          expect(rendered, `${name}, ${compact}`).not.toContain("[x]");
          expect(rendered, `${name}, ${compact}`).not.toContain("[ ]");
          expect(rendered, `${name}, ${compact}`).toContain("done");
          expect(rendered, `${name}, ${compact}`).toContain("pending");
        }
      }
    }
    platform.OS = "web";
    const compactWeb = GrokMarkdown({ text: cases[1][1], theme: regressionTheme(), compact: true });
    const webText = JSON.stringify(compactWeb);
    expect(webText.split("☑")).toHaveLength(2);
    expect(webText.split("☐")).toHaveLength(2);
    expect(webText).not.toContain("[x]");
    expect(webText).not.toContain("[ ]");
  });

  it("delegates rich content and reference links to host Markdown", () => {
    platform.OS = "ios";
    const full = GrokMarkdown({
      text: "|a|b|\n|-|-|\n|1|2|\n\n![alt](https://example.com/x.png)\n\n```js\nconst x=1\n```\n\n$x^2$\n\n[r]: https://example.com\n\n[reference][r]",
      theme: regressionTheme(),
    });
    const markdown = (function collect(node: unknown, found: unknown[] = []): unknown[] {
      if (!node || typeof node !== "object") return found;
      const props = (node as { props?: Record<string, unknown> }).props;
      if (
        props &&
        Object.prototype.hasOwnProperty.call(props, "children") &&
        (node as { type?: unknown }).type === "Markdown"
      )
        found.push(props.children);
      const children = props?.children;
      for (const child of Array.isArray(children) ? children : [children]) collect(child, found);
      return found;
    })(full);
    expect(markdown.some((text) => typeof text === "string" && text.includes("|a|b|"))).toBe(true);
    expect(markdown.some((text) => typeof text === "string" && text.includes("![alt]"))).toBe(true);
    expect(markdown.some((text) => typeof text === "string" && text.includes("```js"))).toBe(true);
    expect(markdown.some((text) => typeof text === "string" && text.includes("$x^2$"))).toBe(true);
    expect(
      markdown.some(
        (text) => typeof text === "string" && text.includes("[r]: https://example.com"),
      ),
    ).toBe(true);
  });

  it("tolerates incomplete streamed Markdown", () => {
    for (const text of [
      "",
      "# ",
      "Text `partial",
      "**partial",
      "[partial](https://",
      "```ts\nconst x =",
    ]) {
      expect(() => GrokMarkdown({ text, theme: regressionTheme() })).not.toThrow();
    }
  });
});
