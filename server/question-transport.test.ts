import { describe, expect, it, vi } from "vitest";
import { runAcpProvider, type AcpStreamMessage } from "@getpaseo/plugin/server/acp";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { adaptQuestionRequests } from "./question-transport.js";

const questions = [
  {
    question: "Which color?",
    options: [{ label: "Blue", description: "Ocean", preview: "# Blue" }, { label: "Green" }],
  },
  { question: "Which features?", multiSelect: true, options: [{ label: "A, B" }, { label: "C" }] },
  { question: "Any details?", options: [] },
];
const request = (id: string | number = "ask-1", sessionId = "native"): AcpStreamMessage => ({
  jsonrpc: "2.0",
  id,
  method: "_x.ai/ask_user_question",
  params: { sessionId, toolCallId: "tool-1", questions },
});
const accepted = {
  action: "accept",
  content: { q0: "option-0", q1: ["option-0", "other"], q1_other: "Custom", q2: "Details" },
};
const nativeAnswer = {
  outcome: "accepted",
  answers: {
    "Which color?": ["Blue"],
    "Which features?": ["A, B", "Custom"],
    "Any details?": ["Details"],
  },
};

function harness(failWrite = false) {
  let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
  const sent: AcpStreamMessage[] = [];
  const cancel = vi.fn();
  const close = vi.fn();
  const stream = adaptQuestionRequests({
    readable: new ReadableStream({
      start(controller) {
        incoming = controller;
      },
      cancel,
    }),
    writable: new WritableStream({
      write(message) {
        if (failWrite) throw new Error("native write failed");
        sent.push(message);
      },
      close,
    }),
  });
  return {
    incoming,
    sent,
    cancel,
    close,
    reader: stream.readable.getReader(),
    writer: stream.writable.getWriter(),
  };
}

describe("Grok question transport", () => {
  it("uses native form elicitation with stable choices, previews and Other", async () => {
    const h = harness();
    h.incoming.enqueue(request());
    expect((await h.reader.read()).value).toMatchObject({
      id: "ask-1",
      method: "elicitation/create",
      params: {
        sessionId: "native",
        toolCallId: "tool-1",
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["q0", "q1", "q2"],
          properties: {
            q0: {
              type: "string",
              title: "Question 1",
              description: "Which color?",
              oneOf: [
                { const: "option-0", title: "Blue", description: "Ocean\n\n# Blue" },
                { const: "option-1", title: "Green" },
                { const: "other", title: "Other" },
              ],
            },
            q1: {
              type: "array",
              minItems: 1,
              items: {
                anyOf: [
                  { const: "option-0", title: "A, B" },
                  { const: "option-1", title: "C" },
                  { const: "other", title: "Other" },
                ],
              },
            },
            q0_other: { type: "string" },
            q1_other: { type: "string" },
            q2: { type: "string" },
          },
        },
      },
    });
    expect(h.sent).toEqual([]);
    await h.writer.write({ jsonrpc: "2.0", id: "ask-1", result: accepted });
    expect(h.sent).toEqual([{ jsonrpc: "2.0", id: "ask-1", result: nativeAnswer }]);
    await h.writer.close();
  });

  it("preserves numeric IDs and a single-choice custom answer", async () => {
    const h = harness();
    h.incoming.enqueue(request(42));
    expect((await h.reader.read()).value).toMatchObject({ id: 42 });
    await h.writer.write({
      jsonrpc: "2.0",
      id: 42,
      result: { ...accepted, content: { ...accepted.content, q0: "other", q0_other: "Red" } },
    });
    expect(h.sent[0]).toMatchObject({ id: 42, result: { answers: { "Which color?": ["Red"] } } });
    await h.writer.close();
  });

  it.each([
    { action: "decline" },
    { action: "cancel" },
    {},
    { ...accepted, content: {} },
    { ...accepted, content: { ...accepted.content, q0: "unknown" } },
    { ...accepted, content: { ...accepted.content, q0: ["option-0"] } },
    { ...accepted, content: { ...accepted.content, q1: "option-0" } },
    { ...accepted, content: { ...accepted.content, q1: [] } },
    { ...accepted, content: { ...accepted.content, q1: ["option-0", "option-0"] } },
    { ...accepted, content: { ...accepted.content, q1_other: " " } },
    { ...accepted, content: { ...accepted.content, q2: 7 } },
  ])("cancels safely for declined or malformed answers: %j", async (result) => {
    const h = harness();
    h.incoming.enqueue(request());
    await h.reader.read();
    await h.writer.write({ jsonrpc: "2.0", id: "ask-1", result });
    expect(h.sent).toEqual([{ jsonrpc: "2.0", id: "ask-1", result: { outcome: "cancelled" } }]);
    await h.writer.close();
  });

  it("cancels on elicitation errors", async () => {
    const h = harness();
    h.incoming.enqueue(request());
    await h.reader.read();
    await h.writer.write({
      jsonrpc: "2.0",
      id: "ask-1",
      error: { code: -32601, message: "Unsupported" },
    });
    expect(h.sent[0]).toMatchObject({ result: { outcome: "cancelled" } });
    await h.writer.close();
  });

  it("cancels only the matching session and consumes its late answer", async () => {
    const h = harness();
    h.incoming.enqueue(request());
    await h.reader.read();
    h.incoming.enqueue(request(2, "other"));
    await h.reader.read();
    const cancel: AcpStreamMessage = {
      jsonrpc: "2.0",
      method: "session/cancel",
      params: { sessionId: "native" },
    };
    await h.writer.write(cancel);
    await h.writer.write(cancel);
    await h.writer.write({ jsonrpc: "2.0", id: "ask-1", result: accepted });
    await h.writer.write({ jsonrpc: "2.0", id: 2, result: accepted });
    expect(h.sent).toEqual([
      { jsonrpc: "2.0", id: "ask-1", result: { outcome: "cancelled" } },
      cancel,
      cancel,
      { jsonrpc: "2.0", id: 2, result: nativeAnswer },
    ]);
    await h.writer.close();
  });

  it.each([
    { sessionId: "native", toolCallId: "tool-1", questions: [] },
    { sessionId: "native", questions },
    { sessionId: "native", toolCallId: "tool-1", questions: [questions[0], questions[0]] },
    { sessionId: "native", toolCallId: "tool-1", questions: [{ question: "", options: [] }] },
  ])("rejects malformed questions and preserves following traffic: %j", async (params) => {
    const h = harness();
    h.incoming.enqueue({ ...request(), params });
    const update: AcpStreamMessage = { jsonrpc: "2.0", method: "session/update", params: {} };
    h.incoming.enqueue(update);
    expect((await h.reader.read()).value).toEqual(update);
    expect(h.sent[0]).toMatchObject({ id: "ask-1", error: { code: -32602 } });
    await h.writer.close();
  });

  it.each(["question-first", "ordinary-first"])("rejects colliding IDs: %s", async (order) => {
    const h = harness();
    const ordinary: AcpStreamMessage = {
      jsonrpc: "2.0",
      id: "ask-1",
      method: "session/request_permission",
      params: {},
    };
    h.incoming.enqueue(order === "question-first" ? request() : ordinary);
    await h.reader.read();
    h.incoming.enqueue(order === "question-first" ? ordinary : request());
    await expect(h.reader.read()).rejects.toThrow("Duplicate");
    await expect(h.writer.write({ jsonrpc: "2.0", id: "ask-1", result: accepted })).rejects.toThrow(
      "closed",
    );
    expect(h.sent).toEqual([]);
    expect(h.cancel).toHaveBeenCalledOnce();
    expect(h.close).toHaveBeenCalledOnce();
  });

  it("passes unrelated messages through and permits reuse of completed RPC IDs", async () => {
    const h = harness();
    const messages: AcpStreamMessage[] = [
      { jsonrpc: "2.0", id: 1, method: "ordinary", params: {} },
      { jsonrpc: "2.0", method: "session/update", params: {} },
      { jsonrpc: "2.0", id: 8, result: {} },
      { jsonrpc: "2.0", id: 9, error: { code: -32601, message: "Unknown" } },
    ];
    for (const message of messages) {
      h.incoming.enqueue(message);
      expect((await h.reader.read()).value).toEqual(message);
    }
    await h.writer.write({ jsonrpc: "2.0", id: 1, result: {} });
    h.incoming.enqueue(request(1));
    await h.reader.read();
    await h.writer.write({ jsonrpc: "2.0", id: 1, result: accepted });
    expect(h.sent.at(-1)).toMatchObject({ id: 1, result: nativeAnswer });
    await h.writer.close();
  });

  it.each(["eof", "cancel", "close", "abort", "error"])(
    "cleans up pending questions on %s",
    async (kind) => {
      const h = harness();
      h.incoming.enqueue(request());
      await h.reader.read();
      if (kind === "eof") {
        h.incoming.close();
        expect((await h.reader.read()).done).toBe(true);
      } else if (kind === "cancel") await h.reader.cancel();
      else if (kind === "close") {
        await h.writer.close();
        expect((await h.reader.read()).done).toBe(true);
      } else if (kind === "abort") {
        await h.writer.abort(new Error("aborted"));
        await expect(h.reader.read()).rejects.toThrow("aborted");
      } else {
        h.incoming.error(new Error("native read failed"));
        await expect(h.reader.read()).rejects.toThrow("native read failed");
      }
      expect(h.sent).toEqual([]);
      await vi.waitFor(() => expect(h.close).toHaveBeenCalledOnce());
    },
  );

  it("preserves native writer failures and closes the reader", async () => {
    const h = harness(true);
    h.incoming.enqueue(request());
    await h.reader.read();
    await expect(h.writer.write({ jsonrpc: "2.0", id: "ask-1", result: accepted })).rejects.toThrow(
      "native write failed",
    );
    await expect(h.reader.read()).rejects.toThrow("native write failed");
    expect(h.cancel).toHaveBeenCalledOnce();
  });
});

it.each(["allow", "deny", "stop"] as const)(
  "round-trips questions through the public ACP provider: %s",
  async (behavior) => {
    let incoming!: ReadableStreamDefaultController<AcpStreamMessage>;
    let promptId: string | number | null = null;
    const replies: AcpStreamMessage[] = [];
    const provider = runAcpProvider({
      id: "question-test",
      label: "Question test",
      connector: () =>
        adaptQuestionRequests({
          readable: new ReadableStream({
            start(controller) {
              incoming = controller;
            },
          }),
          writable: new WritableStream({
            write(message) {
              if (!("method" in message)) {
                replies.push(message);
                if (message.id === "ask-1")
                  incoming.enqueue({
                    jsonrpc: "2.0",
                    id: promptId,
                    result: { stopReason: behavior === "stop" ? "cancelled" : "end_turn" },
                  });
                return;
              }
              if (!("id" in message)) return;
              if (message.method === "initialize") {
                expect(message.params).toMatchObject({
                  clientCapabilities: { elicitation: { form: {} } },
                });
                incoming.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { protocolVersion: 1, agentCapabilities: {} },
                });
              } else if (message.method === "session/prompt") {
                promptId = message.id;
                incoming.enqueue(request());
              } else
                incoming.enqueue({
                  jsonrpc: "2.0",
                  id: message.id,
                  result: { sessionId: "native" },
                });
            },
          }),
        }),
    });
    const connection = await provider.connect({
      versions: [1],
      capabilities: ["prompt.message", "permission"],
    });
    const events: ProviderEvent[] = [];
    connection.onEvent((event) => events.push(event));
    try {
      await connection.send({
        type: "session.open",
        requestId: "open",
        sessionId: "boundary",
        history: "skip",
        config: { cwd: "/workspace", env: {}, mcpServers: {}, settings: {}, persist: false },
      });
      await expect.poll(() => events.some((event) => event.type === "session.opened")).toBe(true);
      await connection.send({
        type: "session.prompt",
        sessionId: "boundary",
        prompt: {
          clientMessageId: "prompt",
          delivery: "auto",
          input: { type: "message", content: [{ type: "text", text: "Ask" }] },
        },
      });
      await expect
        .poll(() => events.some((event) => event.type === "session.permission"))
        .toBe(true);
      const permission = events.find((event) => event.type === "session.permission");
      if (!permission || permission.type !== "session.permission")
        throw new Error("Missing question");
      expect(permission.request).toMatchObject({
        kind: "question",
        input: {
          questions: [
            {
              header: "Question 1",
              question: "Which color?",
              options: [{ label: "Blue", description: "Ocean\n\n# Blue" }, { label: "Green" }],
              multiSelect: false,
            },
            {
              header: "Question 2",
              question: "Which features?",
              options: [{ label: "A,B" }, { label: "C" }],
              multiSelect: true,
            },
            { header: "Question 3", question: "Any details?" },
          ],
        },
      });
      if (behavior === "stop")
        await connection.send({
          type: "session.interrupt",
          requestId: "stop",
          sessionId: "boundary",
        });
      else
        await connection.send({
          type: "session.permission",
          sessionId: "boundary",
          permissionId: permission.request.id,
          response:
            behavior === "deny"
              ? { behavior: "deny" }
              : {
                  behavior: "allow",
                  updatedInput: {
                    answers: {
                      "Question 1": "Blue",
                      "Question 2": "A,B, Custom",
                      "Question 3": "Details",
                    },
                  },
                },
        });
      await expect.poll(() => replies.length).toBe(1);
      expect(replies[0]).toEqual({
        jsonrpc: "2.0",
        id: "ask-1",
        result: behavior === "allow" ? nativeAnswer : { outcome: "cancelled" },
      });
    } finally {
      await connection.close();
    }
  },
);
