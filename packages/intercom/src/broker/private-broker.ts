import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { INTERCOM_PROTOCOL_NAME, INTERCOM_PROTOCOL_VERSION } from "./paths.js";

interface PrivateBroker {
  path: string;
  directoryDev: number;
  directoryIno: number;
  socketDev: number;
  socketIno: number;
}

export function privateBroker(agentDir: string): PrivateBroker | null {
  if (!isAbsolute(agentDir) || resolve(agentDir) !== agentDir || realpathSync(agentDir) !== agentDir) return null;
  const agent = lstatSync(agentDir);
  const directoryPath = join(agentDir, "intercom");
  const directory = lstatSync(directoryPath);
  const socketPath = join(directoryPath, "broker.sock");
  const socket = lstatSync(socketPath);
  const owned = (uid: number) => typeof process.getuid !== "function" || uid === process.getuid();
  if (!agent.isDirectory() || agent.isSymbolicLink() || !owned(agent.uid) ||
      !directory.isDirectory() || directory.isSymbolicLink() || realpathSync(directoryPath) !== directoryPath ||
      !owned(directory.uid) || (directory.mode & 0o7777) !== 0o700 ||
      !socket.isSocket() || socket.isSymbolicLink() || !owned(socket.uid) || (socket.mode & 0o7777) !== 0o600) return null;
  return { path: socketPath, directoryDev: directory.dev, directoryIno: directory.ino, socketDev: socket.dev, socketIno: socket.ino };
}

export function samePrivateBroker(expected: PrivateBroker, current: PrivateBroker | null): boolean {
  return current !== null && current.directoryDev === expected.directoryDev && current.directoryIno === expected.directoryIno &&
    current.socketDev === expected.socketDev && current.socketIno === expected.socketIno;
}

export function isPrivateBrokerHealth(value: unknown, requestId: string, feature: string): boolean {
  if (!value || typeof value !== "object") return false;
  const health = value as Record<string, unknown>;
  return health.type === "health_ok" && health.requestId === requestId && health.protocol === INTERCOM_PROTOCOL_NAME &&
    health.version === INTERCOM_PROTOCOL_VERSION && health.implementation === "spider" &&
    Array.isArray(health.features) && health.features.includes(feature);
}

