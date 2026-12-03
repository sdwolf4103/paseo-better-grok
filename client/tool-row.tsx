import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { type ToolRow } from "../shared/tool-display.js";
import { GrokMarkdown } from "./markdown.js";
import { GrokToolRowStyle } from "./web.js";

export function CompactToolRow({ item, theme, layout }: PluginTimelineItemProps<ToolRow>) {
  const [expanded, setExpanded] = useState(false);
  const { title, output, status } = item.data;
  return (
    <View testID="grok-inline-tool-row" style={{ gap: 4 }}>
      <GrokToolRowStyle />
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${title}: ${status}`}
        accessibilityState={{ expanded }}
        aria-expanded={expanded}
        onPress={() => setExpanded(!expanded)}
        style={{
          minHeight: layout.compact ? 44 : 24,
          flexDirection: "row",
          alignItems: "center",
          alignSelf: "flex-start",
          maxWidth: "100%",
          gap: 6,
        }}
      >
        <Text
          accessible={false}
          style={{ color: theme.colors.foreground, width: 14, flexShrink: 0 }}
        >
          {expanded ? "▾" : "▸"}
        </Text>
        <Text
          testID="grok-inline-tool-text"
          numberOfLines={expanded ? undefined : 1}
          style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 21, flexShrink: 1 }}
        >
          {title}
        </Text>
        {status !== "completed" ? (
          <Text
            testID="grok-inline-tool-text"
            style={{
              color: status === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted,
              fontSize: 14,
            }}
          >
            {status}
          </Text>
        ) : null}
      </Pressable>
      {expanded ? (
        <View style={{ paddingLeft: 20, maxWidth: 640, width: "100%" }}>
          <GrokMarkdown
            text={
              output ||
              (status === "running"
                ? "Waiting for result…"
                : status === "canceled"
                  ? "Tool canceled."
                  : "No output.")
            }
            theme={theme}
            compact
          />
        </View>
      ) : null}
    </View>
  );
}
