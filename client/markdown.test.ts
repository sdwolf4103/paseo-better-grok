import { describe, expect, it } from "vitest";
import { hostMarkdown, markdownLink, markdownText, markdownTokens } from "./markdown-model.js";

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
