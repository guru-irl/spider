import { posix } from "node:path";
import { isRoamUuid } from "@spider/db-core/roam/codec";

export const syncedFolderSettingsName = "synced-folder.json";
export const syncedFolderSettingsLimit: number = 64 * 1024;

export interface ApprovedAccount {
  readonly tenantId: string;
  readonly accountId: string;
  readonly folderId: string;
}

export interface EnabledSyncedFolderSettings {
  readonly version: 1;
  readonly enabled: true;
  readonly role: "hub" | "box";
  /** The provider-registered root, not a discovered directory or a shell path. */
  readonly localRoot: string;
  readonly mountRoot: string;
  readonly rootIdentity: string;
  readonly approved: ApprovedAccount;
  readonly destinations: readonly {
    readonly enrollmentId: string;
    readonly directory: string;
    readonly identity: string;
  }[];
}

export type SyncedFolderSettings = EnabledSyncedFolderSettings | { readonly version: 1; readonly enabled: false };

function invalid(): never { throw new Error("Invalid synced folder settings"); }
function fields(input: unknown, names: readonly string[]): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).length !== names.length || !names.every(name => Object.hasOwn(input, name))) invalid();
  return input as Record<string, unknown>;
}
function text(input: unknown, max: number): string {
  if (typeof input !== "string" || !input || input.length > max || /[\u0000-\u001f\u007f]/.test(input) || input.trim() !== input) invalid();
  return input;
}
function absolute(input: unknown): string {
  const value = text(input, 4096);
  if (!posix.isAbsolute(value) || value !== posix.resolve(value) || value.split("/").length > 65 || /[\\:]/.test(value)) invalid();
  return value;
}
function identity(input: unknown): string {
  const value = text(input, 41);
  if (!/^(?:0|[1-9]\d{0,19}):[1-9]\d{0,19}$/.test(value)) invalid();
  return value;
}

export function parseSyncedFolderSettings(input: unknown): SyncedFolderSettings {
  if (input && typeof input === "object" && "enabled" in input && input.enabled === false) {
    const row = fields(input, ["version", "enabled"]);
    if (row.version !== 1) invalid();
    return { version: 1, enabled: false };
  }
  const row = fields(input, ["version", "enabled", "role", "localRoot", "mountRoot", "rootIdentity", "approved", "destinations"]);
  if (row.version !== 1 || row.enabled !== true || row.role !== "hub" && row.role !== "box") invalid();
  const localRoot = absolute(row.localRoot), mountRoot = absolute(row.mountRoot);
  if (localRoot === "/" || localRoot === mountRoot || (mountRoot !== "/" && !localRoot.startsWith(`${mountRoot}/`))) invalid();
  const account = fields(row.approved, ["tenantId", "accountId", "folderId"]);
  const approved = Object.freeze({ tenantId: text(account.tenantId, 512), accountId: text(account.accountId, 512), folderId: text(account.folderId, 512) });
  if (!Array.isArray(row.destinations) || row.destinations.length < 1 || row.destinations.length > 64 ||
      (row.role === "box" && row.destinations.length !== 1)) invalid();
  const ids = new Set<string>(), directories: string[] = [], identities = new Set([identity(row.rootIdentity)]);
  const destinations = Array.from(row.destinations, item => {
    const target = fields(item, ["enrollmentId", "directory", "identity"]);
    const { enrollmentId } = target, directory = text(target.directory, 512), parts = directory.split("/"), pin = identity(target.identity);
    const canonical = directory.toLowerCase();
    if (!isRoamUuid(enrollmentId) || enrollmentId !== enrollmentId.toLowerCase() || ids.has(enrollmentId) || identities.has(pin) ||
        parts.length < 2 || parts.length > 8 || parts.some(part => !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(part)) ||
        directories.some(other => other === canonical || other.startsWith(`${canonical}/`) || canonical.startsWith(`${other}/`))) invalid();
    ids.add(enrollmentId); identities.add(pin); directories.push(canonical);
    return Object.freeze({ enrollmentId, directory, identity: pin });
  });
  return Object.freeze({ version: 1, enabled: true, role: row.role, localRoot, mountRoot, rootIdentity: identity(row.rootIdentity),
    approved, destinations: Object.freeze(destinations) });
}
