import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { paths } from "@spider/db-core";
import { scrubSecrets } from "@spider/memory/scanner";
import { EventEmitter } from "node:events";
import { chmodSync, closeSync, constants, fchmodSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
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

function writeAt(fd: number, bytes: Buffer, position: number): void {
  for (let written = 0; written < bytes.length;) {
    written += writeSync(fd, bytes, written, bytes.length - written, position + written);
  }
}

function append(file: string, record: Buffer): boolean {
  const directory = dir();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const info = lstatSync(directory);
  if (!info.isDirectory()) return false;
  if (process.platform !== "win32" && (info.mode & 0o777) !== 0o700) chmodSync(directory, 0o700);
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) return false;
    if (process.platform !== "win32" && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    let position = info.size;
    if (info.size + record.length > LIMIT) {
      // Cut at the next complete record after the midpoint. Read only as much as
      // can fit alongside the new record, even if an old file exceeds the cap.
      const split = Math.max(Math.ceil((info.size + record.length) / 2), info.size + record.length - LIMIT);
      const tail = Buffer.alloc(info.size - split + 1);
      const bytes = readSync(fd, tail, 0, tail.length, split - 1);
      let start = tail.indexOf(0x0a) + 1;
      while (start > 0 && tail[start] === 0x20) start = tail.indexOf(0x0a, start) + 1;
      const kept = start > 0 ? tail.subarray(start, bytes) : Buffer.alloc(0);
      writeAt(fd, kept, 0);
      position = kept.length;
    }
    writeAt(fd, record, position);
    if (position !== info.size) ftruncateSync(fd, position + record.length);
    return true;
  } finally { closeSync(fd); }
}

/** Route a background warning from a live UI. Callers keep their existing headless paths. */
export function backgroundWarning(ctx: Partial<Pick<ExtensionContext, "hasUI" | "sessionManager">>, text: string, source: string): void {
  try {
    if (!ctx.hasUI) return;
    const id = sessionIdOf(ctx), file = logPath(id);
    if (!file || !append(file, formatRecord(text, source))) return;
    counts.set(id, unseenWarnings(id) + 1);
    changes.emit(`session:${id}`);
  } catch { /* Logging must not crash a background task or print over the transcript. */ }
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
    if (result.code === 0 && !result.killed) return;
  } catch { /* The default opener may be unavailable, especially on a remote machine. */ }
  if (file) info(ctx, `Could not open the warnings log. Read it at ${file}`);
}

export function registerWarningsCommand(pi: Pick<ExtensionAPI, "exec" | "registerCommand">): void {
  pi.registerCommand("warnings", { description: "Open this session's background warnings log", handler: (_args, ctx) => openWarnings(pi, ctx) });
}
