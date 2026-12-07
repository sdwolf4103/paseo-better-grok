import { createElement } from "react";
import { Platform, processColor } from "react-native";
import type { PluginHostProps } from "@getpaseo/plugin/client";

export function GrokMarkdownStyle({ theme }: Pick<PluginHostProps, "theme">) {
  if (Platform.OS !== "web") return null;
  const foreground = processColor(theme.colors.foreground);
  const dark =
    typeof foreground === "number" &&
    ((foreground >>> 16) & 255) * 299 +
      ((foreground >>> 8) & 255) * 587 +
      (foreground & 255) * 114 >
      128_000;
  const heading = dark ? "#b294e8" : "#7652a3";
  const code = dark ? "#6bb6c9" : "#176c80";
  const link = dark ? "#93b4ff" : "#2459b8";
  // Public Markdown has no theme props; keep web overrides inside plugin-owned output.
  return createElement(
    "style",
    null,
    `
[data-testid="grok-markdown"] :is(p, ul, ol, blockquote, table) {
  line-height: 1.5 !important;
  overflow-wrap: break-word;
}
[data-testid="grok-markdown"] :is(h1, h2, h3, h4, h5, h6),
[data-testid="grok-markdown-heading"] {
  color: ${heading} !important;
  line-height: 1.4 !important;
  overflow-wrap: break-word;
}
[data-testid="grok-markdown"] :not(pre) > code,
[data-testid="grok-markdown-code"] {
  color: ${code} !important;
  background-color: transparent !important;
  overflow-wrap: anywhere;
}
[data-testid="grok-markdown"] a,
[data-testid="grok-compact-markdown"] a,
[data-testid="grok-markdown-link"] {
  color: ${link} !important;
  text-decoration-line: underline !important;
  text-decoration-style: dashed !important;
  text-decoration-thickness: 1px;
  text-underline-offset: 0.18em;
}
[data-testid="grok-markdown"] a[href] code,
[data-testid="grok-compact-markdown"] a[href] code,
[data-testid="grok-markdown-link"] [data-testid="grok-markdown-code"] {
  color: inherit !important;
}
[data-testid="grok-compact-markdown"] :is(p, ul, ol, blockquote, table) {
  font-size: 0.8125rem !important;
}
[data-testid="grok-compact-markdown"] :is(h1, h2, h3, h4, h5, h6) {
  font-size: 0.8125rem !important;
}
[data-testid="grok-compact-markdown"] h1 { font-size: 1rem !important; }
[data-testid="grok-compact-markdown"] h2 { font-size: 0.9375rem !important; }
[data-testid="grok-compact-markdown"] h3 { font-size: 0.875rem !important; }
[data-testid="grok-compact-markdown"] code {
  font-size: 0.75rem !important;
  line-height: 1.5 !important;
}
@media (forced-colors: active) {
  [data-testid="grok-markdown"] :is(h1, h2, h3, h4, h5, h6, code),
  [data-testid="grok-markdown-heading"], [data-testid="grok-markdown-code"] { color: CanvasText !important; }
  [data-testid="grok-markdown"] a,
  [data-testid="grok-compact-markdown"] a,
  [data-testid="grok-markdown-link"] { color: LinkText !important; }
}
`,
  );
}

export function GrokToolRowStyle() {
  if (Platform.OS !== "web") return null;
  return createElement(
    "style",
    null,
    `[data-testid="grok-inline-tool-row"] [data-testid="grok-inline-tool-text"] {
      font-size: 0.875rem !important;
      line-height: 1.5 !important;
    }`,
  );
}

export function markdownLinkProps(href: string) {
  return Platform.OS === "web" ? { href, target: "_blank", rel: "noopener noreferrer" } : {};
}
