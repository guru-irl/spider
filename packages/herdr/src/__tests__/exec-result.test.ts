import { expect, test } from "vitest";
import * as bytes from "../client/bytes";

type Result = { exit: number | null; signal: string | null; stdout: Buffer; hcError?: string };
const invoke = (Reflect.get(bytes, "invokeExecResult") ?? (async () => { throw Error("missing result client"); })) as
  (binary: string, argv: readonly string[], env: Readonly<NodeJS.ProcessEnv>, options: { timeoutMs: number; maxStdout: number }) => Promise<Result>;

test("timeout releases inherited pipes even after the direct child exits", async()=>{
  const code=`require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},8000)'],{stdio:'inherit'}).unref()`;
  const start=Date.now();
  const result=await invoke(process.execPath,["-e",code],{},{timeoutMs:1500,maxStdout:100});
  expect(result.hcError).toBe("cli-timeout");
  expect(Date.now()-start).toBeLessThan(6000);
},15000);

test("preserves stdout on nonzero exit while draining noisy stderr", async () => {
  const result = await invoke(process.execPath,
    ["-e", "process.stdout.write('receipt\\n');process.stderr.write('x'.repeat(8192));process.exitCode=10"], {},
    { timeoutMs: 30000, maxStdout: 65536 });
  expect(result).toEqual({ exit: 10, signal: null, stdout: Buffer.from("receipt\n") });
});

test("marks an hc JSON error without exposing its contents", async () => {
  const result = await invoke(process.execPath,
    ["-e", "process.stdout.write('receipt\\n');process.stderr.write(JSON.stringify({error:{kind:'status_mismatch',message:'private'}}));process.exitCode=10"], {},
    { timeoutMs: 30000, maxStdout: 65536 });
  expect(result).toEqual({ exit: 10, signal: null, stdout: Buffer.from("receipt\n"), hcError: "hc-error" });
});

test("recognizes an hc error whose message exceeds the stderr capture", async () => {
  const result = await invoke(process.execPath,
    ["-e", "process.stdout.write('receipt\\n');process.stderr.write(JSON.stringify({error:{kind:'unavailable',message:'x'.repeat(8192)}}));process.exitCode=10"], {},
    { timeoutMs: 30000, maxStdout: 65536 });
  expect(result).toEqual({ exit: 10, signal: null, stdout: Buffer.from("receipt\n"), hcError: "hc-error" });
});

test("refuses oversized stdout instead of returning a partial receipt", async () => {
  const result = await invoke(process.execPath, ["-e", "process.stdout.write('12345')"], {},
    { timeoutMs: 30000, maxStdout: 4 });
  expect(result).toEqual({ exit: null, signal: null, stdout: Buffer.alloc(0), hcError: "reply-too-large" });
});
