import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parseConfig, withoutWorkspaceLimit } from "./config";
import type { RoamConfig } from "./contracts";

// Only a verified local identity can authorize dispatch. Keep its source out of
// JSON and enrollment comparisons, including when projecting a live view.
interface PeerPolicySource { file: string; reload(): RoamConfig }
const sources = new WeakMap<RoamConfig, PeerPolicySource>();
export function peerPolicySource(config: RoamConfig): PeerPolicySource | undefined { return sources.get(config); }

/** Project the same authority onto a live or revocation-filtered view, not a new roster. */
export function withPeerPolicy(source: RoamConfig, view: RoamConfig): RoamConfig {
  const local = sources.get(source);
  if (local) sources.set(view, local);
  return view;
}

/** Observe the configured machine without repairing permissions or creating files. */
export function readLocalRoamIdentity(root: string, guard?: (file: string) => void): RoamConfig {
  if (!isAbsolute(root) || resolve(root) !== realpathSync(root)) throw new Error("Unsafe roaming root");
  const directory = join(root, "roam"), configFile = join(directory, "config.json"), identityFile = join(directory, "machine.json");
  guard?.(configFile); guard?.(identityFile);
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.isSymbolicLink() || realpathSync(directory) !== directory ||
      typeof process.getuid === "function" && dir.uid !== process.getuid() ||
      process.platform !== "win32" && (dir.mode & 0o777) !== 0o700) throw new Error("Unsafe roaming directory");
  const configFd = openSync(configFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let config: RoamConfig;
  try {
    const stat = fstatSync(configFd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024 || typeof process.getuid === "function" && stat.uid !== process.getuid() ||
        process.platform !== "win32" && (stat.mode & 0o7777) !== 0o600) throw new Error("Unsafe roaming configuration");
    const input: unknown = JSON.parse(readFileSync(configFd, "utf8"));
    config = parseConfig(withoutWorkspaceLimit(input, true));
  } finally { closeSync(configFd); }
  const fd = openSync(identityFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 ||
        typeof process.getuid === "function" && stat.uid !== process.getuid() ||
        process.platform !== "win32" && (stat.mode & 0o777) !== 0o600) throw new Error("Unsafe machine identity");
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value) || (value as { machineId?: unknown }).machineId !== config.machineId)
      throw new Error("Machine identity does not match configuration");
  } finally { closeSync(fd); }
  if (config.role === "hub") sources.set(config, {
    file: join(directory, "peer-policy.json"), reload: () => readLocalRoamIdentity(root, guard),
  });
  return config;
}
