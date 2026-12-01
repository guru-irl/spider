import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { paths } from "@spider/db-core";
import { scrubSecrets } from "@spider/memory/scanner";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { sessionIdOf } from "../session-context.js";

const LIMIT = 1024 * 1024;
const dir = () => join(paths.globalRoot, "logs", "warnings");
const logPath = (id: string) => /^[\w.-]+$/.test(id) ? join(dir(), `${id}.log`) : undefined;

// A reload swaps the extension module, not the live Pi session.
const KEY = Symbol.for("spider.background-warnings.v1");
const host = globalThis as typeof globalThis & { [KEY]?: { counts: Map<string, number>; changes: EventEmitter } };
const { counts, changes } = host[KEY] ??= { counts: new Map(), changes: new EventEmitter() };
changes.setMaxListeners(0);

type WarningContext = Partial<Pick<ExtensionContext, "mode" | "hasUI" | "sessionManager" | "ui">>;
const warningFooters = new WeakMap<object, { id: string; visible: () => boolean }>();

export function isParentTui(ctx: WarningContext): boolean {
  return ctx.mode === "tui" && process.env.PI_SUBAGENT_CHILD !== "1";
}

/** The usage footer registers only once Pi installs its component. */
export function registerWarningFooter(manager: object, id: string, visible: () => boolean): () => void {
  const footer = { id, visible };
  warningFooters.set(manager, footer);
  return () => { if (warningFooters.get(manager) === footer) warningFooters.delete(manager); };
}

export function unseenWarnings(id: string): number {
  return counts.get(id) ?? 0;
}

export function onWarningsChanged(id: string, listener: () => void): () => void {
  const event = `session:${id}`;
  changes.on(event, listener);
  return () => { changes.off(event, listener); };
}

function localTimestamp(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const local = new Date(date.getTime() + offset * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const hours = String(Math.floor(Math.abs(offset) / 60)).padStart(2, "0");
  const minutes = String(Math.abs(offset) % 60).padStart(2, "0");
  return `${local} ${offset < 0 ? "-" : "+"}${hours}:${minutes}`;
}

function formatRecord(text: string, source: string): Buffer {
  const safe = scrubSecrets(stripVTControlCharacters(text)).text.replace(/\r\n?|\u2028|\u2029/g, "\n");
  const record = Buffer.from(`${localTimestamp(new Date())} [${source}] ${safe.replaceAll("\n", "\n  ")}`);
  if (record.length < LIMIT / 2) return Buffer.concat([record, Buffer.from("\n")]);
  // Keep the latest warning even if its own text would take up the entire log.
  const suffix = Buffer.from(" ... [truncated]\n");
  let end = LIMIT / 2 - suffix.length;
  while ((record[end]! & 0xc0) === 0x80) end--;
  return Buffer.concat([record.subarray(0, end), suffix]);
}

function writeBytes(fd: number, bytes: Buffer): void {
  for (let written = 0; written < bytes.length;) {
    const n = writeSync(fd, bytes, written, bytes.length - written, null);
    if (!n) throw new Error("Could not write warning log bytes");
    written += n;
  }
}

function rotate(file: string, fd: number, size: number, record: Buffer): boolean {
  // Read only as much as can fit alongside the new record, starting at the
  // next complete record after the midpoint (not a continuation line).
  const split = Math.max(Math.ceil((size + record.length) / 2), size + record.length - LIMIT);
  const tail = Buffer.alloc(size - split + 1);
  const bytes = readSync(fd, tail, 0, tail.length, split - 1);
  let start = tail.indexOf(0x0a) + 1;
  while (start > 0 && tail[start] === 0x20) start = tail.indexOf(0x0a, start) + 1;
  const kept = start > 0 ? tail.subarray(start, bytes) : Buffer.alloc(0);
  const temp = `${file}.${randomUUID()}.new`;
  const out = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  let published = false;
  try {
    try { writeBytes(out, Buffer.concat([kept, record])); }
    finally { closeSync(out); }
    // Don't publish a snapshot already superseded by another writer.
    const current = fstatSync(fd);
    if (current.nlink !== 1 || current.size !== size) return false;
    renameSync(temp, file);
    published = true;
    return true;
  } finally { if (!published) unlinkSync(temp); }
}

function append(file: string, record: Buffer): boolean {
  const directory = dir();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory()) return false;
  if (process.platform !== "win32" && (info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) return false;
    if (process.platform !== "win32" && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    if (info.size + record.length > LIMIT) return rotate(file, fd, info.size, record);
    writeBytes(fd, record);
    // A racing rotation may have unlinked this descriptor's file.
    return fstatSync(fd).nlink === 1;
  } finally { closeSync(fd); }
}

/** Route a background warning from a live UI. Callers keep their existing headless paths. */
export function backgroundWarning(ctx: WarningContext, text: string, source: string): void {
  try {
    if (!ctx.hasUI) return;
    const id = sessionIdOf(ctx), file = logPath(id);
    const footer = isParentTui(ctx) && ctx.sessionManager && warningFooters.get(ctx.sessionManager);
    if (footer && footer.id === id && footer.visible() && file && append(file, formatRecord(text, source))) {
      counts.set(id, unseenWarnings(id) + 1);
      try { changes.emit(`session:${id}`); } catch { /* The warning is already saved. */ }
      return;
    }
  } catch { /* An unavailable log or footer must not drop the warning. */ }
  try { ctx.ui?.notify?.(text, "warning"); } catch { /* The session may have switched. */ }
}

function info(ctx: ExtensionContext, message: string): void {
  try { ctx.ui.notify(message, "info"); } catch { /* The session may have switched while opening the file. */ }
}

export async function openWarnings(pi: Pick<ExtensionAPI, "exec">, ctx: ExtensionContext): Promise<void> {
  let file: string | undefined;
  try {
    if (!ctx.hasUI) return;
    const id = sessionIdOf(ctx);
    file = logPath(id);
    // Clear only the warnings the user has seen so far, not any that arrive while the editor opens.
    if (counts.delete(id)) changes.emit(`session:${id}`);
    if (!file || !lstatSync(dir(), { throwIfNoEntry: false })?.isDirectory() || !lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      info(ctx, "No warnings have been logged for this session.");
      return;
    }
    const mac = process.platform === "darwin";
    const result = await pi.exec(mac ? "open" : "xdg-open", mac ? ["-t", file] : [file], { cwd: dir(), timeout: 5000 });
    // Some Linux back ends keep xdg-open attached to the editor until it exits.
    if ((process.platform === "linux" && result.killed && !result.truncated) || (result.code === 0 && !result.killed)) return;
  } catch { /* The default opener may be unavailable, especially on a remote machine. */ }
  if (file) info(ctx, `Could not open the warnings log. Read it at ${file}`);
}

export function registerWarningsCommand(pi: Pick<ExtensionAPI, "exec" | "on" | "registerCommand">): void {
  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason !== "reload") counts.delete(sessionIdOf(ctx));
  });
  pi.registerCommand("warnings", { description: "Open this session's background warnings log", handler: (_args, ctx) => openWarnings(pi, ctx) });
}
