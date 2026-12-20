import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "./machine-id";

export type Observation = { action: string; target: MachineId; at: number; job: string; digest: string; facts: Readonly<Record<string, unknown>> };
export type ManagedReadback = { read(target: MachineId, id: string, intentAt: number): Promise<{job: string; bytes: Buffer; sha256: string; spec: {sha256: string; releaseSha256: string; roster: readonly MachineId[]}}> };
const uuid = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(x);
const digest = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
const integer = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const text = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 4096;
const hash = (x: string | Buffer) => createHash("sha256").update(x).digest("hex");
function fail(code: string): never { throw new Error(code); }
const obj = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x);
const shape = (x: unknown, required: string[], optional: string[] = []): x is Record<string, unknown> =>
  obj(x) && required.every(k => Object.hasOwn(x, k)) && Object.keys(x).every(k => required.includes(k) || optional.includes(k));
/** Parse bounded JSON without losing duplicate object members or invalid UTF-8. */
export function strictFleetJson(bytes: Buffer): unknown {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new SyntaxError("BOM");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const result: unknown = JSON.parse(source);
  let i = 0;
  const space = () => { while (i < source.length && /[\t\n\r ]/.test(source[i])) i++; };
  const string = (): string => {
    const start = i++;
    while (i < source.length) {
      if (source[i] === "\\") { i += 2; continue; }
      if (source[i++] === '"') return JSON.parse(source.slice(start, i)) as string;
    }
    throw new SyntaxError("string");
  };
  const value = (): void => {
    space();
    if (source[i] === '"') { string(); return; }
    if (source[i] === "{") {
      i++; space(); const keys = new Set<string>();
      if (source[i] === "}") { i++; return; }
      while (true) {
        space(); const key = string();
        if (keys.has(key)) throw new SyntaxError("duplicate key");
        keys.add(key); space(); i++; value(); space();
        if (source[i++] === "}") return;
      }
    }
    if (source[i] === "[") {
      i++; space(); if (source[i] === "]") { i++; return; }
      while (true) { value(); space(); if (source[i++] === "]") return; }
    }
    while (i < source.length && !/[\t\n\r ,\]}]/.test(source[i])) i++;
  };
  value();
  return result;
}
function parse(bytes: Buffer): unknown {
  try { return strictFleetJson(bytes); }
  catch { return fail("evidence-conflict"); }
}
function directory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path ||
      (process.getuid && stat.uid !== process.getuid()) || (stat.mode & 0o7777) !== 0o700) fail("evidence-conflict");
}
function readFile(path: string, maximum: number): {bytes: Buffer; at: number} {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.nlink !== 1 || (process.getuid && s.uid !== process.getuid()) ||
        (s.mode & 0o7777) !== 0o600 || !integer(s.size) || s.size > maximum) fail("evidence-conflict");
    const buf = Buffer.alloc(s.size + 1); let pos = 0;
    while (pos < buf.length) { const n = readSync(fd, buf, pos, buf.length - pos, pos); if (!n) break; pos += n; }
    const end = fstatSync(fd);
    if (pos !== s.size || end.size !== s.size || end.mtimeMs !== s.mtimeMs || end.ctimeMs !== s.ctimeMs) fail("evidence-conflict");
    return { bytes: buf.subarray(0, pos), at: Math.floor(s.mtimeMs) };
  } finally { closeSync(fd); }
}
function reason(error: unknown): never {
  if (error instanceof Error && ["observation-missing", "evidence-conflict", "stale"].includes(error.message)) throw error;
  if (obj(error) && error.code === "ENOENT") fail("observation-missing");
  if (obj(error) && ["ELOOP", "ENOTDIR"].includes(error.code as string)) fail("evidence-conflict");
  fail("unavailable");
}

/** The detached controller must publish the pin before starting the capture job. */
export function managedReadback(directoryPath: string): ManagedReadback {
  return { async read(target, id, intentAt) {
    try {
      if (!isAbsolute(directoryPath) || resolve(directoryPath) !== directoryPath || !isMachineId(target) || !uuid(id) || !integer(intentAt)) fail("evidence-conflict");
      const observations = join(directoryPath, "observations");
      directory(directoryPath); directory(observations);
      const specBytes = readFile(join(directoryPath, "spec.json"), 1024 * 1024).bytes;
      const spec = parse(specBytes);
      if (!obj(spec) || spec.version !== 1 || !uuid(spec.run) || !digest(spec.releaseSha256) ||
          !Array.isArray(spec.machines) || !spec.machines.every(isMachineId) ||
          new Set(spec.machines).size !== spec.machines.length || !spec.machines.includes(target)) fail("evidence-conflict");
      const pin = parse(readFile(join(observations, `${id}.pin.json`), 16384).bytes);
      if (!shape(pin, ["version", "run", "action", "target", "job", "intentAt"]) || pin.version !== 1 ||
          pin.run !== spec.run || pin.action !== id || pin.target !== target || pin.intentAt !== intentAt || !text(pin.job)) fail("evidence-conflict");
      const capture = readFile(join(observations, `${id}.capture`), 1024 * 1024);
      if (capture.at < intentAt) fail("stale");
      const captured = parse(capture.bytes);
      if (!obj(captured) || captured.run !== spec.run) fail("evidence-conflict");
      return { job: pin.job as string, bytes: capture.bytes, sha256: hash(capture.bytes),
        spec: { sha256: hash(specBytes), releaseSha256: spec.releaseSha256, roster: spec.machines as MachineId[] } };
    } catch (error) { return reason(error); }
  } };
}
const steps = ["preflight", "backup", "delivery", "pause", "stop", "install", "verify", "resume", "adoption"];
const fields = ["releaseSha256", "settingsSha256", "filesSha256", "shimSha256", "pointerSha256", "launchSha256"];
function validOwner(x: unknown): boolean { return x === null || (shape(x, ["pid", "birth"]) && integer(x.pid) && x.pid > 0 && text(x.birth)); }
function validHome(x: unknown, machines: readonly MachineId[]): boolean {
  return shape(x, ["sessionId", "machine", "epoch", "owner", "role", "build"]) && text(x.sessionId) &&
    typeof x.machine === "string" && machines.includes(x.machine) && integer(x.epoch) && validOwner(x.owner) &&
    ["ordinary", "router", "controller"].includes(x.role as string) && (x.build === null || text(x.build));
}
export function validJob(x: unknown): x is import("./maintenance-jobs").Job {
  if (!shape(x, ["mode", "label", "definitionSha256", "node", "path", "active", "pid", "birth"])) return false;
  return ["hub", "hub-v0", "supervisor", "supervisor-v0"].includes(x.mode as string) && text(x.label) &&
    digest(x.definitionSha256) && text(x.node) && (text(x.path) || x.active === false && x.path === "") &&
    (x.active === false ? x.pid === null && x.birth === null : x.active === true && integer(x.pid) && x.pid > 0 && text(x.birth));
}
function facts(input: unknown, spec: {sha256: string; roster: readonly MachineId[]}): Record<string, unknown> {
  if (!shape(input, ["run", "step", "revision"], [...fields, "native", "health", "censusAt", "homes", "jobs", "retain"]) ||
      !uuid(input.run) || !steps.includes(input.step as string) || !integer(input.revision)) fail("evidence-conflict");
  for (const field of fields) if (Object.hasOwn(input, field) && !digest(input[field])) fail("evidence-conflict");
  if (Object.hasOwn(input, "native") && (!shape(input.native, ["ok", "launchSha256"]) || typeof input.native.ok !== "boolean" || !digest(input.native.launchSha256))) fail("evidence-conflict");
  if (Object.hasOwn(input, "health") && (!shape(input.health, ["doctor", "sync", "status"]) ||
      !["ok", "warn", "fail"].includes(input.health.doctor as string) || !["ok", "fail"].includes(input.health.sync as string) || !["ok", "fail"].includes(input.health.status as string))) fail("evidence-conflict");
  if (Object.hasOwn(input, "censusAt") && !integer(input.censusAt)) fail("evidence-conflict");
  if (Object.hasOwn(input, "homes") && (!Array.isArray(input.homes) || !input.homes.every(x => validHome(x, spec.roster)))) fail("evidence-conflict");
  if (Object.hasOwn(input, "jobs") && (!Array.isArray(input.jobs) || !input.jobs.every(validJob))) fail("evidence-conflict");
  if (Object.hasOwn(input, "retain") && (!shape(input.retain, ["sessionId", "pid", "birth", "authoritySha256"]) || !text(input.retain.sessionId) || !integer(input.retain.pid) || input.retain.pid === 0 || !text(input.retain.birth) || !digest(input.retain.authoritySha256))) fail("evidence-conflict");
  return { ...input, specSha256: spec.sha256 };
}
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => obj(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}
export async function observeAction(target: MachineId, action: string, intentAt: number, source: ManagedReadback): Promise<Observation> {
  try {
    if (!isMachineId(target) || !uuid(action) || !integer(intentAt)) fail("evidence-conflict");
    const result = await source.read(target, action, intentAt);
    const spec = result.spec;
    if (!spec || !digest(spec.sha256) || !digest(spec.releaseSha256) || !Array.isArray(spec.roster) ||
        !spec.roster.every(isMachineId) || new Set(spec.roster).size !== spec.roster.length || !spec.roster.includes(target) || !text(result.job) ||
        !Buffer.isBuffer(result.bytes) || result.bytes.length > 1024 * 1024 || !digest(result.sha256) || hash(result.bytes) !== result.sha256) fail("evidence-conflict");
    const at = Date.now();
    if (!integer(at) || at < intentAt) fail("stale");
    const normalized = facts(parse(result.bytes), spec);
    return { target, action, at, job: result.job, facts: normalized, digest: hash(canonical(normalized) + "\n") };
  } catch (error) { return reason(error); }
}
