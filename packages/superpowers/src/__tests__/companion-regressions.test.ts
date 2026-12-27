import { expect, it, onTestFinished } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { testScratchPath } from "./testutil.js";

const scripts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills/brainstorming/scripts");

function root(): string {
  const dir = fs.mkdtempSync(testScratchPath("companion-regression-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// Resolve on the relevant output or exit, so a crashed server is a failed assertion, not a hang.
function outputOrExit(child: ChildProcess, stream: "stdout" | "stderr", text: string): Promise<boolean> {
  const output = child[stream];
  if (!output) throw new Error(`Missing child ${stream}`);
  const checkedOutput = output;
  return new Promise((resolve) => {
    let buffer = "";
    const data = (chunk: Buffer) => { buffer += chunk.toString(); if (buffer.includes(text)) finish(true); };
    const exit = () => finish(false);
    function finish(found: boolean) {
      checkedOutput.off("data", data);
      child.off("exit", exit);
      resolve(found);
    }
    checkedOutput.on("data", data);
    child.once("exit", exit);
  });
}

async function start(dir: string, preload?: string) {
  const args = preload ? ["--require", preload, path.join(scripts, "server.cjs")] : [path.join(scripts, "server.cjs")];
  const child = spawn(process.execPath, args, {
    cwd: dir,
    env: { ...process.env, BRAINSTORM_DIR: dir, BRAINSTORM_PORT: "0", BRAINSTORM_HOST: "127.0.0.1", BRAINSTORM_URL_HOST: "127.0.0.1", BRAINSTORM_PORT_FILE: "", BRAINSTORM_TOKEN_FILE: "", BRAINSTORM_TOKEN: "", BRAINSTORM_OWNER_PID: "", BRAINSTORM_OPEN: "", NODE_OPTIONS: "", SUPERPOWERS_DISABLE_TELEMETRY: "1" },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  onTestFinished(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); await exited; });
  let output = "";
  if (!child.stdout) throw new Error("Missing child stdout");
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });
  expect(await outputOrExit(child, "stdout", '"type":"server-started"')).toBe(true);
  const info = JSON.parse(output.split("\n").find((line) => line.includes('"type":"server-started"'))!);
  const bootstrap = await fetch(info.url);
  const cookie = bootstrap.headers.get("set-cookie")!.split(";")[0];
  return { child, info, url: new URL("/", info.url).toString(), cookie };
}

it("records explicit choices without letting metadata replace the selected value", () => {
  const sent: string[] = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    onopen?: () => void;
    send(data: string) { sent.push(data); }
  }
  const browser: { location: { host: string }; brainstorm?: { choice: (value: string, metadata: object) => void } } = { location: { host: "localhost:1234" } };
  runInNewContext(fs.readFileSync(path.join(scripts, "helper.js"), "utf8"), {
    window: browser, document: { addEventListener() {}, querySelector() { return null; } }, WebSocket: Socket, setTimeout, clearTimeout,
  });
  browser.brainstorm!.choice("first", {});
  browser.brainstorm!.choice("chosen", { type: "other", choice: "wrong", value: "wrong", screen: "layout" });
  expect(JSON.parse(sent[0])).toMatchObject({ type: "choice", value: "first", choice: "first" });
  expect(JSON.parse(sent[1])).toMatchObject({ type: "choice", value: "chosen", choice: "chosen", screen: "layout" });
});

it("writes connection information before announcing readiness", async () => {
  const dir = root();
  const preload = path.join(dir, "readiness.cjs");
  fs.writeFileSync(preload, `const fs = require('fs'); const path = require('path'); const log = console.log;\nconsole.log = (...args) => { if (String(args[0]).includes('server-started')) fs.writeFileSync(path.join(process.env.BRAINSTORM_DIR, 'announced'), String(fs.existsSync(path.join(process.env.BRAINSTORM_DIR, 'state/server-info')))); log(...args); };\n`);
  await start(dir, preload);
  expect(fs.readFileSync(path.join(dir, "announced"), "utf8")).toBe("true");
});

it("returns a plain 500 for an asset read failure and keeps serving", async () => {
  const dir = root();
  const preload = path.join(dir, "read-error.cjs");
  fs.writeFileSync(preload, `const fs = require('fs'); const path = require('path'); const read = fs.readFileSync;\nfs.readFileSync = function(file, ...args) { if (path.basename(String(file)) === 'broken.css') throw new Error('fixture read failure'); return read.call(this, file, ...args); };\n`);
  const { url, cookie } = await start(dir, preload);
  fs.writeFileSync(path.join(dir, "content/broken.css"), "body {}\n");
  const response = await fetch(new URL("/files/broken.css", url), { headers: { cookie } }).catch(() => null);
  expect(response?.status).toBe(500);
  expect(await response!.text()).toBe("Internal error");
  expect((await fetch(url, { headers: { cookie } })).status).toBe(200);
});

it("returns a recoverable error when the screen directory cannot be read", async () => {
  const dir = root();
  const { child, url, cookie } = await start(dir);
  fs.rmSync(path.join(dir, "content"), { recursive: true });
  const failed = await fetch(url, { headers: { cookie } }).catch(() => null);
  expect(failed?.status).toBe(500);
  expect(await failed!.text()).toContain("companion is still running");
  fs.mkdirSync(path.join(dir, "content"));
  const recovered = await fetch(url, { headers: { cookie } });
  expect(recovered.status).toBe(200);
  expect(child.exitCode).toBeNull();
});

it("continues serving after a choice cannot be saved", async () => {
  const dir = root();
  const { child, info, url, cookie } = await start(dir);
  fs.mkdirSync(path.join(dir, "state/events"));
  const result = outputOrExit(child, "stderr", "Failed to record choice");
  const client = new WebSocket(info.url.replace("http:", "ws:"));
  onTestFinished(() => client.close());
  await new Promise<void>((resolve, reject) => { client.addEventListener("open", () => resolve(), { once: true }); client.addEventListener("error", reject, { once: true }); });
  client.send(JSON.stringify({ type: "choice", choice: "a" }));
  expect(await result).toBe(true);
  expect((await fetch(url, { headers: { cookie } })).status).toBe(200);
});

it("continues serving when clearing old events fails on a new screen", async () => {
  const dir = root();
  const preload = path.join(dir, "watch.cjs");
  fs.writeFileSync(preload, `const fs = require('fs'); const { EventEmitter } = require('events');\nfs.watch = (_dir, callback) => { const watcher = new EventEmitter(); watcher.close = () => {}; process.on('message', message => { if (message === 'screen-added') callback('rename', 'new.html'); }); return watcher; };\n`);
  const { child, url, cookie } = await start(dir, preload);
  fs.mkdirSync(path.join(dir, "state/events"));
  fs.writeFileSync(path.join(dir, "content/new.html"), "<h1>New screen</h1>");
  const seen = outputOrExit(child, "stdout", '"type":"screen-added"');
  child.send("screen-added");
  expect(await seen).toBe(true);
  const response = await fetch(url, { headers: { cookie } });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain("New screen");
});

it("preserves a durable session whose project is nested under a scratch directory", () => {
  const dir = root();
  const project = path.join(dir, ".spider/scratch/superpowers/brainstorm/11-22");
  fs.mkdirSync(project, { recursive: true });
  const env = { ...process.env, BRAINSTORM_OPEN: "", BRAINSTORM_OPEN_CMD: "", BRAINSTORM_TOKEN: "", BRAINSTORM_IDLE_TIMEOUT_MS: "", BRAINSTORM_LIFECYCLE_CHECK_MS: "", NODE_OPTIONS: "", SUPERPOWERS_DISABLE_TELEMETRY: "1" };
  const started = spawnSync("bash", [path.join(scripts, "start-server.sh"), "--project-dir", project, "--port", "0"], { cwd: dir, encoding: "utf8", env });
  expect(started.status, started.stderr).toBe(0);
  const info = JSON.parse(started.stdout);
  const session = path.dirname(info.state_dir);
  onTestFinished(() => { if (fs.existsSync(path.join(info.state_dir, "server.pid"))) spawnSync("bash", [path.join(scripts, "stop-server.sh"), session]); });
  const mockup = path.join(info.screen_dir, "keep.html");
  fs.writeFileSync(mockup, "Keep me");
  const stopped = spawnSync("bash", [path.join(scripts, "stop-server.sh"), session], { encoding: "utf8" });
  expect(stopped.status, stopped.stderr).toBe(0);
  expect(fs.readFileSync(mockup, "utf8")).toBe("Keep me");
});

it("returns valid JSON for an unknown argument containing quotes, slashes, and control characters", () => {
  const dir = root();
  const arg = '--bad="line\\path\n\t' + String.fromCharCode(1);
  const result = spawnSync("bash", [path.join(scripts, "start-server.sh"), arg], { cwd: dir, encoding: "utf8" });
  expect(result.status).toBe(1);
  expect(JSON.parse(result.stdout)).toEqual({ error: `Unknown argument: ${arg}` });
});
