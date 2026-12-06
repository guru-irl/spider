import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { expect, it, onTestFinished } from "vitest";
import { attachRpcReader, ownRpcChild } from "../rpc-child";
import type { RpcWaitEdge } from "../run-store";

type Command = { id: string; type: string; message?: string; streamingBehavior?: string };

function fixture(waitCapable = true) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  onTestFinished(() => {
    child.emit("exit", 0);
    child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
  });
  const commands: Command[] = [], edges: RpcWaitEdge[] = [], events: Record<string, unknown>[] = [];
  attachRpcReader(child.stdin, command => {
    expect(commands.some(previous => previous.id && previous.id === command.id)).toBe(false);
    commands.push(command as Command);
  }, error => { throw error; });
  const rpc = ownRpcChild(child as unknown as ChildProcess, "initial task", e => events.push(e), undefined,
    { onWaitEdge: waitCapable ? (edge: RpcWaitEdge) => edges.push(edge) : undefined });
  const out = (event: object) => child.stdout.write(JSON.stringify(event) + "\n");
  const reply = (c: Command, disposition: "started" | "queued" | "handled" | Error) => out({
    type: "response", id: c.id, command: c.type, success: !(disposition instanceof Error),
    ...(disposition instanceof Error ? { error: disposition.message } : { data: { disposition } }),
  });
  const assistant = (text: string, stopReason = "stop") => out({ type: "message_end", message: {
    role: "assistant", content: [{ type: "text", text }], stopReason, timestamp: 123,
  } });
  const settle = (aborted = false) => out({ type: "agent_settled", aborted });
  const ask = (text = "ESCALATION[question]: Which option?") => { assistant(text); settle(); };
  reply(commands[0], "started");
  out({ type: "agent_start" });
  return { child, commands, edges, events, rpc, out, reply, assistant, settle, ask };
}

it.each(["question", "blocked"])("a settled %s keeps stdin open and advertises only the last actionable line", severity => {
  const f = fixture();
  f.assistant(`ESCALATION[blocked]: Earlier issue\nESCALATION[${severity.toUpperCase()}]: Which option?\nESCALATION[warning]: FYI`);
  f.out({ type: "agent_end", messages: [], willRetry: false });
  expect(f.edges).toEqual([]);
  expect(f.child.stdin.writableEnded).toBe(false);
  f.settle();
  expect(f.child.stdin.writableEnded).toBe(false);
  expect(f.edges).toEqual([{ status: "waiting", waitId: expect.any(String), severity, summary: "Which option?" }]);
});

it.each(["warning", "transient tool preamble", "abort", "error", "partial", "retry", "quoted question"])("does not park on %s", kind => {
  const f = fixture();
  const line = "ESCALATION[question]: Which option?";
  if (kind === "warning") f.assistant("ESCALATION[warning]: FYI");
  if (kind === "quoted question") f.assistant(`> ${line}`);
  if (kind === "transient tool preamble") { f.assistant(line, "toolUse"); f.assistant("Final report."); }
  if (kind === "abort") f.assistant(line);
  // Error is definitive unless Pi runs another low-level turn before settling.
  if (kind === "error" || kind === "retry") f.assistant(line, "error");
  if (kind === "partial") f.out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: line } });
  f.out({ type: "agent_end", messages: [], willRetry: kind === "retry" });
  expect(f.child.stdin.writableEnded).toBe(false);
  if (kind === "retry") {
    f.out({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "529 overloaded" });
    f.out({ type: "agent_start" });
    f.assistant("Final report after retry.");
    f.out({ type: "agent_end", messages: [], willRetry: false });
  }
  f.settle(kind === "abort");
  expect(f.edges).toEqual([]);
  expect(f.child.stdin.writableEnded).toBe(true);
});

it("without a waiting consumer RPC still closes on a question", () => {
  const f = fixture(false);
  f.ask();
  expect(f.child.stdin.writableEnded).toBe(true);
  expect(f.edges).toEqual([]);
});
