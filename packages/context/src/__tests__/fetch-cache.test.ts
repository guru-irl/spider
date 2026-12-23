import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { paths } from "@spider/db-core";
import { fetchAndConvert } from "../fetch";

let fixture: string | undefined;
const cacheRoot = join(paths.globalRoot, "fetch-cache");

function repo(name = "repo"): string {
  fixture ??= mkdtempSync(join(paths.globalRoot, "fetch-fixture-"));
  const directory = join(fixture, name);
  mkdirSync(directory);
  execFileSync("git", ["init", "--quiet", directory]);
  return directory;
}

function entryName(url: string): string {
  return `${createHash("sha256").update(url).digest("hex")}.md`;
}

function onlyCacheDirectory(): string {
  const projects = readdirSync(cacheRoot);
  expect(projects).toHaveLength(1);
  return join(cacheRoot, projects[0]);
}

function response(text: string): Response {
  return new Response(text, { headers: { "content-type": "text/plain" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(cacheRoot, { recursive: true, force: true });
  if (fixture) rmSync(fixture, { recursive: true, force: true });
  fixture = undefined;
});

describe("fetch cache", () => {
  it("redacts downloaded pages and old cache hits before returning or caching them", async () => {
    const cwd = repo();
    const url = "https://example.test/secret-page.txt";
    const secret = "ghp_" + "x".repeat(20);
    vi.stubGlobal("fetch", vi.fn(async () => response(`<p>hello ${secret}</p>`)));
    const first = await fetchAndConvert(url, undefined, { cwd });
    const cache = join(onlyCacheDirectory(), entryName(url));
    expect(first.markdown).not.toContain(secret);
    expect(readFileSync(cache, "utf8")).not.toContain(secret);
    writeFileSync(cache, `old ${secret}`);
    const hit = await fetchAndConvert(url, undefined, { cwd });
    expect(hit.cached).toBe(true);
    expect(hit.markdown).not.toContain(secret);
    expect(readFileSync(cache, "utf8")).not.toContain(secret);
  });

  it("rejects oversized downloads and cache entries without writing a prefix", async () => {
    const cwd = repo();
    const url = "https://example.test/large.txt";
    vi.stubGlobal("fetch", vi.fn(async () => response("x".repeat(4 * 1024 * 1024 + 1))));
    await expect(fetchAndConvert(url, undefined, { cwd })).rejects.toThrow(/4 MiB.*split/i);
    const cache = join(onlyCacheDirectory(), entryName(url));
    expect(existsSync(cache)).toBe(false);
    writeFileSync(cache, "y".repeat(4 * 1024 * 1024 + 1));
    await expect(fetchAndConvert(url, undefined, { cwd })).rejects.toThrow(/4 MiB.*split/i);
    expect(statSync(cache).size).toBe(4 * 1024 * 1024 + 1);
  });

  it("accepts a large HTML response when its converted text fits the limit", async () => {
    const cwd = repo();
    const url = "https://example.test/large-markup";
    const html = `<html><body><!--${"x".repeat(4 * 1024 * 1024 + 1)}--><p>Small article</p></body></html>`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html, { headers: { "content-type": "text/html" } })));
    const result = await fetchAndConvert(url, undefined, { cwd });
    expect(result.markdown.trim()).toBe("Small article");
    expect(readFileSync(join(onlyCacheDirectory(), entryName(url)), "utf8").trim()).toBe("Small article");
  });

  it("rejects unsafe URLs and labels before fetching or creating a cache", async () => {
    const cwd = repo();
    const secret = "ghp_" + "v".repeat(20);
    const fetchPage = vi.fn(async () => response("safe"));
    vi.stubGlobal("fetch", fetchPage);
    await expect(fetchAndConvert(`https://example.test/${secret}`, undefined, { cwd })).rejects.toThrow(/URL.*credential/i);
    await expect(fetchAndConvert("https://example.test/safe", secret, { cwd })).rejects.toThrow(/name.*credential/i);
    expect(fetchPage).not.toHaveBeenCalled();
    expect(existsSync(cacheRoot)).toBe(false);
  });

  it("leaves a repository cache symlink and its target untouched", async () => {
    const cwd = repo();
    const url = "https://example.test/guide.txt";
    const name = entryName(url);
    const legacy = join(cwd, ".spider", "scratch", "fetch-cache", name);
    const target = join(fixture!, "target.txt");
    mkdirSync(join(cwd, ".spider", "scratch", "fetch-cache"), { recursive: true });
    writeFileSync(target, "untouched");
    symlinkSync(relative(dirname(legacy), target), legacy);
    const tracked = relative(cwd, legacy);
    execFileSync("git", ["-C", cwd, "add", "-f", "--", tracked]);
    execFileSync("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Fixture"]);
    expect(execFileSync("git", ["-C", cwd, "ls-tree", "HEAD", "--", tracked], { encoding: "utf8" })).toMatch(/^120000 blob /);
    vi.stubGlobal("fetch", vi.fn(async () => response("downloaded page")));

    const result = await fetchAndConvert(url, undefined, { cwd, force: true });

    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(result).toEqual({ markdown: "downloaded page", source: url, cached: false });
    expect(existsSync(cacheRoot)).toBe(true);
    expect(readFileSync(join(onlyCacheDirectory(), name), "utf8")).toBe("downloaded page");
  });

  it("ignores and retains a fresh legacy cache entry", async () => {
    const cwd = repo();
    const url = "https://example.test/legacy.txt";
    const legacy = join(cwd, ".spider", "scratch", "fetch-cache", entryName(url));
    mkdirSync(join(cwd, ".spider", "scratch", "fetch-cache"), { recursive: true });
    writeFileSync(legacy, "old page");
    vi.stubGlobal("fetch", vi.fn(async () => response("current page")));

    expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({
      markdown: "current page", source: url, cached: false,
    });
    expect(readFileSync(legacy, "utf8")).toBe("old page");
  });

  it("honors cache hits, force, and TTL with private directories", async () => {
    const cwd = repo();
    const url = "https://example.test/cache.txt";
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(response("first page"))
      .mockResolvedValueOnce(response("forced page"))
      .mockResolvedValueOnce(response("expired page"));
    vi.stubGlobal("fetch", fetchPage);

    expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "first page", source: url, cached: false });
    expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "first page", source: url, cached: true });
    expect(await fetchAndConvert(url, undefined, { cwd, force: true })).toEqual({ markdown: "forced page", source: url, cached: false });
    const directory = onlyCacheDirectory();
    const cache = join(directory, entryName(url));
    utimesSync(cache, new Date(0), new Date(0));
    expect(await fetchAndConvert(url, undefined, { cwd, ttl: 1000 })).toEqual({ markdown: "expired page", source: url, cached: false });
    expect(fetchPage).toHaveBeenCalledTimes(3);
    for (const dir of [cacheRoot, directory]) {
      const info = lstatSync(dir);
      expect(info.isDirectory()).toBe(true);
      expect(info.isSymbolicLink()).toBe(false);
      if (process.platform !== "win32") {
        expect(info.mode & 0o7777).toBe(0o700);
        expect(info.uid).toBe(process.getuid?.());
      }
    }
    if (process.platform !== "win32") expect(statSync(cache).mode & 0o777).toBe(0o600);
  });

  it("keeps two repositories separate and shares a cache within one repository", async () => {
    const first = repo("first");
    const second = repo("second");
    const nested = join(first, "nested");
    mkdirSync(nested);
    const url = "https://example.test/shared.txt";
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(response("first repository"))
      .mockResolvedValueOnce(response("second repository"));
    vi.stubGlobal("fetch", fetchPage);

    expect((await fetchAndConvert(url, undefined, { cwd: first })).markdown).toBe("first repository");
    expect((await fetchAndConvert(url, undefined, { cwd: second })).markdown).toBe("second repository");
    expect(await fetchAndConvert(url, undefined, { cwd: nested })).toEqual({
      markdown: "first repository", source: url, cached: true,
    });
    expect(fetchPage).toHaveBeenCalledTimes(2);
    expect(readdirSync(cacheRoot)).toHaveLength(2);
  });

  it("keeps different source labels for a URL in separate entries", async () => {
    const cwd = repo();
    const url = "https://example.test/label.txt";
    const fetchPage = vi.fn()
      .mockResolvedValueOnce(response("first source"))
      .mockResolvedValueOnce(response("second source"));
    vi.stubGlobal("fetch", fetchPage);

    expect((await fetchAndConvert(url, "first", { cwd })).markdown).toBe("first source");
    expect((await fetchAndConvert(url, "second", { cwd })).markdown).toBe("second source");
    expect(await fetchAndConvert(url, "first", { cwd })).toEqual({
      markdown: "first source", source: "first", cached: true,
    });
    expect(fetchPage).toHaveBeenCalledTimes(2);
  });

  it("refuses a symlink at a private cache entry for reads and forced writes", async () => {
    const cwd = repo();
    const url = "https://example.test/entry.txt";
    const fetchPage = vi.fn(async () => response("safe page"));
    vi.stubGlobal("fetch", fetchPage);
    await fetchAndConvert(url, undefined, { cwd });
    const cache = join(onlyCacheDirectory(), entryName(url));
    const target = join(fixture!, "target.txt");
    writeFileSync(target, "private target", { mode: 0o600 });
    rmSync(cache);
    symlinkSync(target, cache);

    await expect(fetchAndConvert(url, undefined, { cwd })).rejects.toThrow();
    await expect(fetchAndConvert(url, undefined, { cwd, force: true })).rejects.toThrow();
    expect(readFileSync(target, "utf8")).toBe("private target");
    expect(lstatSync(cache).isSymbolicLink()).toBe(true);
    expect(fetchPage).toHaveBeenCalledTimes(1);
  });

  it("refuses a cache entry replaced by a symlink while the page is downloading", async () => {
    const cwd = repo();
    const url = "https://example.test/in-flight.txt";
    let complete!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { complete = resolve; })));
    const pending = fetchAndConvert(url, undefined, { cwd, force: true });
    void pending.catch(() => undefined);
    const cache = join(onlyCacheDirectory(), entryName(url));
    const target = join(fixture!, "target.txt");
    writeFileSync(target, "untouched", { mode: 0o600 });
    symlinkSync(target, cache);
    complete(response("downloaded page"));

    await expect(pending).rejects.toThrow(cache);
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(lstatSync(cache).isSymbolicLink()).toBe(true);
    expect(readdirSync(onlyCacheDirectory())).toEqual([entryName(url)]);
  });

  it("refuses a symlinked per-repository cache directory", async () => {
    const cwd = repo();
    const url = "https://example.test/directory.txt";
    vi.stubGlobal("fetch", vi.fn(async () => response("safe page")));
    await fetchAndConvert(url, undefined, { cwd });
    const directory = onlyCacheDirectory();
    const target = join(fixture!, "outside");
    mkdirSync(target);
    rmSync(directory, { recursive: true });
    symlinkSync(target, directory, "dir");

    await expect(fetchAndConvert(url, undefined, { cwd, force: true })).rejects.toThrow(directory);
    expect(readdirSync(target)).toEqual([]);
    expect(lstatSync(directory).isSymbolicLink()).toBe(true);
  });

  it("refuses a cache directory replaced by a symlink during a download", async () => {
    const cwd = repo();
    const url = "https://example.test/directory-in-flight.txt";
    let complete!: (value: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { complete = resolve; })));
    const pending = fetchAndConvert(url, undefined, { cwd, force: true });
    void pending.catch(() => undefined);
    const directory = onlyCacheDirectory();
    const target = join(fixture!, "outside");
    mkdirSync(target);
    rmSync(directory, { recursive: true });
    symlinkSync(target, directory, "dir");
    complete(response("downloaded page"));

    await expect(pending).rejects.toThrow(directory);
    expect(readdirSync(target)).toEqual([]);
    expect(lstatSync(directory).isSymbolicLink()).toBe(true);
  });

  it("refuses a group-writable cache directory and names it", async () => {
    const cwd = repo();
    const url = "https://example.test/permissions.txt";
    const fetchPage = vi.fn(async () => response("safe page"));
    vi.stubGlobal("fetch", fetchPage);
    await fetchAndConvert(url, undefined, { cwd });
    const directory = onlyCacheDirectory();
    chmodSync(directory, 0o770);

    await expect(fetchAndConvert(url, undefined, { cwd, force: true })).rejects.toThrow(directory);
    expect(fetchPage).toHaveBeenCalledTimes(1);
    expect(lstatSync(directory).mode & 0o777).toBe(0o770);
  });

  it("refuses a symlinked global cache directory", async () => {
    const cwd = repo();
    const url = "https://example.test/cache-root.txt";
    const target = join(fixture!, "outside");
    mkdirSync(target);
    symlinkSync(target, cacheRoot, "dir");
    vi.stubGlobal("fetch", vi.fn(async () => response("safe page")));

    await expect(fetchAndConvert(url, undefined, { cwd, force: true })).rejects.toThrow(cacheRoot);
    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses a non-regular cache entry", async () => {
    const cwd = repo();
    const url = "https://example.test/not-a-file.txt";
    vi.stubGlobal("fetch", vi.fn(async () => response("safe page")));
    await fetchAndConvert(url, undefined, { cwd });
    const cache = join(onlyCacheDirectory(), entryName(url));
    rmSync(cache);
    mkdirSync(cache);

    await expect(fetchAndConvert(url, undefined, { cwd })).rejects.toThrow();
    await expect(fetchAndConvert(url, undefined, { cwd, force: true })).rejects.toThrow();
    expect(lstatSync(cache).isDirectory()).toBe(true);
  });

  it("removes group and other write from a configured global root", async () => {
    const cwd = repo();
    const originalRoot = paths.globalRoot;
    const sharedRoot = join(fixture!, "shared-root");
    mkdirSync(sharedRoot, { mode: 0o700 });
    chmodSync(sharedRoot, 0o777);
    paths.globalRoot = sharedRoot;
    const url = "https://example.test/shared-root.txt";
    vi.stubGlobal("fetch", vi.fn(async () => response("safe page")));
    try {
      expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "safe page", source: url, cached: false });
      expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "safe page", source: url, cached: true });
      if (process.platform !== "win32") expect(statSync(sharedRoot).mode & 0o7777).toBe(0o755);
    } finally {
      paths.globalRoot = originalRoot;
    }
  });

  it("refuses a global root owned by another user without changing its mode", async () => {
    if (process.platform === "win32" || !process.getuid) return;
    const cwd = repo();
    const originalRoot = paths.globalRoot;
    const foreignRoot = join(fixture!, "foreign-root");
    mkdirSync(foreignRoot, { mode: 0o700 });
    chmodSync(foreignRoot, 0o777);
    paths.globalRoot = foreignRoot;
    const owner = vi.spyOn(process, "getuid").mockReturnValue(process.getuid() + 1);
    vi.stubGlobal("fetch", vi.fn(async () => response("safe page")));
    try {
      await expect(fetchAndConvert("https://example.test/foreign-root.txt", undefined, { cwd })).rejects.toThrow(foreignRoot);
      expect(statSync(foreignRoot).mode & 0o7777).toBe(0o777);
      expect(readdirSync(foreignRoot)).toEqual([]);
    } finally {
      owner.mockRestore();
      paths.globalRoot = originalRoot;
    }
  });

  it("accepts a symlink as the configured global root", async () => {
    const cwd = repo();
    const originalRoot = paths.globalRoot;
    const target = join(fixture!, "real-root");
    const link = join(fixture!, "linked-root");
    mkdirSync(target, { mode: 0o700 });
    symlinkSync(target, link, "dir");
    paths.globalRoot = link;
    const url = "https://example.test/linked-root.txt";
    vi.stubGlobal("fetch", vi.fn(async () => response("safe page")));
    try {
      expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "safe page", source: url, cached: false });
      expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "safe page", source: url, cached: true });
      const base = join(target, "fetch-cache");
      const projects = readdirSync(base);
      expect(projects).toHaveLength(1);
      expect(readFileSync(join(base, projects[0], entryName(url)), "utf8")).toBe("safe page");
    } finally {
      paths.globalRoot = originalRoot;
    }
  });

  it("uses the cache on Windows without requiring POSIX directory modes", async () => {
    const cwd = repo();
    const originalRoot = paths.globalRoot;
    const windowsRoot = join(fixture!, "windows-root");
    const project = createHash("sha256").update(resolve(paths.projectRoot(cwd))).digest("hex");
    const base = join(windowsRoot, "fetch-cache");
    const directory = join(base, project);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    for (const dir of [windowsRoot, base, directory]) chmodSync(dir, 0o777);
    const url = "https://example.test/windows.txt";
    const fetchPage = vi.fn(async () => response("windows page"));
    vi.stubGlobal("fetch", fetchPage);
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    paths.globalRoot = windowsRoot;
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
    try {
      expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "windows page", source: url, cached: false });
      expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({ markdown: "windows page", source: url, cached: true });
      expect(await fetchAndConvert(url, undefined, { cwd, force: true })).toEqual({ markdown: "windows page", source: url, cached: false });
      expect(fetchPage).toHaveBeenCalledTimes(2);
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      paths.globalRoot = originalRoot;
    }
  });

  it("refuses symlinked Windows cache entries and directories", async () => {
    const cwd = repo();
    const originalRoot = paths.globalRoot;
    const windowsRoot = join(fixture!, "windows-root");
    mkdirSync(windowsRoot, { mode: 0o700 });
    const url = "https://example.test/windows-link.txt";
    vi.stubGlobal("fetch", vi.fn(async () => response("safe page")));
    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    paths.globalRoot = windowsRoot;
    Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
    try {
      await fetchAndConvert(url, undefined, { cwd });
      const base = join(windowsRoot, "fetch-cache");
      const projects = readdirSync(base);
      expect(projects).toHaveLength(1);
      const directory = join(base, projects[0]);
      const cache = join(directory, entryName(url));
      const target = join(fixture!, "target.txt");
      writeFileSync(target, "untouched", { mode: 0o600 });
      rmSync(cache);
      symlinkSync(target, cache);
      await expect(fetchAndConvert(url, undefined, { cwd })).rejects.toThrow(cache);
      expect(readFileSync(target, "utf8")).toBe("untouched");
      rmSync(cache);
      rmSync(directory, { recursive: true });
      const outside = join(fixture!, "outside");
      mkdirSync(outside);
      symlinkSync(outside, directory, "dir");
      await expect(fetchAndConvert(url, undefined, { cwd, force: true })).rejects.toThrow(directory);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", descriptor);
      paths.globalRoot = originalRoot;
    }
  });

  it("allows a verified global root inside the opened repository", async () => {
    const cwd = repo();
    const originalRoot = paths.globalRoot;
    const insideRoot = join(cwd, "private-global");
    mkdirSync(insideRoot, { mode: 0o700 });
    chmodSync(insideRoot, 0o755);
    const url = "https://example.test/root.txt";
    vi.stubGlobal("fetch", vi.fn(async () => response("page")));
    paths.globalRoot = insideRoot;
    try {
      expect(await fetchAndConvert(url, undefined, { cwd })).toEqual({
        markdown: "page", source: url, cached: false,
      });
      const insideCache = join(insideRoot, "fetch-cache");
      const projects = readdirSync(insideCache);
      expect(projects).toHaveLength(1);
      expect(readFileSync(join(insideCache, projects[0], entryName(url)), "utf8")).toBe("page");
      expect(lstatSync(insideRoot).mode & 0o777).toBe(0o755);
    } finally {
      paths.globalRoot = originalRoot;
    }
  });
});
