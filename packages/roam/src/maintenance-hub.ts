import { withAdmission } from "./maintenance";
import { readAdmission } from "./deploy-admission";
import { safeCauseCode } from "./cause-codes";

type Parked = { stop(): Promise<void>; failed: Promise<never> };
function parked(): Parked {
  const timer = setInterval(() => {}, 2 ** 30);
  return { failed: new Promise<never>(() => {}), async stop() { clearInterval(timer); } };
}

// Error text can contain paths, credentials, or remote output. Only fixed messages
// and codes are safe to put in service logs; retain the cause chain without stacks.
export function serviceFailure(error: unknown): string {
  const names = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "LedgerUpgradeHold", "HerdrError", "SqliteError", "V0HubLockRefusal"]);
  const messages = new Set(["Maintenance state unreadable", "Maintenance generation unavailable", "Admission state unavailable",
    "Cannot prove the previous lock owner absent", "The operation lock is busy", "Cannot acquire a lock without a process start identity"]);
  const lockCodes = new Set(["lock-owner-uncertain", "lock-occupied", "invalid-lock-ticket", "process-identity-unavailable"]);
  const migrationCodes = new Set(["migration-required", "child-evidence", "root-evidence"]);
  const seen = new Set<unknown>();
  const details: string[] = [];
  for (let current = error; current && typeof current === "object" && !seen.has(current) && details.length < 4;) {
    seen.add(current);
    const value = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown; hold?: { code?: unknown } };
    const name = typeof value.name === "string" && names.has(value.name) ? value.name : "Error";
    const message = name === "LedgerUpgradeHold" ? "Ledger migration required" : typeof value.message === "string" && messages.has(value.message) ? value.message : "Details withheld";
    const code = safeCauseCode(value.code) ?? (typeof value.code === "string" && lockCodes.has(value.code) ? value.code : undefined) ??
      (name === "LedgerUpgradeHold" && typeof value.hold?.code === "string" && migrationCodes.has(value.hold.code) ? value.hold.code : undefined);
    details.push(`${name}: ${message}${code ? ` [${code}]` : ""}`);
    current = value.cause;
  }
  return details.length ? details.join("; caused by ") : "Error: Details withheld";
}

/** A denied launch remains parked until the service manager stops this process. */
export async function startServiceOrPark<T extends { stop(): Promise<void> }>(root: string, start: () => Promise<T>, log: (text: string) => void = text => { process.stderr.write(text); }): Promise<T | Parked> {
  const result = await withAdmission(root, async () => {
    const state = await readAdmission(root);
    if (state.state !== "valid") throw new Error("Admission state unavailable");
    return state.mode === "normal" ? start() : null;
  });
  if (!result.admitted || result.value === null) {
    log(`Service parked during ${result.admitted ? "deploy" : "maintenance"} until stopped.\n`);
    return parked();
  }
  return result.value;
}
export function startMaintenanceHub(root: string, start: () => Promise<{ stop(): Promise<void> }>, log?: (text: string) => void): Promise<{ stop(): Promise<void> }> {
  return startServiceOrPark(root, start, log);
}
