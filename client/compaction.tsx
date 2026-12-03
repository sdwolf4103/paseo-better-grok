import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import type { Compaction } from "../shared/compaction.js";

const labels: Record<Compaction["status"], string> = {
  running: "Compacting context…",
  completed: "Context compaction completed.",
  failed: "Context compaction failed.",
  cancelled: "Context compaction cancelled.",
  unknown: "Compaction state unavailable; check the session before retrying.",
};

export function CompactionRow({ item, theme }: PluginTimelineItemProps<Compaction>) {
  const { status } = item.data;
  const color = status === "failed" ? theme.colors.statusDanger : theme.colors.foregroundMuted;
  return (
    <View
      testID="grok-compaction-row"
      accessibilityLiveRegion={status === "running" ? "polite" : "none"}
    >
      <Text accessibilityRole="text" style={{ color, fontSize: 14 }}>
        {labels[status]}
      </Text>
    </View>
  );
}
