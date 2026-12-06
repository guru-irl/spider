import { createConnection } from "node:net";
import { openDb } from "@spider/db-core";
import { makeChildReporter } from "../../child-reporter";
import { attachRpcReader } from "../../rpc-child";

const control = createConnection({ host: "127.0.0.1", port: Number(process.env.FIXTURE_CONTROL_PORT) });
const signal = (name: string, extra = {}) => control.write(JSON.stringify({ name, ...extra }) + "\n");
const send = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");
const db = openDb(process.env.PI_SPIDER_DB_PATH!, { fileMustExist: true });
const reporter = makeChildReporter(db, { runId: process.env.PI_SUBAGENT_RUN_ID!, sessionId: process.env.PI_SPIDER_SESSION_ID! });
const seen = new Set<string>();
let active = false;
let prompts = 0;
let steering: string[] = [];
const queue = () => send({ type: "queue_update", steering, followUp: [] });
const user = (text: string) => send({ type: "message_start", message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() } });
const settle = (aborted: boolean) => {
  active = false;
  send({ type: "agent_end", messages: [], willRetry: false });
  send({ type: "agent_settled", aborted });
};

control.on("connect", () => signal("child-connected", { pid: process.pid }));
attachRpcReader(process.stdin, c => {
  if (c.id && seen.has(c.id)) throw new Error("Duplicate command ID");
  if (c.id) seen.add(c.id);
  const reply = (success: boolean, disposition?: string) => send({ type: "response", id: c.id, command: c.type, success,
    ...(disposition ? { data: { disposition } } : {}), ...(!success ? { error: "Fixture requires prompt with streamingBehavior for parent replies" } : {}) });
  if (c.type === "prompt") {
    if (prompts > 0 && c.streamingBehavior !== "steer") { reply(false); return; }
    signal(`prompt-${++prompts}`, { text: c.message, pid: process.pid, id: c.id });
    if (active) { steering.push(c.message); queue(); reply(true, "queued"); return; }
    active = true;
    reply(true, "started");
    reporter.onStatus("running");
    send({ type: "agent_start" });
    user(c.message);
  } else if (c.type === "clear_queue") { steering = []; queue(); reply(true); }
  else if (c.type === "abort") {
    if (active) settle(true);
    reply(true);
  } else reply(false);
}, error => { throw error; });

attachRpcReader(control, cmd => {
  if (cmd.op === "exit-after-eof") { finishAfterEof(); return; }
  if (cmd.op === "intercom") {
    if (active) throw new Error("Expected an idle child inbox");
    active = true;
    reporter.onStatus("running");
    send({ type: "agent_start" });
    send({ type: "message_start", message: { role: "custom", customType: "intercom_message", content: cmd.text } });
    signal("intercom-turn", { text: cmd.text, pid: process.pid });
    return;
  }
  if (!active) throw new Error(`No turn to release: ${cmd.op}`);
  if (steering.length) {
    const queued = steering; steering = []; queue();
    for (const input of queued) user(input);
  }
  const text = cmd.op === "ask" ? "ESCALATION[question]: Which option?" : cmd.op === "fail" ? "" : "Finished using option B.";
  reporter.onMessage(text, { stopReason: "stop" });
  send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now(), stopReason: "stop" } });
  settle(false);
}, error => { throw error; });

function finishAfterEof() {
  reporter.onShutdown("done");
  db.close();
  control.end();
}
process.stdin.on("end", () => {
  signal("eof", { prompts });
  if (process.env.FIXTURE_HOLD_EOF !== "1") finishAfterEof();
});
