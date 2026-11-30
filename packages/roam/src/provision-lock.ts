import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { assertTestConfigPath } from "@spider/db-core";
import { withProcessLock, type ProcessLockOptions } from "@spider/herdr/sessions/registry";
import { isMachineId } from "./machine-id";
import { isV0Alias } from "./relocate/intercom-routes";

export type ProvisionLock = <T>(machineId: string, work: () => Promise<T>) => Promise<T>;

function verifiedDirectory(globalRoot: string): string {
  const root = join(globalRoot, "roam");
  assertTestConfigPath(root);
  if (!isAbsolute(globalRoot) || resolve(globalRoot) !== realpathSync(globalRoot) || realpathSync(root) !== root) throw new Error("Unsafe roaming root");
  const info = lstatSync(root);
  if (!info.isDirectory() || info.isSymbolicLink() || typeof process.getuid === "function" && info.uid !== process.getuid() ||
      process.platform !== "win32" && (info.mode & 0o7777) !== 0o700) throw new Error("Unsafe roaming root");
  return root;
}

/** An alias has one install or replay, even across a change of UUID. */
export function createProvisionAliasLock(globalRoot: string, options: ProcessLockOptions = {}): ProvisionLock {
  const root = verifiedDirectory(globalRoot);
  return async <T>(alias: string, work: () => Promise<T>): Promise<T> => {
    if (!isV0Alias(alias)) throw new Error("invalid-provision-arguments");
    return withProcessLock(root, `provision-alias:${alias.toLowerCase()}`, work, options);
  };
}

/** The installer serializes writes to the same machine identity. */
export function createProvisionLock(globalRoot: string, options: ProcessLockOptions = {}): ProvisionLock {
  const root = verifiedDirectory(globalRoot);
  return async <T>(machineId: string, work: () => Promise<T>): Promise<T> => {
    if (!isMachineId(machineId)) throw new Error("Invalid target identity");
    return withProcessLock(root, `provision:${machineId}`, work, options);
  };
}
