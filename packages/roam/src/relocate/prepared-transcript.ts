import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { previousDeviceNumbers } from "@spider/db-core/roam/scoped-prefix";
import { stageArtifact } from "../artifacts";
import { storedManifestLimits } from "../artifact-layout";
import type { Journal, Limits, Peer } from "../contracts";
import { inspectSessionSync } from "../session-file";
import { openStaging, verifyStagedFile } from "../staging";
import { fields, isStartupDigest, parseCheckpoint, parsePreparedCapture, preparedDeltaId, preparedDeltaLimit, preparedHeaderLimit } from "./journal";
import { createSessionStopStore } from "./session-stop-store";
import { MoveRefusal } from "./logical-path";
import { sameManagedHome } from "./home";
import type { ContextCapturedSession, ContextRelocatePlan, PreparedCaptureV1, PreparedRefV1, RelocateAdapterOptions, RelocateId, SettledHome } from "./types";

const digest = (stat: BigIntStats, dev: bigint | "") =>
  createHash("sha256").update([dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")).digest("hex");
/** macOS renumbers its volumes at restart, so a device number would make every parked transcript look changed. */
const generation = (stat: BigIntStats) => digest(stat, process.platform === "darwin" ? "" : stat.dev);
/** Generations saved by earlier releases still include the device number. */
function isGeneration(stat: BigIntStats, saved: string): boolean {
  if (saved === generation(stat) || saved === digest(stat, stat.dev)) return true;
  if (!/^[0-9a-f]{64}$/.test(saved) || stat.birthtimeNs === 0n) return false;
  for (const dev of previousDeviceNumbers(stat.dev)) if (saved === digest(stat, dev)) return true;
  return false;
}

function parkedStat(file: string): BigIntStats {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || realpathSync(file) !== file) throw new Error("Parked transcript is not a canonical regular file");
  return stat;
}

export const parkedGeneration = (file: string): string => generation(parkedStat(file));

function readAt(fd: number, start: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  for (let at = 0; at < length;) {
    const count = readSync(fd, bytes, at, length - at, start + at);
    if (!count) throw new Error("Prepared transcript ended during a checked read");
    at += count;
  }
  return bytes;
}

function scanRange(fd: number, start: number, end: number, consume: (bytes: Buffer) => void): void {
  for (let offset = start; offset < end;) {
    const bytes = readAt(fd, offset, Math.min(end - offset, 64 * 1024));
    consume(bytes);
    offset += bytes.length;
  }
}

function headerEnd(fd: number, size: number): number {
  const bytes = readAt(fd, 0, Math.min(size, preparedHeaderLimit));
  const end = bytes.indexOf(10) + 1;
  if (!end) throw new Error("Prepared transcript header exceeds its limit or is incomplete");
  return end;
}

/** Hold the descriptor, and reject a rename, truncation or rewrite before using its proof. */
function openTranscript(file: string) {
  const expected = parkedGeneration(file);
  // Nonblocking prevents a replaced FIFO from blocking before fstat can refuse it.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || generation(stat) !== expected) throw new Error("Prepared transcript changed while opening");
    return { fd, stat, size: Number(stat.size), generation: expected, check() {
      if (parkedGeneration(file) !== expected || generation(fstatSync(fd, { bigint: true })) !== expected)
        throw new Error("Prepared transcript changed while reading");
    }, close() { closeSync(fd); } };
  } catch (error) { closeSync(fd); throw error; }
}

function parkedBody(file: ReturnType<typeof openTranscript>, base: PreparedRefV1): number {
  if (!isGeneration(file.stat, base.generation)) throw new Error("Parked transcript generation changed");
  const start = headerEnd(file.fd, file.size);
  if (file.size - start !== base.bodyBytes || readAt(file.fd, file.size - 1, 1)[0] !== 10)
    throw new Error("Parked transcript body length changed");
  const body = createHash("sha256");
  scanRange(file.fd, start, file.size, bytes => body.update(bytes));
  if (body.digest("hex") !== base.bodySha256) throw new Error("Parked transcript body digest changed");
  file.check();
  return start;
}

export function assertParkedGeneration(file: string, base: PreparedRefV1): void {
  if (!isGeneration(parkedStat(file), base.generation)) throw new Error("Parked transcript generation changed");
}

export function assertParkedBody(file: string, base: PreparedRefV1): void {
  const parked = openTranscript(file);
  try { parkedBody(parked, base); } finally { parked.close(); }
}

const parkedDepartureAction = "relocate-parked-departure";

/** A bounded hint from an already selected source; never proof of its eventual cut. */
export function observePreparedSource(file: string, limits: Limits): { size: number; headerBytes: number } | null {
  try {
    const source = openTranscript(file);
    try {
      if (source.size > limits.sessionBytes) return null;
      const headerBytes = headerEnd(source.fd, source.size);
      source.check();
      return { size: source.size, headerBytes };
    } finally { source.close(); }
  } catch { return null; }
}

export function preparedRoute(peer: Peer): string {
  const { machineId, alias, node, pi, cli, core, globalRoot, agentDir, coreUnit } = peer;
  return createHash("sha256").update(JSON.stringify([machineId, alias, node, pi, cli, core, globalRoot, agentDir, coreUnit])).digest("hex");
}

export function assertParkedRoute(plan: ContextRelocatePlan, peers: readonly Peer[], handle?: Peer): void {
  const base = plan.preparedBase;
  if (!base) return;
  const { sourceMachine, route } = base.scope;
  if (handle && preparedRoute(handle) !== route || !peers.some(peer => peer.machineId === sourceMachine && preparedRoute(peer) === route))
    throw new MoveRefusal("home-conflict", "The enrolled source route changed after the parked return was selected.");
}

/** Capture candidate evidence while locked; only a completed hop can later authorize reuse. */
export function recordParkedDeparture(plan: ContextRelocatePlan, captured: ContextCapturedSession, observed: string,
  journal: Journal): void {
  const { file, size, sha256, historySha256 } = captured.session;
  const source = openTranscript(file);
  try {
    if (source.size !== size || source.generation !== observed) throw new Error("Parked departure changed during capture");
    const bodyBytes = size - headerEnd(source.fd, size);
    // The full staged artifact already matched the inspected transcript hash.
    if (!bodyBytes) throw new Error("Parked departure has no body");
    source.check();
    journal.record(plan.moveId, parkedDepartureAction, { generation: observed, bodyBytes, bodySha256: historySha256, sha256 });
  } finally { source.close(); }
}

function readParkedDeparture(departure: RelocateId, journal: Pick<Journal, "read">) {
  const rows = journal.read(departure);
  const saved = rows.findLast(row => row.action === "relocate-checkpoint");
  const done = rows.findLast(row => row.action === "done");
  const parked = rows.findLast(row => row.action === parkedDepartureAction);
  if (!saved || !done || !parked) return;
  const { plan, result, captured } = parseCheckpoint(saved.result.checkpoint);
  if (result?.disposition !== "relocated" || !isDeepStrictEqual(done.result.result, result) ||
      plan.version !== 1 || plan.moveId !== departure || !captured || !("sourceCuts" in captured)) return;
  const receipt = fields(parked.result, "generation", "bodyBytes", "bodySha256", "sha256");
  const session = captured.session;
  if (!isStartupDigest(receipt.generation) || typeof receipt.bodyBytes !== "number" || !Number.isSafeInteger(receipt.bodyBytes) ||
      receipt.bodyBytes < 1 || receipt.bodyBytes >= session.size || receipt.bodySha256 !== session.historySha256 || receipt.sha256 !== session.sha256) return;
  return { plan, committed: result.home, generation: receipt.generation, bodyBytes: receipt.bodyBytes, bodySha256: session.historySha256 };
}

/** Decide whether to ask for a tail observation using only the hub's records. */
export function hasParkedDeparture(source: SettledHome, options: RelocateAdapterOptions): boolean {
  if (!source.moveId) return false;
  try {
    const saved = readParkedDeparture(source.moveId, options.journal);
    return saved !== undefined && saved.committed.sessionId === source.sessionId && saved.committed.machineId === source.machineId;
  } catch { return false; }
}

/** A prior attempted departure, force-reassignment, or unproved later lifecycle transition is not a base. */
export function selectParkedBase(plan: ContextRelocatePlan, route: string, options: RelocateAdapterOptions): PreparedRefV1 | undefined {
  const { source, sourcePlacement, destinationPlacement, moveId } = plan;
  const departure = source.moveId;
  if (!departure || !destinationPlacement.nativeOrigin || destinationPlacement.machineId !== options.config.hubMachineId) return;
  try {
    const saved = readParkedDeparture(departure, options.journal);
    if (!saved || !isDeepStrictEqual(saved.plan.sourcePlacement, destinationPlacement) ||
        !isDeepStrictEqual(saved.plan.destinationPlacement, sourcePlacement)) return;
    const { committed, generation, bodyBytes, bodySha256 } = saved;
    if (!sameManagedHome(source, committed)) {
      const store = createSessionStopStore(options.globalDb), transition = store.current(source.sessionId);
      if (!transition || (transition.action !== "stop" && transition.action !== "start") ||
          !sameManagedHome(transition.committed, source) || transition.expected.epoch < committed.epoch ||
          transition.expected.moveId !== departure || transition.expected.machineId !== committed.machineId) return;
      const binding = store.operation(transition.operationId);
      if (binding?.action !== transition.action || !sameManagedHome(binding.committed, source) ||
          binding.request.homeEpoch !== transition.expected.epoch || binding.request.machineId !== source.machineId ||
          binding.request.sessionId !== source.sessionId) return;
    }
    const base: PreparedRefV1 = { kind: "parked", scope: { moveId, departure, sessionId: source.sessionId,
      historyMachine: sourcePlacement.historyMachine, sourceMachine: source.machineId, sourceEpoch: source.epoch,
      destinationMachine: destinationPlacement.machineId, route }, generation, bodyBytes, bodySha256 };
    assertParkedBody(destinationPlacement.file, base);
    return base;
  } catch { /* Missing or stale evidence leaves the pre-Stop legacy path available. */ }
}

/** Called with the stopped source's file and ID locks held. */
export async function capturePreparedDelta(plan: ContextRelocatePlan, captured: ContextCapturedSession, root: string,
  limits: Limits): Promise<PreparedCaptureV1> {
  const base = plan.preparedBase;
  if (!base) throw new Error("No prepared base was pinned");
  const source = openTranscript(captured.session.file);
  try {
    const end = source.size, start = headerEnd(source.fd, end), tail = start + base.bodyBytes;
    if (end !== captured.session.size || !Number.isSafeInteger(tail) || tail > end || end - base.bodyBytes > preparedDeltaLimit ||
        readAt(source.fd, tail - 1, 1)[0] !== 10) throw new Error("Prepared transcript cannot use the pinned range or exceeds the delta limit");
    const prefix = createHash("sha256"), whole = createHash("sha256");
    whole.update(readAt(source.fd, 0, start));
    scanRange(source.fd, start, tail, bytes => { prefix.update(bytes); whole.update(bytes); });
    if (prefix.digest("hex") !== base.bodySha256) throw new Error("Prepared source prefix does not match the parked body");
    scanRange(source.fd, tail, end, bytes => whole.update(bytes));
    if (whole.digest("hex") !== captured.session.sha256) throw new Error("Prepared source differs from the frozen capture");
    source.check();
    const delta = await stageArtifact(captured.session.file, "session", limits, { root, artifactId: preparedDeltaId(plan.moveId),
      ranges: [{ start: 0, end: start }, { start: tail, end }] });
    source.check();
    return parsePreparedCapture({ base, sourceHeaderBytes: start, delta }, plan, captured);
  } finally { source.close(); }
}

/** Reconstitute the original manifest in normal staging, never in the Pi directory. */
export async function rebuildPreparedArtifact(plan: ContextRelocatePlan, captured: ContextCapturedSession, prepared: PreparedCaptureV1,
  deltaFile: string, root: string, limits: Limits): Promise<string> {
  const { base, sourceHeaderBytes, delta } = prepared;
  const full = captured.transcriptArtifact;
  verifyStagedFile(deltaFile, delta);
  const parked = openTranscript(plan.destinationPlacement.file);
  try {
    const start = parkedBody(parked, base);
    const incoming = openTranscript(deltaFile);
    try {
      if (headerEnd(incoming.fd, incoming.size) !== sourceHeaderBytes) throw new Error("Prepared source header changed");
      const store = openStaging(root, plan.destinationPlacement.machineId, storedManifestLimits(full, limits));
      try {
        store.declare(full, `${plan.moveId}-rebuild-session`);
        const missing = new Set(store.missing(full));
        const bodyEnd = sourceHeaderBytes + base.bodyBytes;
        let offset = 0;
        for (const chunk of full.chunks) {
          const end = offset + chunk.rawLength;
          if (missing.has(chunk.index)) {
            const parts: Buffer[] = [];
            if (offset < sourceHeaderBytes) parts.push(readAt(incoming.fd, offset, Math.min(end, sourceHeaderBytes) - offset));
            if (offset < bodyEnd && end > sourceHeaderBytes) {
              const from = Math.max(offset, sourceHeaderBytes);
              parts.push(readAt(parked.fd, start + from - sourceHeaderBytes, Math.min(end, bodyEnd) - from));
            }
            if (end > bodyEnd) {
              const from = Math.max(offset, bodyEnd);
              parts.push(readAt(incoming.fd, from - base.bodyBytes, end - from));
            }
            store.receive(full, chunk.index, Buffer.concat(parts, chunk.rawLength));
          }
          offset = end;
        }
        parked.check(); incoming.check();
        const file = store.assemble(full);
        verifyStagedFile(file, full);
        const { session } = captured, observed = inspectSessionSync(file, session.sessionId, limits);
        const evidence = ({ cwd, leaf, size, sha256, historySha256 }: typeof session) => ({ cwd, leaf, size, sha256, historySha256 });
        if (!isDeepStrictEqual(evidence(observed), evidence(session))) throw new Error("Rebuilt transcript differs from the frozen capture");
        return file;
      } finally { store.close(); }
    } finally { incoming.close(); }
  } finally { parked.close(); }
}
