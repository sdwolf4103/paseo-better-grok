import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";

export function RewindScreen({ params, theme, layout, navigation }: PluginScreenProps) {
  const agentId = params.agentId;
  return (
    <ScrollView contentContainerStyle={{ padding: layout.compact ? 16 : 24 }}>
      <View style={{ width: "100%", maxWidth: 720, alignSelf: "center", gap: 16 }}>
        <Text
          accessibilityRole="header"
          style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "600" }}
        >
          Rewind Grok conversation
        </Text>
        <Text accessibilityRole="alert" style={{ color: theme.colors.foreground }}>
          Open a message’s actions in the conversation and choose Rewind. Paseo will remove that
          message and the messages after it, while keeping workspace files unchanged.
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>
          Rewind requires a conversation whose messages were sent with this version of the plugin.
          Older messages and native-generated messages may lack the identity needed for safe rewind.
          This slash command opens guidance; Paseo’s public plugin API provides the message action
          as the rewind entry point.
        </Text>
        {navigation && agentId ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => navigation.openAgent({ agentId })}
            style={{
              minHeight: 44,
              padding: 12,
              borderWidth: 1,
              borderRadius: 8,
              borderColor: theme.colors.border,
              justifyContent: "center",
            }}
          >
            <Text style={{ color: theme.colors.foreground }}>Back to conversation</Text>
          </Pressable>
        ) : null}
      </View>
    </ScrollView>
  );
}

export function registerRewind(client: PluginClientContext) {
  client.addScreen({ id: "rewind", title: "Rewind Grok conversation", Component: RewindScreen });
  client.addSlashCommand({
    name: "rewind",
    description: "How to rewind a Grok conversation",
    argumentHint: "",
    context: "agent",
    onSubmit({ agent, openScreen }) {
      if (agent.provider !== "grok-plan-approval")
        throw new Error("/rewind is available for Grok · Plan approval conversations.");
      openScreen({ screenId: "rewind", params: { agentId: agent.id } });
    },
  });
}
