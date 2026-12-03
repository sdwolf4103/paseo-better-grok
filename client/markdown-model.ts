import { Lexer, type MarkedToken, type Token } from "marked";
import { decodeHTML } from "entities";

// Use a private lexer configuration; other plugins cannot change our grammar.
export function markdownTokens(text: string): MarkedToken[] {
  return Lexer.lex(text, { gfm: true }) as MarkedToken[];
}
export function markdownText(text: string) {
  return decodeHTML(text);
}
export function markdownLink(href: string): string | undefined {
  const value = decodeHTML(href).trim();
  return /^(https?:\/\/|mailto:)/i.test(value) &&
    ![...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    ? value
    : undefined;
}
export function hostMarkdown(token: MarkedToken): boolean {
  // The host owns rich media, HTML, tables, syntax highlighting and math rendering.
  if (["code", "table", "html", "image"].includes(token.type)) return true;
  if (
    (token.type === "text" || token.type === "escape") &&
    (token.raw.includes("$") || token.raw.includes("\\(") || token.raw.includes("\\["))
  )
    return true;
  const children: Token[] =
    "tokens" in token ? (token.tokens ?? []) : token.type === "list" ? token.items : [];
  return children.some((child) => hostMarkdown(child as MarkedToken));
}
