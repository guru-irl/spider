import { delimiter, dirname, isAbsolute, join } from "node:path";
import { validUnicode } from "@spider/db-core/roam/hlc";
import { isDeepStrictEqual } from "node:util";
import { createProcessPresence } from "@spider/herdr/sessions/presence";
import { processRestrictionArguments } from "@spider/herdr/sessions/registry";
import { inspectIdLock, localBootId } from "@spider/herdr/sessions/id-lock";
import { processStartIdentity } from "@spider/herdr/jobs/handoff";
import { MoveRefusal } from "./logical-path";
import type { MachineId } from "@spider/db-core/roam/types";
import { isMachineId } from "../machine-id";
import type { SessionId } from "./types";

/** A move cannot carry these options in the existing placement or protocol. */
export async function assertMovableToolLimits(root: string, sessionId: SessionId, file: string): Promise<void> {
  const lockRoot = join(root, "herdr");
  let args: string[];
  try {
    const lock = await inspectIdLock(lockRoot, sessionId), boot = await localBootId();
    if (!lock || !boot || lock.bootId !== boot || lock.pendingOperationId !== null ||
        processStartIdentity(lock.identity.pid) !== lock.identity.startIdentity) throw new Error("Unverified owner");
    const rows = (await createProcessPresence(lockRoot).list()).filter(row => row.pid === lock.identity.pid &&
      row.startIdentity === lock.identity.startIdentity && row.sessionId === String(sessionId) && row.sessionFile === file && row.kind === "top-level" && row.hcAddress);
    if (rows.length !== 1 || !rows[0].hcAddress) throw new Error("Unverified presence");
    args = await processRestrictionArguments(lockRoot, { ...lock.identity, sessionId, sessionFile: file, address: rows[0].hcAddress });
    if (!isDeepStrictEqual(await inspectIdLock(lockRoot, sessionId), lock) || processStartIdentity(lock.identity.pid) !== lock.identity.startIdentity)
      throw new Error("Owner changed");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "launch-prompt-unsupported")
      throw new MoveRefusal("unsupported-workspace", "A custom system prompt cannot be preserved safely. Nothing was stopped; resume manually with the same prompt.");
    if (error && typeof error === "object" && "code" in error && error.code === "launch-option-unsupported")
      throw new MoveRefusal("unsupported-workspace", "Custom launch options cannot be preserved safely. Nothing was stopped; resume manually with the same options.");
    throw new MoveRefusal("home-unavailable", "The session launch options cannot be verified. Nothing was stopped; keep the session open and restore its launch record before retrying.");
  }
  if (args.length) throw new MoveRefusal("unsupported-workspace", "This session has launch restrictions, including possible tool limits, that cannot be preserved by a move. Nothing was stopped; keep it on this machine or resume it manually with the same limits.");
}

const launchKey = "SPIDER_ROAM_V0_LAUNCH";
export type ManagedLaunch = { sessionId: SessionId; machineId: MachineId; homeEpoch: number };

function isManagedLaunch(value: unknown): value is ManagedLaunch {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3) return false;
  const { sessionId, machineId, homeEpoch } = value as Record<string, unknown>;
  return validUnicode(sessionId) && sessionId.length <= 4096 && !!sessionId.trim() && !/[\u0000-\u001f\u007f]/.test(sessionId) &&
    isMachineId(machineId) && typeof homeEpoch === "number" && Number.isSafeInteger(homeEpoch) && homeEpoch > 0;
}

/** Undefined is an unmarked launch; null is a supplied but invalid marker. */
export function consumeManagedLaunch(): ManagedLaunch | null | undefined {
  const raw = process.env[launchKey];
  if (raw === undefined) return undefined;
  delete process.env[launchKey];
  try {
    const value: unknown = JSON.parse(raw);
    return isManagedLaunch(value) ? value : null;
  } catch { return null; }
}

const systemPaths = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const absolute = (value: string): boolean => isAbsolute(value) && !/[\u0000-\u001f\u007f]/.test(value);

export function toolPath(value: string | undefined, node: string): string {
  // Ignore empty and relative entries: a relocated checkout is not a source
  // of executables. The node in the unit stays available to pi's shebang.
  return [...new Set([dirname(node), ...(value ?? "").split(delimiter), ...systemPaths].filter(absolute))].join(delimiter);
}

export function piLaunchArgv(pi: string, file: string, env: Readonly<NodeJS.ProcessEnv>, launch?: ManagedLaunch): string[] {
  // `hc run` sends an empty env map. `env` execs pi in the same PID and
  // preserves the terminal context inserted by the core. Never serialize
  // the service's full environment, provider keys, leases, or handoffs.
  const values = ["PATH", "PI_CODING_AGENT_DIR", "SPIDER_GLOBAL_ROOT", "PI_SUBAGENT_CHILD"].map(name => {
    const value = env[name];
    if (!value) throw new Error(`Missing ${name} for v0 pi launch`);
    return `${name}=${value}`;
  });
  if (env.SSH_AUTH_SOCK && absolute(env.SSH_AUTH_SOCK)) values.push(`SSH_AUTH_SOCK=${env.SSH_AUTH_SOCK}`);
  if (launch !== undefined) {
    const { sessionId, machineId, homeEpoch } = launch;
    const marker = { sessionId, machineId, homeEpoch };
    if (!isManagedLaunch(marker)) throw new Error("Invalid v0 managed launch");
    values.push(`${launchKey}=${JSON.stringify(marker)}`);
  }
  return ["/usr/bin/env", ...values, pi, "--session", file];
}
