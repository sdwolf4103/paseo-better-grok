import { View } from "react-native";
import type { PluginHostProps, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Markdown } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { GrokMarkdownStyle } from "./web.js";

export const messageSchema = z.object({ text: z.string() });

export function GrokMarkdown({
  text,
  theme,
  compact = false,
}: Pick<PluginHostProps, "theme"> & { text: string; compact?: boolean }) {
  return (
    <View testID="grok-markdown" style={{ minWidth: 0 }}>
      <GrokMarkdownStyle theme={theme} />
      <View testID={compact ? "grok-compact-markdown" : undefined}>
        <Markdown>{text}</Markdown>
      </View>
    </View>
  );
}

export function GrokMessage({
  item,
  theme,
}: PluginTimelineItemProps<z.infer<typeof messageSchema>>) {
  return <GrokMarkdown text={item.data.text} theme={theme} />;
}
