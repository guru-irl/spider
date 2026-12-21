import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isMachineId } from "./machine-id";
import { strictFleetJson } from "./fleet-observe";
import type { FleetRun, FleetSpec, Reason } from "./fleet-record";
import type { PreconditionSource } from "./fleet-step";

type IO = { out(text: string): void; err(text: string): void };
type Ports = {
  openRun: typeof import("./fleet-record").openRun;
  advance: typeof import("./fleet-step").advance;
  fleetStatus: typeof import("./fleet-status").fleetStatus;
};
type Command = { op: "start" | "resume" | "status"; dir: string; spec?: string; receipt?: string };
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const reasons = new Set(["not-authorized", "incompatible", "deadline", "reservation-lost", "clock-uncertain",
  "record-invalid", "spec-changed", "revision-conflict", "receipt-conflict", "receipt-invalid", "writer-busy",
  "transition-invalid", "missing-reply", "unknown-effect", "explicit-failure", "evidence-conflict",
  "observation-missing", "stale", "owner-drift", "build-mismatch", "settings-mismatch", "health-failed", "unavailable"]);

function parse(args: readonly string[]): Command | null {
  const op = args[0];
  if (op !== "start" && op !== "resume" && op !== "status") return null;
  const values: Record<string, string> = {};
  for (let i = 1; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!["--run-dir", "--spec", "--receipt"].includes(key) || key in values || !value || value.startsWith("--")) return null;
    values[key] = value;
  }
  if (!values["--run-dir"] || (op === "start") !== !!values["--spec"] || op !== "resume" && values["--receipt"]) return null;
  return { op, dir: resolve(values["--run-dir"]), spec: values["--spec"], receipt: values["--receipt"] };
}

function owned(stat: { uid: number; mode: number }): boolean {
  return (typeof process.getuid !== "function" || stat.uid === process.getuid()) &&
    (process.platform === "win32" || (stat.mode & 0o077) === 0);
}
async function privateDir(path: string): Promise<void> {
  const s = await lstat(path);
  if (!s.isDirectory() || !owned(s) || await realpath(path) !== path) throw new Error("record-invalid");
}
async function privateFile(path: string, reason: string): Promise<Awaited<ReturnType<typeof open>>> {
  try {
    if (await realpath(path) !== path) throw new Error(reason);
    const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const s = await fd.stat();
      if (!s.isFile() || s.nlink !== 1 || !owned(s) || s.size < 1 || s.size > 1024 * 1024) throw new Error(reason);
      return fd;
    } catch (error) { await fd.close(); throw error; }
  } catch { throw new Error(reason); }
}
async function readSpec(file: string): Promise<FleetSpec> {
  const path = resolve(file);
  await privateDir(dirname(path));
  const fd = await privateFile(path, "record-invalid");
  try {
    const buffer = Buffer.alloc(1024 * 1024 + 1); let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await fd.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (!length || length > 1024 * 1024) throw new Error("record-invalid");
    return strictFleetJson(buffer.subarray(0, length)) as FleetSpec;
  } catch { throw new Error("record-invalid"); } finally { await fd.close(); }
}
async function receiptSelection(run: FleetRun, file: string): Promise<{ target: string; action: string; reference: string }> {
  try {
    const inbox = join(run.directory, "inbox"), path = resolve(file), reference = basename(path);
    if (dirname(path) !== inbox) throw new Error("receipt-invalid");
    await privateDir(inbox);
    const match = /^([0-9a-f-]{36})\.([0-9a-f-]{36})\.json$/.exec(reference);
    if (!match || !isMachineId(match[1]) || !uuid.test(match[2])) throw new Error("receipt-invalid");
    const fd = await privateFile(path, "receipt-invalid"); await fd.close();
    return { target: match[1], action: match[2], reference };
  } catch { throw new Error("receipt-invalid"); }
}
// Independent production observers are wired by the join; until then no effect may be scheduled.
const productionPreconditions: PreconditionSource = async () => {
  const missing = { ok: false as const, reason: "observation-missing" };
  return { census: { at: 0, homes: [] }, reservation: missing, authority: missing, inhibition: missing,
    reloadDrain: missing, compatibility: missing, routerHandoff: missing };
};
function report(run: FleetRun & { refusal?: Reason }, op: Command["op"], io: IO): number {
  if (!uuid.test(run.spec.run) || !Array.isArray(run.next) || !run.next.length) throw new Error("record-invalid");
  const done = run.next.filter(x => x === "done").length, hold = run.next.filter(x => x === "hold").length;
  const pending = run.next.length - done - hold;
  const code = run.refusal || hold ? 1 : pending ? 3 : 0;
  const outcome = code === 0 ? "success" : code === 1 ? "hold" : "pending";
  io.out(`${JSON.stringify({ version: 1, run: run.spec.run, phase: op, outcome, reason: run.refusal ?? (code === 0 ? "none" : code === 1 ? "unavailable" : "unknown-effect"), counts: { done, hold, pending } })}\n`);
  return code;
}

export async function runFleetWith(args: readonly string[], io: IO, ports: Ports): Promise<number> {
  const command = parse(args);
  if (!command) { io.err("usage\n"); return 2; }
  try {
    if (command.op === "status") return await ports.fleetStatus(command.dir, io);
    const spec = command.spec ? await readSpec(command.spec) : undefined;
    const run = await ports.openRun(command.dir, spec);
    const selection = command.receipt ? await receiptSelection(run, command.receipt) : undefined;
    return report(await ports.advance(run, selection, { preconditions: productionPreconditions }), command.op, io);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    io.err(`${reasons.has(message) ? message : "unavailable"}\n`); return 1;
  }
}

export async function runFleet(args: readonly string[], io: IO): Promise<number> {
  return runFleetWith(args, io, {
    openRun: async (...a) => (await import("./fleet-record")).openRun(...a),
    advance: async (...a) => (await import("./fleet-step")).advance(...a),
    fleetStatus: async (...a) => (await import("./fleet-status")).fleetStatus(...a),
  });
}
