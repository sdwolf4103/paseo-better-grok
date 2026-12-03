import { useMutation } from "@tanstack/react-query";
import { usePaseo, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { useState } from "react";
import type { PlanReviewData } from "../shared/plan-review.js";

interface LineComment {
  id: number;
  line: number;
  body: string;
}

const resolvedLabels: Record<PlanReviewData["status"], string> = {
  pending: "Plan awaiting review",
  approved: "Plan approved",
  changes_requested: "Changes requested",
  abandoned: "Plan abandoned",
  cancelled: "Plan approval cancelled",
  failed: "Plan approval failed",
};

export function PlanReviewCard({
  agentId,
  item,
  theme,
  layout,
}: PluginTimelineItemProps<PlanReviewData>) {
  const paseo = usePaseo();
  const [comment, setComment] = useState("");
  const [showWholeComment, setShowWholeComment] = useState(false);
  const [lineComments, setLineComments] = useState<LineComment[]>([]);
  const [selectedLine, setSelectedLine] = useState<number | null>(null);
  const [lineDraft, setLineDraft] = useState("");
  const [nextCommentId, setNextCommentId] = useState(1);
  const [validationError, setValidationError] = useState("");
  const data = item.data;
  const mutation = useMutation({
    mutationFn: async (action: "approve" | "request_changes" | "abandon") => {
      const comments =
        selectedLine !== null && lineDraft.trim()
          ? [...lineComments, { line: selectedLine, body: lineDraft.trim() }]
          : lineComments;
      const emptyComment = comments.find(({ body }) => !body.trim());
      if (action !== "abandon" && emptyComment)
        throw new Error(`Write or remove the empty comment on source line ${emptyComment.line}.`);
      const input = {
        comment: comment.trim(),
        lineComments: comments.map(({ line, body }) => ({ line, body: body.trim() })),
      };
      const response =
        action === "abandon"
          ? {
              behavior: "deny" as const,
              selectedActionId: "abandon",
              message: "User abandoned the plan",
            }
          : {
              behavior: "allow" as const,
              selectedActionId: action,
              updatedInput: input,
            };
      await paseo.agents.ref(agentId).respondToPermission({
        requestId: data.permissionId,
        response,
      });
      return action;
    },
  });
  const locked = mutation.isPending || mutation.isSuccess;
  const compact = layout.compact;
  const colors = theme.colors;
  const lines = data.plan.split("\n");
  const styles = {
    root: {
      gap: 10,
      padding: 12,
      backgroundColor: colors.surface0,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
    },
    heading: { color: colors.foreground, fontSize: 16, fontWeight: "600" as const },
    body: { color: colors.foreground, fontSize: 15, lineHeight: 22 },
    label: { color: colors.foregroundMuted, fontSize: 13, fontWeight: "500" as const },
    input: {
      minHeight: 60,
      maxHeight: 160,
      padding: 8,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 6,
      color: colors.foreground,
      backgroundColor: colors.surface1,
      fontSize: 16,
      textAlignVertical: "top" as const,
    },
    button: {
      minHeight: compact ? 48 : 32,
      alignSelf: "flex-start" as const,
      justifyContent: "center" as const,
      paddingHorizontal: 10,
      borderRadius: 6,
      backgroundColor: colors.surface2,
    },
    primaryButton: {
      minHeight: compact ? 48 : 36,
      justifyContent: "center" as const,
      paddingHorizontal: 10,
      borderRadius: 6,
      backgroundColor: colors.accent,
    },
    buttonText: { color: colors.foreground, fontSize: 14 },
    primaryText: { color: colors.accentForeground, fontSize: 14, fontWeight: "600" as const },
    lineRow: {
      flexDirection: "row" as const,
      alignItems: "flex-start" as const,
      gap: 8,
      minHeight: compact ? 44 : 28,
      paddingVertical: compact ? 6 : 3,
      paddingRight: 6,
      borderRadius: 4,
    },
    number: {
      color: colors.foregroundMuted,
      width: 28,
      textAlign: "right" as const,
      fontSize: 13,
      lineHeight: 22,
    },
    commentGroup: {
      gap: 6,
      marginLeft: 36,
      marginVertical: 6,
      maxWidth: 560,
      padding: 8,
      borderLeftWidth: 2,
      borderColor: colors.border,
      backgroundColor: colors.surface1,
      borderRadius: 4,
    },
    commentHeader: {
      flexDirection: "row" as const,
      alignItems: "center" as const,
      justifyContent: "space-between" as const,
      gap: 8,
      flexWrap: "wrap" as const,
    },
    error: { color: colors.statusDanger, fontSize: 14 },
    feedback: {
      color: colors.foreground,
      backgroundColor: colors.surface1,
      padding: 8,
      borderRadius: 6,
      fontSize: 15,
    },
  };

  function submit(action: "approve" | "request_changes" | "abandon") {
    if (mutation.isPending || mutation.isSuccess || data.status !== "pending") return;
    const hasFeedback =
      comment.trim() || lineComments.some(({ body }) => body.trim()) || lineDraft.trim();
    if (action === "request_changes" && !hasFeedback) {
      setValidationError(
        "Add a whole-plan comment or at least one line comment before requesting changes.",
      );
      return;
    }
    setValidationError("");
    mutation.mutate(action);
  }

  function addLineComment() {
    if (selectedLine === null || !lineDraft.trim()) return;
    setLineComments((current) => [
      ...current,
      { id: nextCommentId, line: selectedLine, body: lineDraft.trim() },
    ]);
    setNextCommentId((id) => id + 1);
    setLineDraft("");
    setSelectedLine(null);
  }

  const hasFeedback = Boolean(
    comment.trim() || lineComments.some(({ body }) => body.trim()) || lineDraft.trim(),
  );
  const approveLabel = hasFeedback ? "Approve with comments" : "Approve without comments";
  const pending = data.status === "pending";
  return (
    <View style={styles.root}>
      <Text accessibilityRole="header" style={styles.heading}>
        Grok plan review
      </Text>
      {pending ? (
        <>
          <Text style={styles.label}>Select a source line to comment</Text>
          <ScrollView
            style={{ maxHeight: compact ? 360 : 480 }}
            keyboardShouldPersistTaps="handled"
          >
            {lines.map((line, index) => {
              const lineNumber = index + 1;
              const selected = selectedLine === lineNumber;
              return (
                <View key={lineNumber}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Select source line ${lineNumber}`}
                    accessibilityState={{ selected }}
                    disabled={locked}
                    onPress={() => {
                      if (selected) return;
                      if (lineDraft.trim() && selectedLine !== null) addLineComment();
                      setSelectedLine(lineNumber);
                    }}
                    style={[styles.lineRow, selected && { backgroundColor: colors.surface2 }]}
                  >
                    <Text style={styles.number}>{lineNumber}</Text>
                    <Text selectable style={[styles.body, { flex: 1, minWidth: 0 }]}>
                      {line || " "}
                    </Text>
                  </Pressable>
                  {lineComments
                    .filter((entry) => entry.line === lineNumber)
                    .map((entry) => (
                      <View key={entry.id} style={styles.commentGroup}>
                        <View style={styles.commentHeader}>
                          <Text style={styles.label}>Comment on line {entry.line}</Text>
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`Remove comment on source line ${entry.line}`}
                            disabled={locked}
                            onPress={() =>
                              setLineComments((current) =>
                                current.filter(({ id }) => id !== entry.id),
                              )
                            }
                            style={styles.button}
                          >
                            <Text style={styles.buttonText}>Remove</Text>
                          </Pressable>
                        </View>
                        <TextInput
                          accessibilityLabel={`Comment ${entry.id} on source line ${entry.line}`}
                          multiline
                          editable={!locked}
                          value={entry.body}
                          onChangeText={(body) =>
                            setLineComments((current) =>
                              current.map((candidate) =>
                                candidate.id === entry.id ? { ...candidate, body } : candidate,
                              ),
                            )
                          }
                          style={styles.input}
                        />
                      </View>
                    ))}
                  {selected && (
                    <View style={styles.commentGroup}>
                      <Text style={styles.label}>Comment on line {lineNumber}</Text>
                      <TextInput
                        accessibilityLabel={`New comment on source line ${lineNumber}`}
                        multiline
                        editable={!locked}
                        value={lineDraft}
                        onChangeText={setLineDraft}
                        placeholder="Write a line comment…"
                        placeholderTextColor={colors.foregroundMuted}
                        style={styles.input}
                      />
                      {lineDraft.trim() ? (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`Add comment on source line ${lineNumber}`}
                          disabled={locked}
                          onPress={addLineComment}
                          style={styles.button}
                        >
                          <Text style={styles.buttonText}>Add line comment</Text>
                        </Pressable>
                      ) : null}
                    </View>
                  )}
                </View>
              );
            })}
          </ScrollView>
          <View style={{ gap: 6, maxWidth: 560 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Whole-plan comment, optional"
              accessibilityState={{ expanded: showWholeComment }}
              disabled={locked}
              onPress={() => setShowWholeComment((current) => !current)}
              style={styles.button}
            >
              <Text style={styles.buttonText}>
                {showWholeComment ? "−" : "+"} Whole-plan comment{comment.trim() ? " (draft)" : ""}
              </Text>
            </Pressable>
            {showWholeComment && (
              <TextInput
                accessibilityLabel="Whole-plan comment, optional"
                multiline
                editable={!locked}
                value={comment}
                onChangeText={setComment}
                placeholder="Comment on the plan as a whole"
                placeholderTextColor={colors.foregroundMuted}
                style={styles.input}
              />
            )}
          </View>
          {validationError ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {validationError}
            </Text>
          ) : null}
          {mutation.isError ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {mutation.error instanceof Error
                ? mutation.error.message
                : "Could not submit the plan review. Your draft is retained."}
            </Text>
          ) : null}
          <Text style={styles.label}>Approve to implement · Request changes to revise</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={approveLabel}
              accessibilityState={{ disabled: locked }}
              disabled={locked}
              onPress={() => submit("approve")}
              style={styles.primaryButton}
            >
              <Text style={styles.primaryText}>{approveLabel}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Decline plan and request changes"
              accessibilityState={{ disabled: locked }}
              disabled={locked}
              onPress={() => submit("request_changes")}
              style={styles.button}
            >
              <Text style={styles.buttonText}>Request changes</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Abandon plan"
              accessibilityState={{ disabled: locked }}
              disabled={locked}
              onPress={() => submit("abandon")}
              style={styles.button}
            >
              <Text style={styles.buttonText}>Abandon</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <Text accessibilityLiveRegion="polite" style={styles.body}>
            {resolvedLabels[data.status]}
          </Text>
          <Text selectable style={styles.body}>
            {data.plan}
          </Text>
          {data.error ? (
            <Text accessibilityRole="alert" style={styles.error}>
              {data.error}
            </Text>
          ) : null}
          {data.feedback ? (
            <Text selectable style={styles.feedback}>
              {data.feedback}
            </Text>
          ) : null}
        </>
      )}
    </View>
  );
}
