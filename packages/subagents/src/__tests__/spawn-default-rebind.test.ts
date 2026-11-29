import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { testScratchPath } from "./helpers/testutil";
import { defaultSpawner } from "../spawn-default";
import type { ChildHandle } from "../runner";

// The REAL spawner (not a fake): a reloaded activation can only rebind a child's events if the handle
// the production spawner returns exposes bind/unbind, in rpc and print mode alike.
const handles: ChildHandle[] = [];
const files: string[] = [];
afterEach(async () => {
  for (const h of handles.splice(0)) {
    try { await h.killAsync?.(25); } catch { /* fixture cleanup */ }
    if (h.pid) { try { process.kill(process.platform === "win32" ? h.pid : -h.pid, "SIGKILL"); } catch { /* already gone */ } }
  }
  for (const f of files.splice(0)) rmSync(f, { force: true });
});

const script = (body: string) => {
  const file = testScratchPath(`spawn-rebind-${process.pid}-${files.length}.mjs`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body); files.push(file);
  return file;
};
const spec = (file: string, extra: Record<string, unknown>) => ({
  argv: [process.execPath, file], cwd: dirname(file), env: {}, prompt: "go", ...extra,
}) as never;

const rpcScript = (message: string) => script(`
  import { createInterface } from 'node:readline';
  createInterface({ input: process.stdin }).on('line', line => {
    const cmd = JSON.parse(line);
    if (cmd.type === 'prompt') {
      process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'prompt', success: true }) + '\\n');
    } else if (cmd.type === 'steer') {
      process.stdout.end(JSON.stringify({ type: 'warning', message: ${JSON.stringify(message)} }) + '\\n', () => process.stdin.destroy());
    }
  });`);

describe("defaultSpawner event rebinding", () => {
  it("rpc: buffers gap events until rebind, then delivers them to the new sink only", async () => {
    const file = rpcScript("emitted in the gap");
    const first: Array<Record<string, any>> = [], second: Array<Record<string, any>> = [];
    let promptAccepted!: () => void;
    const prompt = new Promise<void>(resolve => { promptAccepted = resolve; });
    const handle = defaultSpawner(spec(file, { childMode: "rpc", onRpcEvent: (e: Record<string, any>) => {
      first.push(e);
      if (e.type === "response" && e.command === "prompt") promptAccepted();
    } }));
    handles.push(handle);
    expect(typeof handle.bindEvents).toBe("function");
    expect(typeof handle.unbindEvents).toBe("function");
    // Acknowledge the prompt before triggering the warning in the unbound gap.
    await prompt;
    handle.unbindEvents!();
    void handle.steer!("emit warning");
    // wait() resolves on close, after the parent has drained stdout.
    expect((await handle.wait()).exitCode).toBe(0);
    expect(first.filter(e => e.message === "emitted in the gap")).toEqual([]);
    expect(second.filter(e => e.message === "emitted in the gap")).toEqual([]);
    handle.bindEvents!(e => second.push(e));
    expect(second.filter(e => e.message === "emitted in the gap")).toHaveLength(1);
    expect(first.filter(e => e.message === "emitted in the gap")).toEqual([]);
  });

  it("rpc: sends events emitted after rebind to the new sink only", async () => {
    const file = rpcScript("emitted after rebind");
    const first: Array<Record<string, any>> = [], second: Array<Record<string, any>> = [];
    let promptAccepted!: () => void;
    const prompt = new Promise<void>(resolve => { promptAccepted = resolve; });
    const handle = defaultSpawner(spec(file, { childMode: "rpc", onRpcEvent: (e: Record<string, any>) => {
      first.push(e);
      if (e.type === "response" && e.command === "prompt") promptAccepted();
    } }));
    handles.push(handle);
    await prompt;
    handle.unbindEvents!();
    handle.bindEvents!(e => second.push(e));
    void handle.steer!("emit warning");
    expect((await handle.wait()).exitCode).toBe(0);
    expect(first.filter(e => e.message === "emitted after rebind")).toEqual([]);
    expect(second.filter(e => e.message === "emitted after rebind")).toHaveLength(1);
  });

  it("print: exposes bind/unbind too, so spawner warnings never reach a dead sink", async () => {
    const file = script("setInterval(() => {}, 1000);");
    const handle = defaultSpawner(spec(file, { childMode: "print", onRpcEvent: () => {} }));
    handles.push(handle);
    expect(typeof handle.bindEvents).toBe("function");
    expect(typeof handle.unbindEvents).toBe("function");
  });
});
