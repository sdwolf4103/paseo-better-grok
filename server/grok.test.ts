import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { connectGrok } from "./grok.js";
import { readSessionMode } from "./session-mode.js";

const started = z.object({ params: z.object({ pid: z.number() }) });
const env = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
);

async function start(script: string) {
  return connectGrok({ command: process.execPath, args: ["-e", script], env });
}

const announce = `console.log(JSON.stringify({jsonrpc:"2.0",method:"started",params:{pid:process.pid}}));`;

describe("Grok process lifecycle", () => {
  it("waits for the child to exit when the connection closes", async () => {
    const stream = await start(`${announce} setInterval(()=>{},1000);`);
    const reader = stream.readable.getReader();
    const pid = started.parse((await reader.read()).value).params.pid;
    try {
      await stream.writable.close();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await reader.cancel();
    }
  });

  it("escalates termination when the child ignores SIGTERM", async () => {
    const stream = await start(
      `process.on("SIGTERM",()=>{}); ${announce} setInterval(()=>{},1000);`,
    );
    const reader = stream.readable.getReader();
    const pid = started.parse((await reader.read()).value).params.pid;
    try {
      await stream.writable.abort();
      expect(() => process.kill(pid, 0)).toThrow();
    } finally {
      await reader.cancel();
    }
  });

  it("reaps the process when stdout ends unexpectedly", async () => {
    const stream = await start(`${announce} process.stdout.end(); setInterval(()=>{},1000);`);
    const reader = stream.readable.getReader();
    const pid = started.parse((await reader.read()).value).params.pid;
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("reports a missing executable", async () => {
    await expect(
      connectGrok({ command: "/nonexistent/paseo-grok-plan", args: [], env }),
    ).rejects.toThrow("ENOENT");
  });
});

const nativeId = "00000000-0000-4000-8000-000000000001";
async function sessionFixture(events: string) {
  const home = await mkdtemp(join(tmpdir(), "paseo-session-mode-"));
  const directory = join(home, "sessions", "%2Fworkspace", nativeId);
  await mkdir(directory, { recursive: true });
  const file = join(directory, "events.jsonl");
  await writeFile(file, events);
  return { home, file, cleanup: () => rm(home, { recursive: true, force: true }) };
}

describe("native imported session policy", () => {
  it.each([
    ['{"type":"turn_started","yolo_mode":true}\n', "grok-always"],
    ['{"type":"yolo_toggled","enabled":true}\n', "grok-always"],
    [
      '{"type":"turn_started","yolo_mode":true}\n{"type":"yolo_toggled","enabled":false}\n',
      "grok-ask",
    ],
    [
      '{"type":"yolo_toggled","enabled":true}\n{"type":"turn_started","yolo_mode":false}\n',
      "grok-ask",
    ],
    [
      '{"type":"yolo_toggled","enabled":true}\n{"type":"tool_call","input":{"type":"yolo_toggled","enabled":false}}\n',
      "grok-always",
    ],
    [
      '{"type":"yolo_toggled","enabled":true}\n{"type":"yolo_toggled","enabled":"false"}\n',
      "grok-ask",
    ],
    ['{"type":"yolo_toggled","enabled":true}\n{"type":', "grok-ask"],
    ['{"type":"turn_started","yolo_mode":false}\n', "grok-ask"],
    ["", "grok-ask"],
  ])("restores only a confirmed last policy (%s)", async (events, mode) => {
    const h = await sessionFixture(events);
    try {
      expect(await readSessionMode("/workspace", nativeId, { GROK_HOME: h.home })).toBe(mode);
      expect(await readFile(h.file, "utf8")).toBe(events);
    } finally {
      await h.cleanup();
    }
  });

  it("falls back to Ask for unavailable sessions and rejects path-shaped IDs", async () => {
    const h = await sessionFixture('{"type":"yolo_toggled","enabled":true}\n');
    try {
      for (const [cwd, id] of [
        ["/missing", nativeId],
        ["/workspace", "../events"],
        ["workspace", nativeId],
      ])
        expect(await readSessionMode(cwd, id, { GROK_HOME: h.home })).toBe("grok-ask");
    } finally {
      await h.cleanup();
    }
  });

  it("uses the launched HOME for Grok's default data directory", async () => {
    const events = '{"type":"yolo_toggled","enabled":true}\n';
    const h = await sessionFixture(events);
    try {
      const directory = join(h.home, ".grok", "sessions", "%2Fworkspace", nativeId);
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "events.jsonl"), events);
      expect(await readSessionMode("/workspace", nativeId, { HOME: h.home })).toBe("grok-always");
    } finally {
      await h.cleanup();
    }
  });

  it("uses the launched Grok home and confirms inherited Always in a child-process load round trip", async () => {
    const events = '{"type":"turn_started","yolo_mode":true}\n';
    const h = await sessionFixture(events);
    const stream = await connectGrok({
      command: process.execPath,
      args: [
        "-e",
        `
        const rl = require('node:readline').createInterface({input:process.stdin});
        const messages = [];
        rl.on('line', line => {
          const m = JSON.parse(line);
          messages.push(m);
          if (m.method === 'session/load') console.log(JSON.stringify({
            jsonrpc:'2.0', id:m.id, result:{observed:messages}
          }));
        });
      `,
      ],
      env: { ...env, GROK_HOME: h.home },
    });
    const reader = stream.readable.getReader();
    try {
      const writer = stream.writable.getWriter();
      await writer.write({
        jsonrpc: "2.0",
        id: 1,
        method: "session/load",
        params: { cwd: "/workspace", sessionId: nativeId, mcpServers: [] },
      });
      expect((await reader.read()).value).toMatchObject({
        result: {
          observed: [
            { method: "session/load", params: { _meta: { yoloMode: true, autoMode: false } } },
          ],
          modes: { currentModeId: "grok-always" },
        },
      });
      expect(await readFile(h.file, "utf8")).toBe(events);
      await writer.close();
    } finally {
      await reader.cancel();
      await h.cleanup();
    }
  });
});
