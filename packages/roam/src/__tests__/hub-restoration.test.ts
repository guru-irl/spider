import { afterEach, expect, it, vi } from "vitest";
import { pbkdf2 } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createReplica } from "@spider/db-core/testutil";
import { observeHubRestoration, signalHubRestoration } from "../hub-restoration";
const HUB = "00000000-0000-4000-8000-000000000001", BOX = "00000000-0000-4000-8000-000000000002";
const fixtures: ReturnType<typeof createReplica>[] = [];
const observers: (() => void)[] = [];
const background: Promise<unknown>[] = [];
afterEach(async () => {
  for (const stop of observers.splice(0)) stop();
  vi.useRealTimers();
  try { await Promise.all(background.splice(0)); }
  finally { for (const fixture of fixtures.splice(0)) fixture.close(); }
});
it("disabled and foreign imports create no restoration marker", () => {
  const fixture = createReplica("global", BOX); fixtures.push(fixture);
  const path = join(fixture.root, "roam", "hub-restored");
  signalHubRestoration(fixture.root, { enabled: false, hubMachineId: HUB }, HUB);
  signalHubRestoration(fixture.root, { enabled: true, hubMachineId: HUB }, BOX);
  expect(existsSync(path)).toBe(false);
});
it("delivers a restoration signalled immediately while the threadpool is busy", async () => {
  const fixture = createReplica("global", BOX); fixtures.push(fixture);
  const jobs = Array.from({ length: Number(process.env.UV_THREADPOOL_SIZE) || 4 }, () => new Promise<void>((resolve, reject) => {
    pbkdf2("x", "y", 400_000, 64, "sha512", error => error ? reject(error) : resolve());
  }));
  background.push(Promise.all(jobs));
  let done!: () => void, calls = 0;
  const delivered = new Promise<void>(resolve => { done = resolve; });
  observers.push(observeHubRestoration(fixture.root, () => { calls++; done(); }, () => true, 10));
  signalHubRestoration(fixture.root, { enabled: true, hubMachineId: HUB }, HUB);
  await delivered;
  expect(calls).toBe(1);
}, 5000);
it("verified hub restoration calls the private subscriber and disposal stops delivery", async () => {
  const fixture = createReplica("global", BOX); fixtures.push(fixture); mkdirSync(join(fixture.root, "roam"));
  vi.useFakeTimers();
  let done!: () => void, calls = 0;
  const delivered = new Promise<void>(resolve => { done = resolve; });
  const stop = observeHubRestoration(fixture.root, () => { calls++; done(); }, () => true, 10);
  observers.push(stop);
  signalHubRestoration(fixture.root, { enabled: true, hubMachineId: HUB }, HUB);
  vi.advanceTimersByTime(10);
  await delivered;
  expect(calls).toBe(1);
  stop();
  let witnessed!: () => void, witnessCalls = 0;
  const witness = new Promise<void>(resolve => { witnessed = resolve; });
  observers.push(observeHubRestoration(fixture.root, () => { witnessCalls++; witnessed(); }, () => true, 50));
  vi.advanceTimersByTime(50);
  expect(witnessCalls).toBe(0);
  signalHubRestoration(fixture.root, { enabled: true, hubMachineId: HUB }, HUB);
  // Drive the subject's poll before the witness, without relying on real timer order.
  vi.advanceTimersByTime(10);
  vi.advanceTimersByTime(40);
  await witness;
  expect(witnessCalls).toBe(1);
  expect(calls).toBe(1);
}, 5000);
it("a disabled observer does not deliver or replay a restoration", async () => {
  const fixture = createReplica("global", BOX); fixtures.push(fixture);
  vi.useFakeTimers();
  let enabled = false, calls = 0, witnessed!: () => void;
  const witness = new Promise<void>(resolve => { witnessed = resolve; });
  observers.push(observeHubRestoration(fixture.root, () => { calls++; }, () => enabled, 10));
  observers.push(observeHubRestoration(fixture.root, witnessed, () => true, 50));
  signalHubRestoration(fixture.root, { enabled: true, hubMachineId: HUB }, HUB);
  vi.advanceTimersByTime(10);
  vi.advanceTimersByTime(40);
  await witness;
  expect(calls).toBe(0);
  enabled = true;
  vi.advanceTimersByTime(10);
  expect(calls).toBe(0);
}, 5000);
