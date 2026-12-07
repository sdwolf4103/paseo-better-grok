import { useMemo, type ReactNode } from "react";
import {
  Linking,
  Platform,
  Pressable,
  Text,
  View,
  processColor,
  type TextStyle,
} from "react-native";
import type { PluginHostProps, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown, copyText, useToast } from "@getpaseo/plugin/client/ui";
import type { MarkedToken, Token } from "marked";
import { z } from "zod";
import { markdownLinkProps, GrokMarkdownStyle } from "./web.js";
import { hostMarkdown, markdownLink, markdownText, markdownTokens } from "./markdown-model.js";

export const messageSchema = z.object({ text: z.string(), elapsed: z.string().optional() });

export function GrokMarkdown({
  text,
  theme,
  compact = false,
}: Pick<PluginHostProps, "theme"> & { text: string; compact?: boolean }) {
  const hostFullMessage = !compact && Platform.OS === "web";
  const tokens = useMemo(
    () => (hostFullMessage ? [] : markdownTokens(text)),
    [hostFullMessage, text],
  );
  const toast = useToast();
  if (hostFullMessage)
    return (
      <View testID="grok-markdown" style={{ minWidth: 0 }}>
        <GrokMarkdownStyle theme={theme} />
        <Markdown>{text}</Markdown>
      </View>
    );
  const references = tokens
    .filter((token) => token.type === "def")
    .map((token) => token.raw)
    .join("\n");
  const rich = (token: MarkedToken, key: number) => (
    <Markdown key={key}>{`${token.raw}\n\n${references}`}</Markdown>
  );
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
  const body: TextStyle = {
    color: theme.colors.foreground,
    fontSize: compact ? 13 : 14,
    lineHeight: compact ? 20 : 21,
  };
  const inline = (items: Token[]): ReactNode[] =>
    items.map((item, index) => {
      const token = item as MarkedToken;
      switch (token.type) {
        case "codespan":
          return (
            <Text
              key={index}
              testID="grok-markdown-code"
              style={{ color: code, fontFamily: "monospace" }}
            >
              {token.text}
            </Text>
          );
        case "strong":
          return (
            <Text key={index} style={{ fontWeight: "700" }}>
              {inline(token.tokens)}
            </Text>
          );
        case "em":
          return (
            <Text key={index} style={{ fontStyle: "italic" }}>
              {inline(token.tokens)}
            </Text>
          );
        case "del":
          return (
            <Text key={index} style={{ textDecorationLine: "line-through" }}>
              {inline(token.tokens)}
            </Text>
          );
        case "br":
          return "\n";
        case "link": {
          const href = markdownLink(token.href);
          return (
            <Text
              key={index}
              testID={href ? "grok-markdown-link" : undefined}
              accessibilityRole={href ? "link" : undefined}
              {...(href ? markdownLinkProps(href) : {})}
              style={
                href
                  ? { color: link, textDecorationLine: "underline", textDecorationStyle: "dashed" }
                  : undefined
              }
              onPress={
                href && Platform.OS !== "web"
                  ? () => {
                      void Linking.openURL(href).catch(() =>
                        toast.error("Unable to open this link."),
                      );
                    }
                  : undefined
              }
            >
              {token.autolink ? token.text : inline(token.tokens)}
            </Text>
          );
        }
        case "checkbox":
          return null;
        case "text":
          return token.tokens ? (
            <Text key={index}>{inline(token.tokens)}</Text>
          ) : (
            markdownText(token.text).replace(/\n/g, " ")
          );
        case "escape":
          return token.text;
        default:
          return token.raw;
      }
    });
  const blocks = (items: Token[]): ReactNode[] =>
    items.map((item, index) => {
      const token = item as MarkedToken;
      if (token.type === "space" || token.type === "def" || token.type === "checkbox") return null;
      if (hostMarkdown(token)) return rich(token, index);
      switch (token.type) {
        case "heading": {
          const size = compact
            ? [16, 15, 14, 13, 13, 13][token.depth - 1]
            : [22, 20, 18, 16, 14, 14][token.depth - 1];
          return (
            <Text
              key={index}
              selectable
              testID="grok-markdown-heading"
              accessibilityRole="header"
              style={{
                ...body,
                color: heading,
                fontSize: size,
                lineHeight: size * 1.4,
                fontWeight: "600",
              }}
            >
              {inline(token.tokens)}
            </Text>
          );
        }
        case "paragraph":
        case "text":
          return (
            <Text key={index} selectable style={body}>
              {token.tokens ? inline(token.tokens) : markdownText(token.text)}
            </Text>
          );
        case "blockquote":
          return (
            <View
              key={index}
              style={{
                borderLeftWidth: 2,
                borderColor: theme.colors.border,
                paddingLeft: 12,
                gap: 8,
              }}
            >
              {blocks(token.tokens)}
            </View>
          );
        case "list":
          return (
            <View key={index} style={{ gap: token.loose ? 8 : 4 }}>
              {token.items.map((entry, position) => (
                <View key={position} style={{ flexDirection: "row", gap: 8 }}>
                  <Text
                    style={body}
                    accessibilityLabel={
                      entry.task ? (entry.checked ? "Completed" : "Pending") : undefined
                    }
                  >
                    {entry.task
                      ? entry.checked
                        ? "☑"
                        : "☐"
                      : token.ordered
                        ? `${Number(token.start) + position}.`
                        : "•"}
                  </Text>
                  <View style={{ flex: 1, minWidth: 0, gap: 4 }}>{blocks(entry.tokens)}</View>
                </View>
              ))}
            </View>
          );
        case "hr":
          return (
            <View key={index} style={{ borderTopWidth: 1, borderColor: theme.colors.border }} />
          );
        default:
          return rich(token, index);
      }
    });
  return (
    <View testID="grok-markdown" style={{ minWidth: 0 }}>
      <GrokMarkdownStyle theme={theme} />
      <View
        testID={compact ? "grok-compact-markdown" : undefined}
        style={{ gap: compact ? 8 : 12 }}
      >
        {blocks(tokens)}
      </View>
    </View>
  );
}

export function GrokMessage({
  item,
  theme,
  layout,
}: PluginTimelineItemProps<z.infer<typeof messageSchema>>) {
  const toast = useToast();
  const footerText: TextStyle = {
    color: theme.colors.foregroundMuted,
    fontSize: layout.compact ? 13 : 12,
    lineHeight: layout.compact ? 20 : 18,
  };
  return (
    <View style={{ minWidth: 0 }}>
      <GrokMarkdown text={item.data.text} theme={theme} />
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          marginTop: layout.compact ? 4 : 2,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Copy this message as Markdown"
          testID="grok-copy-reply"
          onPress={() => {
            void copyText(item.data.text).then(
              () => toast.show("Reply Markdown copied.", { variant: "success" }),
              () => toast.error("Unable to copy reply Markdown. Try again."),
            );
          }}
          style={{
            alignSelf: "flex-start",
            justifyContent: "center",
            minHeight: layout.compact ? 44 : 28,
            minWidth: layout.compact ? 44 : 24,
            paddingLeft: 0,
            paddingRight: layout.compact ? 8 : 6,
            borderRadius: 4,
          }}
        >
          <Text style={footerText}>Copy</Text>
        </Pressable>
        {item.data.elapsed ? (
          <Text
            accessibilityLabel={`Elapsed ${item.data.elapsed}`}
            testID="grok-reply-elapsed"
            style={footerText}
          >
            {item.data.elapsed}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
