import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { expect, it, onTestFinished, vi } from "vitest";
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

it("drains a resume that Pi emitted before its process exit", () => {
  const f = fixture();
  f.ask();
  f.child.emit("exit", 0); // Node can deliver the exit before the last stdout records.
  f.out({ type: "agent_start" });
  f.assistant("Final report."); f.settle();
  expect(f.edges.map(edge => edge.status)).toEqual(["waiting", "running"]);
});

it("does not undo a wait after the supervisor already ended the input", () => {
  const f = fixture();
  f.ask();
  f.rpc.closeInput();
  f.out({ type: "agent_start" });
  expect(f.child.stdin.writableEnded).toBe(true);
  expect(f.edges.map(edge => edge.status)).toEqual(["waiting"]);
});

const queue = (steering: string[]) => ({ type: "queue_update", steering, followUp: [] });
const user = (text: string) => ({ type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: 124 } });

it("waiting reply sends one prompt on the same pipe and waits for conversation entry", async () => {
  const f = fixture();
  f.ask();
  const answer = f.rpc.steer("Use option B.");
  const command = f.commands.at(-1)!;
  expect(f.commands).toHaveLength(2);
  expect(command).toEqual({ id: expect.any(String), type: "prompt", message: "Use option B.", streamingBehavior: "steer" });
  f.reply(command, "started");
  expect(f.edges.map(e => e.status)).toEqual(["waiting"]);
  f.out({ type: "agent_start" });
  expect(f.edges.map(e => e.status)).toEqual(["waiting", "running"]);
  expect(f.events.some(e => e.type === "steer_delivery" && e.delivered)).toBe(false);
  f.out(user("Use option B."));
  expect(await answer).toMatchObject({ accepted: true, delivered: true, requestId: command.id });
  expect(f.events.filter(e => e.type === "steer_delivery" && e.delivered)).toEqual([expect.objectContaining({ requestId: command.id })]);
  f.assistant("Finished using option B.");
  f.settle();
  expect(f.child.stdin.writableEnded).toBe(true);
});

it.each(["handled", "refused"] as const)("a %s reply leaves the wait answerable after queue cleanup", async disposition => {
  const f = fixture();
  f.out(queue(["An earlier queued input"]));
  f.ask();
  f.out(queue([])); // The clear_queue response does not start a turn.
  expect(f.commands.at(-1)!.type).toBe("clear_queue");
  const answer = f.rpc.steer("First answer");
  expect(f.commands.at(-1)).toMatchObject({ type: "prompt", message: "First answer", streamingBehavior: "steer" });
  f.reply(f.commands.at(-1)!, disposition === "handled" ? "handled" : new Error("Authentication expired"));
  expect(await answer).toMatchObject({ delivered: false, delivery: disposition === "handled" ? "consumed by an extension, not delivered" : "refused" });
  expect(f.child.stdin.writableEnded).toBe(false);
  expect(f.edges.map(e => e.status)).toEqual(["waiting"]);
  const next = f.rpc.steer("Second answer");
  expect(f.commands.at(-1)).toMatchObject({ type: "prompt", message: "Second answer" });
  f.reply(f.commands.at(-1)!, "started");
  f.out({ type: "agent_start" });
  f.out(user("Second answer"));
  expect(await next).toMatchObject({ delivered: true });
});

it("a child can start itself while waiting and Pi queues the next reply", async () => {
  const f = fixture();
  f.ask();
  f.out({ type: "agent_start" }); // A job notice started this turn, not a parent reply.
  expect(f.edges.map(e => e.status)).toEqual(["waiting", "running"]);
  const reply = f.rpc.steer("Keep the summary short.");
  const c = f.commands.at(-1)!;
  expect(c).toMatchObject({ type: "prompt", streamingBehavior: "steer" });
  f.out(queue(["Keep the summary short."]));
  f.reply(c, "queued");
  expect(f.events.filter(e => e.type === "steer_delivery").at(-1)).toMatchObject({ queued: true, delivered: false, requestId: c.id });
  f.out(queue([]));
  f.out(user("Keep the summary short."));
  expect(await reply).toMatchObject({ delivered: true, requestId: c.id });
});

it("an unknown reply is not resent and does not block a distinct reply", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const f = fixture();
  f.ask();
  const first = f.rpc.steer("First answer");
  const a = f.commands.at(-1)!;
  expect(a).toMatchObject({ type: "prompt", message: "First answer" });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await first).toMatchObject({ delivery: "no reply yet, delivery unknown", requestId: a.id });
  expect(f.commands).toHaveLength(2);
  const second = f.rpc.steer("Distinct answer");
  const b = f.commands.at(-1)!;
  expect(b).toMatchObject({ type: "prompt", message: "Distinct answer" });
  f.reply(a, "started");
  f.out({ type: "agent_start" });
  f.out(user("First answer"));
  expect(f.events.filter(e => e.type === "steer_delivery" && e.delivered)).toEqual([expect.objectContaining({ requestId: a.id })]);
  f.reply(b, "handled");
  expect(await second).toMatchObject({ delivered: false, requestId: b.id });
  expect(f.commands).toHaveLength(3);
});

it("a late acceptance reports its own entry without undoing a newer wait", async () => {
  const f = fixture();
  f.ask();
  const first = f.rpc.steer("First answer");
  const a = f.commands.at(-1)!;
  expect(a).toMatchObject({ type: "prompt", message: "First answer" });
  f.out({ type: "agent_start" });
  f.out(user("First answer"));
  f.ask("ESCALATION[question]: What next?");
  const secondWait = f.edges.at(-1);
  expect(secondWait).toMatchObject({ status: "waiting", summary: "What next?" });
  expect(secondWait).not.toEqual(f.edges[0]);
  f.reply(a, "started");
  expect(await first).toMatchObject({ delivered: true, requestId: a.id });
  expect(f.edges.at(-1)).toBe(secondWait);
  expect(f.child.stdin.writableEnded).toBe(false);
});

it.each(["rewritten text", "different input"])("does not credit an uncorrelated user entry: %s", async text => {
  const f = fixture();
  f.ask();
  const pending = f.rpc.steer("Exact requested reply");
  const c = f.commands.at(-1)!;
  expect(c).toMatchObject({ type: "prompt", message: "Exact requested reply" });
  f.reply(c, "started");
  f.out({ type: "agent_start" });
  f.out(user(text));
  f.ask("ESCALATION[question]: Another question");
  expect(await pending).toMatchObject({ delivery: "accepted but not confirmed", delivered: false, requestId: c.id });
  expect(f.edges.at(-1)).toMatchObject({ status: "waiting", summary: "Another question" });
});

it("uses prompt while running so Pi can start the reply across settlement", async () => {
  const f = fixture();
  const pending = f.rpc.steer("At the boundary");
  const c = f.commands.at(-1)!;
  expect(c).toMatchObject({ type: "prompt", streamingBehavior: "steer" });
  f.ask(); // Pi had deferred request preflight while emitting agent_settled.
  f.reply(c, "started");
  f.out({ type: "agent_start" });
  f.out(user("At the boundary"));
  expect(await pending).toMatchObject({ delivery: "delivered", requestId: c.id });
  expect(f.edges.map(e => e.status)).toEqual(["waiting", "running"]);
});
