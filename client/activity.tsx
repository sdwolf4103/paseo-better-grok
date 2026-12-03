import { useState, useSyncExternalStore } from "react";
import { Pressable, ScrollView, Text, View, processColor } from "react-native";
import type {
  PluginButtonContentProps,
  PluginHostProps,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { GrokMarkdown } from "./markdown.js";
import { GrokToolRowStyle } from "./web.js";
import { activityKindLabels, type Activities, type Activity } from "../shared/activity.js";

export function createActivityStore() {
  let data: Activities = { items: [] };
  let error = "";
  const listeners = new Set<() => void>();
  return {
    get: () => data,
    getError: () => error,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(next: Activities, nextError = "") {
      data = { ...next };
      error = nextError;
      for (const listener of listeners) listener();
    },
  };
}
export type ActivityStore = ReturnType<typeof createActivityStore>;

function ActivityRow({
  item,
  theme,
  layout,
  inline = false,
}: Pick<PluginHostProps, "theme" | "layout"> & { item: Activity; inline?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const colors = theme.colors;
  // The host supplies theme colors without a light/dark appearance flag.
  const foreground = processColor(colors.foreground);
  const darkSurface =
    typeof foreground === "number" &&
    ((foreground >>> 16) & 255) * 299 +
      ((foreground >>> 8) & 255) * 587 +
      (foreground & 255) * 114 >
      128_000;
  const kindColor = {
    command: darkSurface ? "#4ade80" : "#15803d",
    monitor: darkSurface ? "#c084fc" : "#7e22ce",
    subagent: darkSurface ? "#60a5fa" : "#1d4ed8",
  }[item.kind];
  const statusColor =
    item.status === "running"
      ? colors.foreground
      : item.status === "failed"
        ? colors.statusDanger
        : colors.foregroundMuted;
  return (
    <View
      testID={inline ? "grok-inline-tool-row" : undefined}
      style={{
        borderBottomWidth: inline ? 0 : 1,
        borderColor: colors.border,
        paddingVertical: inline ? 0 : 8,
        gap: 4,
      }}
    >
      {inline ? <GrokToolRowStyle /> : null}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${activityKindLabels[item.kind]}:${inline && item.role ? ` ${item.role}` : ""} ${item.title}: ${item.status}`}
        accessibilityState={{ expanded }}
        aria-expanded={expanded}
        onPress={() => setExpanded(!expanded)}
        style={{
          minHeight: layout.compact ? 44 : inline ? 24 : 32,
          ...(inline ? { alignSelf: "flex-start", maxWidth: "100%" } : {}),
          flexDirection: "row",
          alignItems: inline ? "center" : "flex-start",
          gap: 6,
        }}
      >
        <Text
          accessible={false}
          style={{
            width: 14,
            flexShrink: 0,
            fontWeight: "600",
            color: item.status === "running" ? kindColor : colors.foreground,
          }}
        >
          {expanded ? "▾" : "▸"}
        </Text>
        <View
          style={{
            ...(inline ? { flexShrink: 1 } : { flex: 1 }),
            minWidth: 0,
            gap: inline ? 8 : 3,
            flexDirection: inline ? "row" : "column",
            alignItems: inline ? "center" : "stretch",
          }}
        >
          <Text
            testID={inline ? "grok-inline-tool-text" : undefined}
            numberOfLines={inline && !expanded ? 1 : undefined}
            style={{
              color: colors.foreground,
              fontWeight: inline ? "400" : "600",
              ...(inline ? { flexShrink: 1, fontSize: 14, lineHeight: 21 } : {}),
            }}
          >
            {inline ? `Subagent:${item.role ? ` ${item.role}` : ""} ` : ""}
            {item.title}
          </Text>
          {!inline || item.status !== "completed" ? (
            <Text
              testID={inline ? "grok-inline-tool-text" : undefined}
              style={{ color: colors.foregroundMuted, fontSize: inline ? 14 : 12, flexShrink: 0 }}
            >
              {!inline ? (
                <>
                  <Text style={{ color: kindColor }}>{activityKindLabels[item.kind]}</Text> ·{" "}
                </>
              ) : null}
              <Text style={{ color: statusColor }}>{item.status}</Text>
              {item.exitCode !== undefined && item.exitCode !== null
                ? ` · exit ${item.exitCode}`
                : ""}
            </Text>
          ) : null}
          {item.progress && !inline ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{item.progress}</Text>
          ) : null}
        </View>
      </Pressable>
      {expanded ? (
        <View
          style={{
            gap: 6,
            paddingLeft: 20,
            ...(inline ? { maxWidth: 640, width: "100%" } : {}),
          }}
        >
          {item.command ? (
            <Text
              selectable
              style={{ color: colors.foregroundMuted, fontFamily: "monospace", fontSize: 12 }}
            >
              {item.command}
            </Text>
          ) : null}
          {inline && item.progress ? (
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{item.progress}</Text>
          ) : null}
          {item.kind === "subagent" && item.output ? (
            <GrokMarkdown text={item.output} theme={theme} compact />
          ) : (
            <Text
              selectable
              style={{
                color: colors.foreground,
                fontFamily: item.kind === "subagent" ? undefined : "monospace",
                fontSize: 12,
              }}
            >
              {item.output || "No output yet."}
            </Text>
          )}
        </View>
      ) : null}
    </View>
  );
}
export function SubagentRow({ item, theme, layout }: PluginTimelineItemProps<Activity>) {
  return <ActivityRow item={item.data} theme={theme} layout={layout} inline />;
}

export function ActivityList(props: PluginHostProps & { data: Activities; error?: string }) {
  const { data, error, theme } = props;
  const items = [...data.items].sort(
    (a, b) => Number(b.status === "running") - Number(a.status === "running"),
  );
  return (
    <View
      style={{
        gap: 8,
        padding: 12,
        maxWidth: 640,
        width: "100%",
        backgroundColor: theme.colors.surface0,
      }}
    >
      {error ? <Text style={{ color: theme.colors.foreground }}>{error}</Text> : null}
      <ScrollView style={{ maxHeight: props.layout.compact ? 360 : 480 }}>
        {items.length ? (
          items.map((item) => <ActivityRow {...props} key={item.id} item={item} />)
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted }}>No Grok activity yet.</Text>
        )}
      </ScrollView>
    </View>
  );
}
export function activityPopover(store: ActivityStore) {
  return function ActivityPopover(props: PluginButtonContentProps) {
    const data = useSyncExternalStore(store.subscribe, store.get, store.get);
    return (
      <View style={{ width: props.layout.compact ? "100%" : 480, maxWidth: "100%" }}>
        <Text
          style={{
            color: props.theme.colors.foreground,
            fontWeight: "600",
            paddingHorizontal: 12,
            paddingTop: 12,
          }}
        >
          Grok activity · {data.items.filter((item) => item.status === "running").length} running
        </Text>
        <ActivityList {...props} data={data} error={store.getError()} />
        <Pressable
          accessibilityRole="button"
          onPress={props.close}
          style={{ minHeight: 44, padding: 12 }}
        >
          <Text style={{ color: props.theme.colors.foreground }}>Close</Text>
        </Pressable>
      </View>
    );
  };
}
