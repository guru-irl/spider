import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { dashboardLabel } from "./dashboard-identities.js";

const MAX_FILE = 1024 * 1024, MAX_TEXT = 160;
export const modelNamesFile = (ledgerFile: string): string => join(dirname(ledgerFile), "usage-model-names.json");
type Registry = Pick<ExtensionContext["modelRegistry"], "getAll">;
function readSnapshot(fd: number, size: number): string {
  const buffer = Buffer.alloc(size + 1);
  let length = 0, count: number;
  while (length < buffer.length && (count = readSync(fd, buffer, length, buffer.length - length, length)) > 0) length += count;
  if (length !== size) throw new Error("snapshot changed while reading");
  return buffer.subarray(0, length).toString("utf8");
}

/** Best effort: names must never prevent the host from starting. */
export function writeModelNames(file: string, registry: Registry): void {
  if (process.env.PI_SUBAGENT_CHILD === "1") return;
  let temporary: string | undefined;
  try {
    const entries = registry.getAll().flatMap(model => {
      const key = `${model.provider}/${model.id}`;
      const name = stripTerminalSequences(model.name).replace(/[\x00-\x1f\x7f]/g, " ").trim();
      return key.length <= MAX_TEXT && name.length > 0 && name.length <= MAX_TEXT ? [[key, name] as const] : [];
    }).sort(([a], [b]) => a.localeCompare(b));
    const content = JSON.stringify(Object.fromEntries(entries));
    if (Buffer.byteLength(content) > MAX_FILE) return;
    let existing: number | undefined;
    try {
      existing = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      const stat = fstatSync(existing);
      if (stat.isFile() && stat.size <= MAX_FILE && readSnapshot(existing, stat.size) === content) return;
    } catch { /* Create or replace. */ }
    finally { if (existing !== undefined) closeSync(existing); }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    temporary = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
    renameSync(temporary, file); temporary = undefined;
  } catch { /* A missing or unwritable snapshot only loses display names. */ }
  finally { if (temporary) try { unlinkSync(temporary); } catch { /* Best effort cleanup. */ } }
}

/** Open and validate the untrusted file at the server boundary, caching by identity and mtime. */
export function createModelNamesReader(file: string): (ids: Iterable<string>) => Record<string, string> {
  let signature = "", names = new Map<string, string>(), unqualified = new Map<string, string | null>();
  function load(): void {
    let fd: number | undefined;
    try {
      fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_FILE) throw new Error("invalid snapshot");
      const next = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      if (next === signature) return;
      const parsed: unknown = JSON.parse(readSnapshot(fd, stat.size));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("invalid snapshot");
      const valid = new Map<string, string>(), short = new Map<string, string | null>();
      for (const [key, value] of Object.entries(parsed)) {
        const slash = key.indexOf("/");
        if (slash < 1 || slash === key.length - 1 || key.length > MAX_TEXT || typeof value !== "string" || !value.trim() || value.length > MAX_TEXT) continue;
        const safe = dashboardLabel("model", value);
        if (!safe) continue;
        valid.set(key, safe);
        const id = key.slice(slash + 1), previous = short.get(id);
        short.set(id, previous === undefined || previous === safe ? safe : null);
      }
      names = valid; unqualified = short; signature = next;
    } catch { signature = ""; names = new Map(); unqualified = new Map(); }
    finally { if (fd !== undefined) try { closeSync(fd); } catch { /* Best effort cleanup. */ } }
  }
  return ids => {
    load();
    const result = Object.create(null) as Record<string, string>;
    for (const id of ids) {
      const name = names.get(id) ?? unqualified.get(id);
      if (name) result[id] = name;
    }
    return result;
  };
}
