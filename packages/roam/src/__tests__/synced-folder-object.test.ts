import { createHash } from "node:crypto";
import { chmod, open, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { ObjectBudget, OfferDeadline, parseSyncedOffer, prepareSyncedOffer, sealObject, verifyObject } from "../synced-folder/object.js";
import { bytes, deferred, fixture, manualClock, scope } from "./fixtures/synthetic-synced-folder.js";

const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");

async function sealed() {
  const f = await fixture();
  const raw = Buffer.from("synthetic transcript\n");
  const budget = new ObjectBudget(180_000, f.clock);
  const offer = await sealObject(scope, bytes(raw), f.publisher, budget);
  const ciphertext = await readFile(join(f.destination, offer.relativePath));
  return { ...f, raw, budget, offer, ciphertext };
}

test("strict offer fields and fresh names, keys, and nonces", async () => {
  const { offer, publisher, budget, raw, ciphertext, destination, ledger } = await sealed();
  const json = { ...offer, key: offer.key.toString("base64"), nonce: offer.nonce.toString("base64") };
  expect(parseSyncedOffer(json)).toEqual(offer);
  for (const extra of [{ relativePath: "../object.enc" }, { remainingMs: 180_001 }, { byteLength: 15 },
    { byteLength: 2 ** 30 + 17 }, { key: `${json.key}\n` }, { nonce: "bad" }, { sha256: "BAD" },
    { relativePath: `${json.relativePath}\n` }, { sha256: `${json.sha256}\n` }, { extra: 1 }]) {
    expect(() => parseSyncedOffer({ ...json, ...extra })).toThrow("Invalid synced-folder offer");
  }
  expect(() => parseSyncedOffer(json, raw.length - 1)).toThrow("Invalid synced-folder offer");
  const next = await sealObject(scope, bytes(raw), publisher, budget);
  expect(next.relativePath).not.toBe(offer.relativePath);
  expect(next.key.equals(offer.key)).toBe(false);
  expect(next.nonce.equals(offer.nonce)).toBe(false);
  expect(await readdir(destination)).toEqual([offer.relativePath, next.relativePath].sort());
  expect(ciphertext.includes(raw)).toBe(false);
  expect(offer.sha256).toBe(digest(ciphertext));
  for (const text of await ledgerTexts(ledger.directory)) {
    expect(text).not.toContain(json.key);
    expect(text).not.toContain(json.nonce);
  }
});

async function ledgerTexts(directory: string) {
  return Promise.all((await readdir(directory)).map(name => readFile(join(directory, name), "utf8")));
}

test("declared size with holes is not ready; timer reopens through missing, short, dirty and extra bytes", async ({ onTestFinished }) => {
  const f = await sealed();
  const replica = join(f.replica, f.offer.relativePath);
  let settled = false;
  const result = verifyObject(scope, f.offer, f.reader, f.quarantine, new OfferDeadline(f.clock));
  void result.then(() => { settled = true; }, () => { settled = true; });
  onTestFinished(async () => { f.clock.expire(); await result.then(file => file.close(), () => {}); });
  await f.clock.timer(); // ENOENT
  const replace = async (data: Buffer | number) => {
    const next = `${replica}.next`;
    if (typeof data === "number") {
      const file = await open(next, "wx");
      try { await file.truncate(data); } finally { await file.close(); }
    } else await writeFile(next, data, { flag: "wx" });
    await rename(next, replica);
    f.clock.advanceNext();
  };
  for (const data of [Buffer.alloc(0), f.ciphertext.subarray(0, 3), f.offer.byteLength,
    Buffer.alloc(f.offer.byteLength, 123), Buffer.concat([f.ciphertext, Buffer.from("!")])]) {
    await replace(data);
    await f.clock.timer();
    expect(settled).toBe(false);
    expect(await readdir(f.quarantine.directory)).toEqual([]);
    expect(f.reserved()).toBe(0);
  }
  await replace(f.ciphertext);
  const file = await result;
  expect(f.reserved()).toBe(f.raw.length);
  const data = Buffer.alloc(file.byteLength);
  expect(await file.read(data, 0)).toBe(data.length);
  expect(data).toEqual(f.raw);
  expect(file.sha256).toBe(digest(f.raw));
  await file.close();
  expect(f.reserved()).toBe(0);
});

test.for(["wrong scope", "invalid tag"])("tag and bound scope precede staging: %s", async (failure, { onTestFinished }) => {
  const f = await sealed();
  const { offer, ciphertext } = f;
  if (failure === "invalid tag") ciphertext[ciphertext.length - 1] ^= 1;
  await writeFile(join(f.replica, offer.relativePath), ciphertext, { flag: "wx" });
  const result = verifyObject(failure === "wrong scope" ? { ...scope, enrollment: "different" } : scope,
    { ...offer, sha256: digest(ciphertext) }, f.reader, f.quarantine, new OfferDeadline(f.clock));
  onTestFinished(async () => { f.clock.expire(); await result.then(file => file.close(), () => {}); });
  await expect(result).rejects.toMatchObject({ code: "authentication" });
  expect(await readdir(f.quarantine.directory)).toEqual([]);
  expect(f.reserved()).toBe(0);
});

test("valid tag with a different offered ciphertext digest never yields a verified file", async ({ onTestFinished }) => {
  const f = await sealed();
  await writeFile(join(f.replica, f.offer.relativePath), f.ciphertext, { flag: "wx" });
  const sha256 = "f".repeat(64);
  expect(f.offer.sha256).not.toBe(sha256);
  const result = verifyObject(scope, { ...f.offer, sha256 }, f.reader, f.quarantine, new OfferDeadline(f.clock));
  onTestFinished(async () => { f.clock.expire(); await result.then(file => file.close(), () => {}); });
  expect(await Promise.race([f.clock.timer().then(() => "retry"), result.then(() => "verified")])).toBe("retry");
  f.clock.expire();
  await expect(result).rejects.toMatchObject({ code: "expired" });
  expect(f.reserved()).toBe(0);
});

test("duplicate offer does not extend deadline despite opposing wall-clock jumps", async ({ onTestFinished }) => {
  const clock = manualClock();
  const deadline = new OfferDeadline(clock);
  const wall = vi.spyOn(Date, "now").mockReturnValue(10_000_000);
  onTestFinished(() => wall.mockRestore());
  expect(deadline.accept(100)).toBe(100);
  clock.advance(40);
  wall.mockReturnValue(-10_000_000);
  expect(deadline.accept(180_000)).toBe(60);
  clock.advance(60);
  wall.mockReturnValue(20_000_000);
  expect(deadline.accept(180_000)).toBe(0);
});

test("cancellation during a held read drains the handle and releases its reservation", async ({ onTestFinished }) => {
  const f = await sealed();
  const abort = new AbortController();
  const entered = deferred<void>();
  const release = deferred<void>();
  const cancelled = deferred<void>();
  let closed = false;
  const result = verifyObject(scope, f.offer, async () => ({ kind: "file", file: {
    async read(_buffer, signal) {
      signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
      entered.resolve();
      await release.promise;
      return 0;
    },
    async close() { closed = true; },
  } }), f.quarantine, new OfferDeadline(f.clock, abort.signal));
  onTestFinished(async () => { abort.abort(); release.resolve(); await result.catch(() => {}); });
  await entered.promise;
  abort.abort();
  await cancelled.promise;
  expect(closed).toBe(false);
  release.resolve();
  await expect(result).rejects.toMatchObject({ code: "cancelled" });
  expect(closed).toBe(true);
  expect(f.reserved()).toBe(0);
  expect(await readdir(f.quarantine.directory)).toEqual([]);
});

test("wire offer rechecks the published leaf and uses only the remaining sender budget", async () => {
  const f = await sealed();
  f.clock.advance(1000);
  expect(prepareSyncedOffer(f.offer, f.publisher, f.budget)).toEqual({
    ...f.offer, key: f.offer.key.toString("base64"), nonce: f.offer.nonce.toString("base64"), remainingMs: 179_000,
  });
  const published = join(f.destination, f.offer.relativePath);
  await rename(published, join(f.root, "old-object"));
  await writeFile(published, f.ciphertext, { flag: "wx" });
  expect(() => prepareSyncedOffer(f.offer, f.publisher, f.budget)).toThrow("Synced-folder object: publication");
  f.clock.expire();
  expect(() => prepareSyncedOffer(f.offer, f.publisher, f.budget)).toThrow("Synced-folder object: expired");
});

test("expiry during sealing drains the source and offers no object", async ({ onTestFinished }) => {
  const f = await fixture();
  const entered = deferred<void>();
  const release = deferred<void>();
  const cancelled = deferred<void>();
  const result = sealObject(scope, { byteLength: 1, async read(buffer, signal) {
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    entered.resolve();
    await release.promise;
    buffer[0] = 1;
    return 1;
  } }, f.publisher, new ObjectBudget(1000, f.clock));
  void result.catch(() => {});
  onTestFinished(async () => { f.clock.expire(); release.resolve(); await result.catch(() => {}); });
  await entered.promise;
  f.clock.advance(1000);
  await cancelled.promise;
  release.resolve();
  await expect(result).rejects.toMatchObject({ code: "expired" });
  expect(await readdir(f.destination)).toEqual([]);
  expect(f.ledger.pending()).toEqual([]);
});

test("refuses quarantine that is not owner-only", async () => {
  const f = await sealed();
  await writeFile(join(f.replica, f.offer.relativePath), f.ciphertext);
  await chmod(f.quarantine.directory, 0o755);
  await expect(verifyObject(scope, f.offer, f.reader, f.quarantine, new OfferDeadline(f.clock)))
    .rejects.toMatchObject({ code: "quarantine" });
  expect(f.reserved()).toBe(0);
});
