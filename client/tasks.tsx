import { useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type {
  PluginButtonContentProps,
  PluginClientContext,
  PluginTimelineItemProps,
} from "@getpaseo/plugin/client";
import { savedTasks, taskStatus, type Tasks } from "../shared/tasks.js";
import { registerSnapshotPills } from "./snapshot-pills.js";

export function createTaskStore() {
  let data: Tasks = { items: [], changes: [] };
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
    set(next: Tasks, nextError = "") {
      data = { ...next };
      error = nextError;
      for (const listener of listeners) listener();
    },
  };
}
function label(data: Tasks) {
  return `Tasks ${data.items.filter((item) => taskStatus(item) === "completed").length}/${data.items.length}`;
}
function taskPopover(store: ReturnType<typeof createTaskStore>) {
  return function TaskPopover({ theme, layout, close }: PluginButtonContentProps) {
    const data = useSyncExternalStore(store.subscribe, store.get, store.get);
    return (
      <View
        testID="grok-tasks"
        style={{
          padding: 12,
          gap: 12,
          width: layout.compact ? "100%" : 400,
          maxWidth: "100%",
          backgroundColor: theme.colors.surface0,
        }}
      >
        <Text
          accessibilityRole="header"
          style={{ color: theme.colors.foreground, fontWeight: "600" }}
        >
          {label(data)}
        </Text>
        {store.getError() ? (
          <Text style={{ color: theme.colors.statusDanger }}>{store.getError()}</Text>
        ) : null}
        <ScrollView style={{ maxHeight: layout.compact ? 360 : 480 }}>
          {data.items.length ? (
            data.items.map((item, index) => (
              <View
                key={item.id ?? index}
                style={{ flexDirection: "row", gap: 8, paddingVertical: 6 }}
              >
                <Text accessible={false} style={{ color: theme.colors.foregroundMuted }}>
                  {taskStatus(item) === "completed"
                    ? "✓"
                    : taskStatus(item) === "in_progress"
                      ? "›"
                      : "○"}
                </Text>
                <Text
                  selectable
                  accessibilityLabel={`${taskStatus(item)}: ${item.text}`}
                  style={{ color: theme.colors.foreground, flex: 1, minWidth: 0 }}
                >
                  {item.text}
                </Text>
              </View>
            ))
          ) : (
            <Text style={{ color: theme.colors.foregroundMuted }}>No current tasks.</Text>
          )}
        </ScrollView>
        <Pressable
          accessibilityRole="button"
          onPress={close}
          style={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text style={{ color: theme.colors.foreground }}>Close</Text>
        </Pressable>
      </View>
    );
  };
}
export function TaskHistory({ item, theme }: PluginTimelineItemProps<Tasks>) {
  return (
    <View testID="grok-task-history" style={{ gap: 4 }}>
      {item.data.changes.map((change, index) => (
        <Text key={index} selectable style={{ color: theme.colors.foregroundMuted, fontSize: 14 }}>
          {change}
        </Text>
      ))}
    </View>
  );
}
export function registerTaskPills(client: PluginClientContext) {
  return registerSnapshotPills(client, {
    id: "grok-tasks",
    title: "Tasks",
    icon: "ListTodo",
    empty: { items: [], changes: [] },
    decode: savedTasks,
    createStore: createTaskStore,
    popover: taskPopover,
    present: (data) => data,
    label,
    visible: (data) => data.items.length > 0,
  });
}
