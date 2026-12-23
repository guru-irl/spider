/*
 * Derived from context-mode by Mert Koseoglu.
 * Copyright 2026 Mert Koseoglu. Licensed under the Elastic License 2.0.
 * Modified for spider. See ../LICENSE for the license terms.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { join, resolve } from "node:path";
import { MAX_SCRUB_BYTES, paths, scrubSecrets, type ProjectInfo } from "@spider/db-core";
import { privateBatchDirectory } from "@spider/db-core/roam/codec";

export function composeFetchCacheKey(source: string | undefined, url: string): string {
  return source === undefined ? url : `${source}::${url}`;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

function noFollowFlag(): number {
  return process.platform === "win32" ? 0 : (constants.O_NOFOLLOW ?? 0);
}

function unsafeDirectory(path: string, cause?: unknown): Error {
  return new Error(`Unsafe fetch cache directory: ${path}`, { cause });
}

function assertDirectory(path: string, info: Stats): void {
  const uid = process.getuid?.();
  if (!info.isDirectory() || info.isSymbolicLink() ||
      (process.platform !== "win32" && ((uid !== undefined && info.uid !== uid) || (info.mode & 0o022) !== 0))) {
    throw unsafeDirectory(path);
  }
}

function privateCacheDirectory(path: string): void {
  if (process.platform === "win32") {
    try {
      try { mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      assertDirectory(path, lstatSync(path));
    } catch (cause) { throw unsafeDirectory(path, cause); }
    return;
  }
  try {
    privateBatchDirectory(path);
    return;
  } catch (error) {
    // Existing directories may be non-writable by others without being 0700.
    let info: Stats;
    try { info = lstatSync(path); } catch { throw unsafeDirectory(path, error); }
    assertDirectory(path, info);
    let fd: number | undefined;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | noFollowFlag());
      assertDirectory(path, fstatSync(fd));
      fchmodSync(fd, 0o700);
    } catch (cause) { throw unsafeDirectory(path, cause); }
    finally { if (fd !== undefined) closeSync(fd); }
    try { privateBatchDirectory(path); } catch (cause) { throw unsafeDirectory(path, cause); }
  }
}

function prepareCacheDirectories(globalRoot: string, project: string): { root: string; cacheDir: string } {
  let root: string;
  try {
    mkdirSync(globalRoot, { recursive: true, mode: 0o700 });
    root = realpathSync(globalRoot);
    if (process.platform === "win32") {
      assertDirectory(root, lstatSync(root));
    } else {
      const fd = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | noFollowFlag());
      try {
        const info = fstatSync(fd);
        const uid = process.getuid?.();
        if (!info.isDirectory() || (uid !== undefined && info.uid !== uid)) throw unsafeDirectory(root);
        if ((info.mode & 0o022) !== 0) fchmodSync(fd, (info.mode & 0o7777) & ~0o022);
      } finally { closeSync(fd); }
    }
  } catch (cause) { throw unsafeDirectory(globalRoot, cause); }
  const cacheRoot = join(root, "fetch-cache");
  const cacheDir = join(cacheRoot, project);
  privateCacheDirectory(cacheRoot);
  privateCacheDirectory(cacheDir);
  return { root, cacheDir };
}

function readCache(path: string, ttl: number, force: boolean): string | undefined {
  if (process.platform === "win32") {
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Unsafe fetch cache file: ${path}`);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new Error(`Unsafe fetch cache file: ${path}`, { cause });
    }
  }
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | noFollowFlag() | (constants.O_NONBLOCK ?? 0)); }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Unsafe fetch cache file: ${path}`, { cause });
  }
  try {
    const info = fstatSync(fd);
    const uid = process.getuid?.();
    if (!info.isFile() || (process.platform !== "win32" && uid !== undefined && info.uid !== uid)) {
      throw new Error(`Unsafe fetch cache file: ${path}`);
    }
    if (!force && Date.now() - info.mtimeMs < ttl) {
      if (info.size > MAX_SCRUB_BYTES) throw new RangeError("Cached content exceeds 4 MiB; split it into smaller files.");
      let buffer = Buffer.allocUnsafe(Math.min(info.size + 1, MAX_SCRUB_BYTES + 1));
      let size = 0;
      while (true) {
        const n = readSync(fd, buffer, size, buffer.length - size, null);
        if (!n) break;
        size += n;
        if (size > MAX_SCRUB_BYTES) throw new RangeError("Cached content exceeds 4 MiB; split it into smaller files.");
        if (size === buffer.length) {
          const grown = Buffer.allocUnsafe(MAX_SCRUB_BYTES + 1);
          buffer.copy(grown);
          buffer = grown;
        }
      }
      return buffer.toString("utf8", 0, size);
    }
    return undefined;
  } finally { closeSync(fd); }
}

function writeCache(path: string, cacheDir: string, markdown: string): void {
  const temporary = join(cacheDir, `.${randomBytes(16).toString("hex")}.tmp`);
  let fd: number | undefined;
  let created = false;
  try {
    fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollowFlag(), 0o600);
    created = true;
    const info = fstatSync(fd);
    const uid = process.getuid?.();
    if (!info.isFile() || (process.platform !== "win32" && uid !== undefined && info.uid !== uid)) {
      throw new Error(`Unsafe fetch cache file: ${temporary}`);
    }
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, markdown, "utf-8");
    closeSync(fd);
    fd = undefined;
    readCache(path, 0, true);
    renameSync(temporary, path);
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (created) {
      try { unlinkSync(temporary); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
  }
}

export interface FetchResult {
  markdown: string;
  source: string;
  cached: boolean;
}

export async function fetchAndConvert(
  url: string,
  source?: string,
  opts?: { cwd?: string; project?: ProjectInfo; ttl?: number; force?: boolean },
): Promise<FetchResult> {
  for (const identity of [url, source]) {
    if (identity !== undefined && scrubSecrets(identity).text !== identity) throw new Error("Fetch URL or name contains a credential; remove it and try again.");
  }
  const project = resolve(opts?.project?.stateRoot ?? paths.projectRoot(opts?.cwd ?? process.cwd()));
  const projectKey = createHash("sha256").update(project).digest("hex");
  const { root, cacheDir } = prepareCacheDirectories(paths.globalRoot, projectKey);
  const key = composeFetchCacheKey(source, url);
  const cachePath = join(cacheDir, createHash("sha256").update(key).digest("hex") + ".md");
  const ttl = opts?.ttl ?? DEFAULT_TTL_MS;
  const eff = source ?? url;
  const cached = readCache(cachePath, ttl, opts?.force ?? false);
  if (cached !== undefined) {
    const markdown = scrubSecrets(cached).text;
    if (markdown !== cached) {
      prepareCacheDirectories(root, projectKey);
      writeCache(cachePath, cacheDir, markdown);
    }
    return { markdown, source: eff, cached: true };
  }

  const res = await fetch(url);
  const ct = res.headers.get("content-type") ?? "";
  const body = await res.text();
  let markdown: string;
  if (/html/i.test(ct) || /^\s*</.test(body)) {
    const spec = "turndown";
    const mod: any = await import(spec);
    const Turndown = mod.default ?? mod;
    markdown = new Turndown().turndown(body);
  } else {
    markdown = body;
  }

  if (Buffer.byteLength(markdown, "utf8") > MAX_SCRUB_BYTES) throw new RangeError("Fetched content exceeds 4 MiB; split it into smaller files.");
  markdown = scrubSecrets(markdown).text;
  prepareCacheDirectories(root, projectKey);
  writeCache(cachePath, cacheDir, markdown);
  return { markdown, source: eff, cached: false };
}
