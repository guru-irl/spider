import { createHash, randomBytes } from "node:crypto";
import { posix } from "node:path";
import { DEFAULT_LIMITS, type Peer } from "./contracts";
import { isMachineId } from "./machine-id";

const NONCE_BYTES = 32;
export const TRANSFER_READ_MAX_BYTES: number = NONCE_BYTES + 1;
export interface ProbeSlot { run: string; machine: string; directory: string }
/** Bind all calls to the same enrolled peer. The read adapter must cap input at
 * TRANSFER_READ_MAX_BYTES before buffering. Remove returns true only for confirmed absence. */
export interface ProbeFileRoute {
  put(path: string, bytes: Buffer): Promise<void>;
  read(path: string): Promise<Buffer>;
  remove(path: string): Promise<boolean>;
}
/** Token is the nonce SHA-256, not authority. `removed` is not a peer cleanup receipt. */
export interface PendingTransferCleanup { run: string; machine: string; path: string; token: string; removed: boolean }
type AttemptFailure = "transfer-write" | "transfer-read" | "transfer-mismatch";
export type TransferProbeResult =
  | { ok: true; provisional: true; cleanup: PendingTransferCleanup }
  | { ok: false; reason: "transfer-slot" | "transfer-nonce"; cleanup?: never }
  | { ok: false; reason: AttemptFailure; cleanup: PendingTransferCleanup };

function canonicalDirectory(value: unknown): value is string {
  return typeof value === "string" && value !== "/" && !value.endsWith("/") &&
    Buffer.byteLength(value) <= 4080 && posix.isAbsolute(value) && posix.normalize(value) === value &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

async function withFileDeadline<T>(start: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(start),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), DEFAULT_LIMITS.fileMs); }),
    ]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** The caller must verify the physical scratch root and exclusive, symlink-free
 * reservation. After any attempt it must settle in-flight operations and require
 * a matching peer cleanup receipt before reuse or readiness, even if removed. */
export async function probeTransfer(route: ProbeFileRoute, peer: Peer, slot: ProbeSlot,
  scratchRoot: string): Promise<TransferProbeResult> {
  if (!peer || !slot) return { ok: false, reason: "transfer-slot" };
  const { run, machine, directory } = slot;
  if (!isMachineId(peer.machineId) || machine !== peer.machineId ||
      typeof run !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(run) ||
      !canonicalDirectory(scratchRoot) || !canonicalDirectory(directory) ||
      !directory.startsWith(`${scratchRoot}/`))
    return { ok: false, reason: "transfer-slot" };
  const path = posix.join(directory, "nonce");
  let nonce: Buffer, token: string;
  try { nonce = randomBytes(NONCE_BYTES); token = createHash("sha256").update(nonce).digest("hex"); }
  catch { return { ok: false, reason: "transfer-nonce" }; }
  let reason: AttemptFailure = "transfer-write";
  let ok = false, removed = false, wrote = false;
  try {
    await withFileDeadline(() => route.put(path, Buffer.from(nonce)));
    wrote = true;
    reason = "transfer-read";
    const received = await withFileDeadline(() => route.read(path));
    ok = Buffer.isBuffer(received) && received.length === nonce.length && received.equals(nonce) &&
      createHash("sha256").update(received).digest("hex") === token;
    if (!ok) reason = "transfer-mismatch";
  } catch { /* The write may have arrived even when its reply is lost. */ }
  finally {
    try { removed = (await withFileDeadline(() => route.remove(path))) === true && wrote; }
    catch { /* Peer cleanup must settle the slot. */ }
  }
  const cleanup = { run, machine, path, token, removed };
  return ok ? { ok: true, provisional: true, cleanup } : { ok: false, reason, cleanup };
}
