import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { syncedFolderDiagnostic } from "../diagnostics";
import { CheckedReadError, createCheckedReader, linuxCheckedFileSystem, openCheckedObject, type CheckedFileSystem, type Entry, type MetadataHandle } from "../synced-folder/checked-reader";
import { probeSyncedRoot, type ProviderEvidence } from "../synced-folder/roots";
import { parseSyncedFolderSettings } from "../synced-folder/settings";

const enrollment = "00000000-0000-4000-8000-000000000002";
const name = `${"a".repeat(32)}.enc`;
const signal = () => new AbortController().signal;

function entry(path: string): Entry {
  const stat = lstatSync(path, { bigint: true });
  return { kind: stat.isDirectory() ? "directory" : stat.isFile() ? "regular" : "other",
    redirect: stat.isSymbolicLink() ? "redirect" : "none", identity: `${stat.dev}:${stat.ino}`, links: Number(stat.nlink) };
}

function fixture() {
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "synced-root-"));
  onTestFinished(() => rmSync(temp, { recursive: true, force: true }));
  const localRoot = join(temp, "registered"), parent = join(localRoot, "copies"), target = join(parent, "recipient");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, name), "ciphertext fixture");
  const approved = { tenantId: "private-tenant", accountId: "private-account", folderId: "private-folder" };
  const input = { version: 1, enabled: true, role: "box", localRoot, mountRoot: temp, rootIdentity: entry(localRoot).identity,
    approved, destinations: [{ enrollmentId: enrollment, directory: "copies/recipient", identity: entry(target).identity }] };
  const settings = () => parseSyncedFolderSettings(input);
  const work = { kind: "work", signedIn: true, localRoot, ...approved, readMode: "pinned" } as const;
  const opened: string[] = [], pins: string[] = [], redirects = new Map<string, Entry["redirect"]>();
  let handles = 0;
  let mount = (_: string) => "same-mount";
  let onPin = (_: string) => {};
  let hydrate = async (_: AbortSignal) => {};
  const observe = (path: string): Entry => ({ ...entry(path), redirect: redirects.get(path) ?? entry(path).redirect });
  const paths = new WeakMap<MetadataHandle, () => string>();
  const handle = (path: string): MetadataHandle => {
    const row = observe(path), mountId = mount(path);
    handles++;
    function stillAnchored() {
      // A replacement may make the fixture refuse further lookup, but never redirects it.
      if (entry(path).identity !== row.identity) throw Object.assign(new Error(), { code: "ELOOP" });
      return path;
    }
    const result: MetadataHandle = {
      entry: row, mountId, async close() { handles--; },
      async openReadOnly() {
        opened.push(basename(stillAnchored()));
        const bytes = readFileSync(path);
        handles++;
        return {
          entry: row, mountId, byteLength: bytes.length,
          async read(buffer, position, abort) { await hydrate(abort); return bytes.copy(buffer, 0, position); },
          async close() { handles--; },
        };
      },
    };
    paths.set(result, stillAnchored);
    return result;
  };
  const fs: CheckedFileSystem = {
    async base() { return handle("/"); },
    async lstat(dir, child) { return observe(join(paths.get(dir)!(), child)); },
    async pin(dir, child) { const path = join(paths.get(dir)!(), child); pins.push(path); const fd = handle(path); onPin(path); return fd; },
  };
  const probe = (evidence: ProviderEvidence | (() => ProviderEvidence) = work) => probeSyncedRoot(settings(),
    { observe: async () => typeof evidence === "function" ? evidence() : evidence }, createCheckedReader(fs));
  return { input, settings, work, probe, localRoot, target, parent, temp, opened, pins, redirects, handles: () => handles,
    onPin(fn: typeof onPin) { onPin = fn; }, setMount(fn: typeof mount) { mount = fn; }, setHydrate(fn: typeof hydrate) { hydrate = fn; } };
}

it("validates explicit opt-in, exact approval and distinct enrollment mappings", () => {
  const { input, settings } = fixture();
  expect(settings()).toMatchObject({ enabled: true, role: "box" });
  expect(parseSyncedFolderSettings({ version: 1, enabled: false })).toEqual({ version: 1, enabled: false });
  for (const patch of [{ version: 2 }, { enabled: "true" }, { role: "worker" }, { localRoot: "/" }, { mountRoot: "/elsewhere" },
    { approved: { ...input.approved, key: "secret" } }, { destinations: [...input.destinations, ...input.destinations] },
    { destinations: [{ ...input.destinations[0], directory: "copies/../recipient" }] },
    { destinations: [{ ...input.destinations[0], enrollmentId: "alias.invalid" }] }]) {
    expect(() => parseSyncedFolderSettings({ ...input, ...patch })).toThrow("Invalid synced folder settings");
  }
});

it("names_account_type_and_refuses_personal_or_wrong_work_root", async () => {
  const f = fixture();
  expect(await f.probe({ kind: "personal" })).toMatchObject({ reason: "personal", accountType: "personal" });
  const wrongAccount = await f.probe({ ...f.work, accountId: "wrong-account" });
  expect(wrongAccount).toMatchObject({ reason: "work-unverified", accountType: "work" });
  const wrongFolder = await f.probe({ ...f.work, folderId: "wrong-folder" });
  expect(wrongFolder).toMatchObject({ reason: "root-unapproved", accountType: "work" });
  const ordinary = await f.probe({ ...f.work, localRoot: f.temp });
  expect(ordinary).toMatchObject({ reason: "root-unapproved", accountType: "work" });
  expect(f.pins).toEqual([]);
  expect(f.opened).toEqual([]);
  const approved = await f.probe();
  expect(approved).toMatchObject({ reason: "work-verified", accountType: "work" });
  const diagnostic = syncedFolderDiagnostic(approved);
  expect(diagnostic?.reason).toContain("Work account verified");
  expect(JSON.stringify(diagnostic)).not.toMatch(/private-|registered|recipient/);
  expect(readdirSync(f.target)).toEqual([name]);
  expect(readFileSync(join(f.target, name), "utf8")).toBe("ciphertext fixture");
  expect(f.handles()).toBe(0);
});

it("signed_out_box_or_unknown_account_is_unavailable", async () => {
  const f = fixture();
  expect(await f.probe({ ...f.work, signedIn: false })).toMatchObject({ reason: "box-signed-out", accountType: "work" });
  expect(await f.probe({ kind: "unknown" })).toMatchObject({ reason: "work-unverified", accountType: "unknown" });
  expect(f.pins).toEqual([]);
  const unknownReadMode = await f.probe({ ...f.work, readMode: "unqualified" });
  expect(unknownReadMode).toMatchObject({ reason: "guarded-read-unavailable", accountType: "work" });
  expect(f.pins).toEqual([]);
});

it.each(["symlink", "junction", "nested mount", "rebound parent"] as const)("wsl_refuses_symlink_junction_nested_mount_and_rebound_parent: %s", async fault => {
  const f = fixture();
  const status = await f.probe();
  expect(status.reason).toBe("work-verified");
  if (!("root" in status)) throw new Error("fixture was not qualified");
  const objectRoot = status.root.destination(enrollment)!;
  if (fault === "symlink") {
    renameSync(f.parent, join(f.temp, "old"));
    symlinkSync(join(f.temp, "old"), f.parent);
  } else if (fault === "junction") f.redirects.set(f.parent, "redirect");
  else if (fault === "nested mount") f.setMount(path => path === f.parent ? "bind-mount-same-device" : "same-mount");
  else f.onPin(path => {
    if (path !== f.target) return;
    f.onPin(() => {});
    renameSync(f.parent, join(f.temp, "old"));
    mkdirSync(f.target, { recursive: true });
    writeFileSync(join(f.target, name), "replacement");
  });
  f.pins.length = 0;
  expect(await openCheckedObject(objectRoot, name, signal())).toEqual({ kind: "unsafe" });
  if (fault === "symlink" || fault === "junction") expect(f.pins).not.toContain(f.parent);
  expect(f.opened).toEqual([]);
  expect(f.handles()).toBe(0);
});

it("refuses a rebound intermediate directory even if the same destination inode was moved under it", async () => {
  const f = fixture(), status = await f.probe();
  if (!("root" in status)) throw new Error("fixture was not qualified");
  const old = join(f.temp, "old");
  renameSync(f.parent, old);
  mkdirSync(f.parent);
  renameSync(join(old, basename(f.target)), f.target);
  expect(await openCheckedObject(status.root.destination(enrollment)!, name, signal())).toEqual({ kind: "unsafe" });
  expect(f.opened).toEqual([]);
  expect(f.handles()).toBe(0);
});

it.each(["pinned", "online-only"] as const)("cloud_file_tag_does_not_refuse_a_regular_read: %s", async readMode => {
  const f = fixture();
  f.redirects.set(join(f.target, name), "cloud-file");
  let allow!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { allow = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
  if (readMode === "online-only") f.setHydrate(async () => { entered(); await ready; });
  const status = await f.probe({ ...f.work, readMode });
  expect(status.reason).toBe(readMode === "online-only" ? "download-on-read" : "work-verified");
  if (!("root" in status)) throw new Error("fixture was not qualified");
  const result = await openCheckedObject(status.root.destination(enrollment)!, name, signal());
  expect(result.kind).toBe("file");
  if (result.kind !== "file") throw new Error("fixture object was refused");
  const buffer = Buffer.alloc(result.byteLength);
  const pending = result.read(buffer, 0);
  try {
    if (readMode === "online-only") {
      await Promise.race([started, pending.then(() => { throw new Error("read did not wait for hydration"); })]);
      expect(buffer).toEqual(Buffer.alloc(buffer.length));
      allow();
    }
    expect(await pending).toBe(buffer.length);
    expect(buffer.toString()).toBe("ciphertext fixture");
  } finally { allow(); await pending.catch(() => {}); await result.close(); }
  expect(f.opened).toEqual([name]);
  expect(f.handles()).toBe(0);
});

it("refuses caller paths, reports absent and treats unproved tags as unavailable", async () => {
  const f = fixture(), status = await f.probe();
  if (!("root" in status)) throw new Error("fixture was not qualified");
  const root = status.root.destination(enrollment)!;
  expect(status.root.destination("other.invalid")).toBeUndefined();
  expect(await openCheckedObject(root, `../${name}`, signal())).toEqual({ kind: "unsafe" });
  expect(await openCheckedObject(root, `${"b".repeat(32)}.enc`, signal())).toEqual({ kind: "absent" });
  f.redirects.set(join(f.target, name), "unknown");
  expect(await openCheckedObject(root, name, signal())).toEqual({ kind: "unavailable" });
  expect(f.opened).toEqual([]);
  expect(f.handles()).toBe(0);
});

it("does not open a file after losing current work-account evidence", async () => {
  const f = fixture();
  let signedIn = true;
  const status = await f.probe(() => ({ ...f.work, signedIn }));
  if (!("root" in status)) throw new Error("fixture was not qualified");
  signedIn = false;
  f.pins.length = 0;
  expect(await openCheckedObject(status.root.destination(enrollment)!, name, signal())).toEqual({ kind: "unavailable" });
  expect(f.opened).toEqual([]);
  expect(f.pins).toEqual([]);
});

it("classifies a known hydration failure and never returns bytes from a cancelled read", async () => {
  const f = fixture(), status = await f.probe({ ...f.work, readMode: "online-only" });
  if (!("root" in status)) throw new Error("fixture was not qualified");
  const controller = new AbortController();
  const result = await openCheckedObject(status.root.destination(enrollment)!, name, controller.signal);
  if (result.kind !== "file") throw new Error("fixture object was refused");
  const bytes = Buffer.alloc(result.byteLength);
  f.setHydrate(async () => { throw new CheckedReadError("not-hydrated"); });
  try {
    await expect(result.read(bytes, 0)).rejects.toMatchObject({ kind: "not-hydrated" });
    let entered!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; });
    f.setHydrate(async () => { entered(); await gate; });
    const reading = result.read(bytes, 0);
    try {
      await Promise.race([started, reading.then(() => { throw new Error("read did not wait for hydration"); })]);
      controller.abort();
      finish();
      await expect(reading).rejects.toMatchObject({ kind: "cancelled" });
      expect(bytes).toEqual(Buffer.alloc(bytes.length));
    } finally { finish(); await reading.catch(() => {}); }
  } finally { await result.close(); }
  expect(f.handles()).toBe(0);
});

it("uses the native Linux descriptor reader or refuses it on unsupported hosts", async () => {
  const f = fixture();
  // The injected observation only speaks for this synthetic native fixture, never a cloud mount.
  const status = await probeSyncedRoot(f.settings(), { observe: async () => f.work }, createCheckedReader(linuxCheckedFileSystem(async () => "none")));
  if (process.platform !== "linux") {
    expect(status.reason).toBe("guarded-read-unavailable");
    return;
  }
  if (!("root" in status)) throw new Error(`native fixture refused: ${status.reason}`);
  const file = await openCheckedObject(status.root.destination(enrollment)!, name, signal());
  if (file.kind !== "file") throw new Error(`native fixture read refused: ${file.kind}`);
  try {
    const bytes = Buffer.alloc(file.byteLength);
    expect(await file.read(bytes, 0)).toBe(bytes.length);
    expect(bytes.toString()).toBe("ciphertext fixture");
  } finally { await file.close(); }
});
