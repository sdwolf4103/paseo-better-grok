import { z } from "zod";
import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";

const questionSchema = z.object({
  question: z.string().min(1),
  options: z.array(
    z.object({
      label: z.string().min(1),
      description: z.string().optional(),
      preview: z.string().nullable().optional(),
    }),
  ),
  multiSelect: z.boolean().optional(),
});
const requestSchema = z.object({
  sessionId: z.string().min(1),
  toolCallId: z.string().min(1),
  questions: z
    .array(questionSchema)
    .min(1)
    .refine((items) => new Set(items.map((item) => item.question)).size === items.length),
});
type Questions = z.infer<typeof requestSchema>;
const acceptedSchema = z.object({
  action: z.literal("accept"),
  content: z.record(z.string(), z.unknown()),
});
const cancelled = { outcome: "cancelled" };

function form(params: Questions) {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  params.questions.forEach((question, index) => {
    const key = `q${index}`;
    const title = `Question ${index + 1}`;
    required.push(key);
    if (!question.options.length) {
      properties[key] = { type: "string", title, description: question.question };
      return;
    }
    const options = question.options.map((option, index) => ({
      const: `option-${index}`,
      title: option.label,
      ...(option.description || option.preview
        ? { description: [option.description, option.preview].filter(Boolean).join("\n\n") }
        : {}),
    }));
    options.push({ const: "other", title: "Other" });
    properties[key] = {
      title,
      description: question.question,
      ...(question.multiSelect
        ? { type: "array", minItems: 1, items: { anyOf: options } }
        : { type: "string", oneOf: options }),
    };
    properties[`${key}_other`] = { type: "string" };
  });
  return {
    sessionId: params.sessionId,
    toolCallId: params.toolCallId,
    mode: "form",
    message: "Grok has questions for you.",
    requestedSchema: { type: "object", properties, required },
  };
}

function answer(params: Questions, result: unknown) {
  const parsed = acceptedSchema.safeParse(result);
  if (!parsed.success) return cancelled;
  const content = parsed.data.content;
  const answers: [string, string[]][] = [];
  for (const [index, question] of params.questions.entries()) {
    const key = `q${index}`;
    const raw = content[key];
    if (!question.options.length) {
      if (typeof raw !== "string" || !raw.trim()) return cancelled;
      answers.push([question.question, [raw]]);
      continue;
    }
    const values = question.multiSelect ? raw : [raw];
    if (!Array.isArray(values) || !values.length || new Set(values).size !== values.length)
      return cancelled;
    const selected: string[] = [];
    for (const value of values) {
      if (value === "other") {
        const text = content[`${key}_other`];
        if (typeof text !== "string" || !text.trim()) return cancelled;
        selected.push(text);
      } else {
        const option = question.options.find((_, optionIndex) => value === `option-${optionIndex}`);
        if (!option) return cancelled;
        selected.push(option.label);
      }
    }
    answers.push([question.question, selected]);
  }
  return { outcome: "accepted", answers: Object.fromEntries(answers) };
}

/** Translate Grok's vendor question RPC into the public ACP form-elicitation flow. */
export function adaptQuestionRequests(source: AcpStream): AcpStream {
  const reader = source.readable.getReader();
  const writer = source.writable.getWriter();
  const pending = new Map<string | number, { params: Questions; cancelled: boolean }>();
  const requests = new Set<string | number>();
  let output!: ReadableStreamDefaultController<AcpStreamMessage>;
  let closed = false;
  let stopping: Promise<void> | undefined;
  const stop = () => {
    closed = true;
    pending.clear();
    requests.clear();
    return (stopping ??= (async () => {
      // Cleanup must finish even when the child has already closed one side of its pipes.
      await Promise.allSettled([reader.cancel(), writer.close()]);
    })());
  };
  return {
    readable: new ReadableStream({
      start(controller) {
        output = controller;
      },
      async pull(controller) {
        try {
          for (;;) {
            if (closed) return;
            const next = await reader.read();
            if (closed) return;
            if (next.done) {
              controller.close();
              await stop();
              return;
            }
            const message = next.value;
            if ("method" in message && "id" in message && message.id !== null) {
              if (requests.has(message.id))
                throw new Error("Duplicate Grok question transport request ID");
              requests.add(message.id);
            }
            if (
              !("method" in message) ||
              message.method !== "_x.ai/ask_user_question" ||
              !("id" in message)
            ) {
              controller.enqueue(message);
              return;
            }
            const parsed = requestSchema.safeParse(message.params);
            if (message.id === null || !parsed.success) {
              if (message.id !== null) requests.delete(message.id);
              await writer.write({
                jsonrpc: "2.0",
                id: message.id,
                error: {
                  code: -32602,
                  message:
                    "Grok questions require a session, tool call, and distinct non-empty questions",
                },
              });
              continue;
            }
            pending.set(message.id, { params: parsed.data, cancelled: false });
            controller.enqueue({
              ...message,
              method: "elicitation/create",
              params: form(parsed.data),
            });
            return;
          }
        } catch (error) {
          if (!closed) controller.error(error);
          await stop();
        }
      },
      cancel: stop,
    }),
    writable: new WritableStream({
      async write(message) {
        if (closed) throw new Error("Grok question transport is closed");
        try {
          if ("method" in message && message.method === "session/cancel") {
            const parsed = z.object({ sessionId: z.string() }).safeParse(message.params);
            if (parsed.success) {
              for (const [id, question] of pending) {
                if (question.params.sessionId === parsed.data.sessionId && !question.cancelled) {
                  question.cancelled = true;
                  await writer.write({ jsonrpc: "2.0", id, result: cancelled });
                }
              }
            }
          }
          if (!("method" in message) && message.id !== null) {
            requests.delete(message.id);
            const question = pending.get(message.id);
            if (question) {
              pending.delete(message.id);
              if (!question.cancelled) {
                await writer.write({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: answer(question.params, "result" in message ? message.result : undefined),
                });
              }
              return;
            }
          }
          await writer.write(message);
        } catch (error) {
          if (!closed) output.error(error);
          await stop();
          throw error;
        }
      },
      close() {
        if (!closed) output.close();
        return stop();
      },
      abort(reason) {
        if (!closed) output.error(reason);
        return stop();
      },
    }),
  };
}
