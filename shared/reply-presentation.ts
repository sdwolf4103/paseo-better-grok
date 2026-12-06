const replyPrefix = "grok-plan-approval:reply:";

export function grokReplyId(id: string): string {
  return id.startsWith(replyPrefix) ? id : `${replyPrefix}${id}`;
}

export function grokReplyPresentation(item: {
  type: "assistant_message";
  text: string;
  messageId?: string;
}) {
  if (!item.messageId?.startsWith(replyPrefix)) return;
  return {
    items: [{ type: "plugin" as const, kind: "message", version: 1, data: { text: item.text } }],
  };
}
