import { mkdir, readFile, readdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { inspectPublishDirectory, openCheckedPublishDir } from "../synced-folder/checked-writer.js";
import { ObjectLedger, retireObject } from "../synced-folder/ledger.js";
import { ObjectBudget, sealObject } from "../synced-folder/object.js";
import { bytes, deferred, fixture, scope } from "./fixtures/synthetic-synced-folder.js";

const finalName = "1234567890abcdef".repeat(2) + ".enc";
const sentinelBytes = "not owned by the publisher";

async function reserve(f: Awaited<ReturnType<typeof fixture>>) {
  const dir = openCheckedPublishDir(f.publisher.binding);
  return { dir, entry: f.ledger.reserve(finalName, dir, scope) };
}

test.for(["temp link", "final link", "final regular file"])("exclusive create and publication refuse a planted name: %s", async (kind, { onTestFinished }) => {
  const f = await fixture();
  const { dir, entry } = await reserve(f);
  onTestFinished(() => dir.close());
  const sentinel = join(f.root, "sentinel");
  await writeFile(sentinel, sentinelBytes);
  const planted = join(f.destination, kind === "temp link" ? entry.tempName : entry.relativePath);
  if (kind === "final regular file") await writeFile(planted, sentinelBytes);
  else await symlink(sentinel, planted);
  if (kind === "temp link") {
    expect(() => dir.createCiphertextTemp(entry.tempName)).toThrow();
  } else {
    const temp = dir.createCiphertextTemp(entry.tempName);
    onTestFinished(() => temp.close());
    const created = f.ledger.recordCreated(entry, temp.identity);
    await temp.write(Buffer.from("ciphertext"));
    await temp.sync();
    expect(() => dir.publishCiphertext(temp, entry.relativePath)).toThrow();
    expect(retireObject(f.ledger, f.publisher.binding, created)).toBe("unconfirmed");
    expect(await readdir(f.destination)).toEqual([entry.relativePath]);
  }
  expect(await readFile(sentinel, "utf8")).toBe(sentinelBytes);
  expect(await readFile(planted, "utf8")).toBe(sentinelBytes);
});

test.for(["symlink", "directory"])("replaced destination directory cannot redirect publish: %s", async (kind, { onTestFinished }) => {
  const f = await fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  const source = bytes(Buffer.from("opaque"));
  const abort = new AbortController();
  const result = sealObject(scope, { ...source, async read(buffer, signal) {
    entered.resolve();
    await release.promise;
    return source.read(buffer, signal);
  } }, f.publisher, new ObjectBudget(1000, f.clock, abort.signal));
  void result.catch(() => {});
  onTestFinished(async () => { abort.abort(); release.resolve(); await result.catch(() => {}); });
  await entered.promise;
  const original = join(f.root, "original-directory");
  const replacement = kind === "symlink" ? join(f.root, "replacement") : f.destination;
  await rename(f.destination, original);
  await mkdir(replacement);
  if (kind === "symlink") await symlink(replacement, f.destination);
  release.resolve();
  await expect(result).rejects.toMatchObject({ code: "publication" });
  expect(await readdir(replacement)).toEqual([]);
  const [entry] = f.ledger.pending();
  expect(await readdir(original)).toEqual([entry!.tempName]);
});

test.for([false, true])("restart sweeps only ledger-owned ciphertext on either side of rename (%s)", async (renamed, { onTestFinished }) => {
  const f = await fixture();
  const { dir, entry } = await reserve(f);
  onTestFinished(() => dir.close());
  const temp = dir.createCiphertextTemp(entry.tempName);
  onTestFinished(() => temp.close());
  f.ledger.recordCreated(entry, temp.identity);
  await temp.write(Buffer.from("opaque"));
  await temp.sync();
  if (renamed) dir.publishCiphertext(temp, entry.relativePath);
  dir.sync();
  temp.close();
  dir.close();
  const unrelated = "a".repeat(32) + ".enc";
  await writeFile(join(f.destination, unrelated), sentinelBytes);
  const restarted = new ObjectLedger(f.ledger.directory);
  const pending = restarted.pending();
  expect(pending).toHaveLength(1);
  expect(retireObject(restarted, f.publisher.binding, pending[0]!)).toBe("retired");
  expect(await readdir(f.destination)).toEqual([unrelated]);
  expect(restarted.pending()).toEqual([]);
});

test.for(["leaf symlink", "leaf replacement", "directory replacement", "unrecorded identity"])("cleanup unlinks only journal names in the checked directory: %s", async (kind, { onTestFinished }) => {
  const f = await fixture();
  const { dir, entry } = await reserve(f);
  onTestFinished(() => dir.close());
  if (kind !== "unrecorded identity") {
    const temp = dir.createCiphertextTemp(entry.tempName);
    onTestFinished(() => temp.close());
    f.ledger.recordCreated(entry, temp.identity);
    await temp.write(Buffer.from("opaque"));
    await temp.sync();
    dir.publishCiphertext(temp, entry.relativePath);
    dir.sync();
    if (kind === "directory replacement") {
      await rename(f.destination, join(f.root, "old-directory"));
      await mkdir(f.destination);
    } else await rename(join(f.destination, entry.relativePath), join(f.root, "old-object"));
  }
  const name = kind === "unrecorded identity" ? entry.tempName : entry.relativePath;
  if (kind === "leaf symlink") {
    const sentinel = join(f.root, "sentinel");
    await writeFile(sentinel, sentinelBytes);
    await symlink(sentinel, join(f.destination, name));
  } else await writeFile(join(f.destination, name), sentinelBytes, { flag: "wx" });
  const restarted = new ObjectLedger(f.ledger.directory);
  expect(retireObject(restarted, f.publisher.binding, restarted.pending()[0]!)).toBe("unconfirmed");
  expect(await readFile(join(f.destination, name), "utf8")).toBe(sentinelBytes);
  expect(restarted.pending()).toHaveLength(1);
});

test("cleanup refuses an old record even if the same destination inode is moved into a newly approved root", async ({ onTestFinished }) => {
  const f = await fixture();
  const { dir, entry } = await reserve(f);
  onTestFinished(() => dir.close());
  const temp = dir.createCiphertextTemp(entry.tempName);
  onTestFinished(() => temp.close());
  f.ledger.recordCreated(entry, temp.identity);
  const oldRoot = f.publisher.binding.rootPath;
  const newRoot = join(f.root, "new-root");
  await mkdir(newRoot);
  await rename(f.destination, join(newRoot, f.publisher.binding.destination));
  const binding = { ...f.publisher.binding, rootPath: newRoot,
    rootIdentity: inspectPublishDirectory(f.publisher.binding.adapter, newRoot) };
  expect(binding.rootIdentity).not.toBe(inspectPublishDirectory(binding.adapter, oldRoot));
  expect(retireObject(new ObjectLedger(f.ledger.directory), binding, entry)).toBe("unconfirmed");
  expect(await readdir(join(newRoot, binding.destination))).toEqual([entry.tempName]);
});

test("an open handle writes only to the original directory after rebinding", async ({ onTestFinished }) => {
  const f = await fixture();
  const { dir, entry } = await reserve(f);
  onTestFinished(() => dir.close());
  const original = join(f.root, "moved");
  await rename(f.destination, original);
  await mkdir(f.destination);
  const temp = dir.createCiphertextTemp(entry.tempName);
  onTestFinished(() => temp.close());
  await temp.write(Buffer.from("opaque"));
  expect(await readdir(f.destination)).toEqual([]);
  expect(await readFile(join(original, entry.tempName), "utf8")).toBe("opaque");
});
