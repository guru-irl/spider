import { expect, it } from "vitest";
import { isUsagePage, isUsageRequest, usageReplyBytes } from "../usage-contract.js";

const stream = { source: "a".repeat(32), generation: "b".repeat(32) };
const key = "c".repeat(64);
const first = { version: 1, kind: "usage", mode: "snapshot", source: null, generation: null, through: null, after: null };
const change = { kind: "session", key, revision: 2, fact: { session: key, owner: null } };
const page = { version: 1, ok: true, mode: "snapshot", ...stream, through: 3, after: null, changes: [change], next: `session:${key}`, complete: false };

it("separates snapshot keys from revision cursors and requires a pinned continuation", () => {
  expect(isUsageRequest(first)).toBe(true);
  const next = { ...first, ...stream, through: 3, after: page.next };
  const delta = { ...first, ...stream, mode: "delta", after: 3 };
  expect(isUsageRequest(next)).toBe(true);
  expect(isUsageRequest(delta)).toBe(true);
  for (const bad of [{ ...first, hub: "claimed" }, { ...first, version: 2 }, { ...next, after: 2 },
    { ...next, through: null }, { ...delta, after: page.next }, { ...delta, through: 2 }, { ...delta, after: 1e20 }]) {
    expect(isUsageRequest(bad)).toBe(false);
  }
});

it("checks the exact fact shape, cut, ordering, completion and tombstone rules", () => {
  expect(isUsagePage(page)).toBe(true);
  const delta = { ...page, mode: "delta", after: 1, changes: [{ ...change, fact: null }], next: 2 };
  expect(isUsagePage(delta)).toBe(true);
  expect(isUsagePage({ version: 1, ok: false, error: "not-ready" })).toBe(true);
  for (const bad of [{ ...page, after: page.next }, { ...delta, after: 2 }, { ...page, next: null }, { ...page, complete: true }, { ...page, through: 1 },
    { ...page, changes: [] }, { ...page, changes: [change, change] }, { ...page, changes: delta.changes },
    { ...page, changes: [{ ...change, fact: { ...change.fact, name: "private" } }] },
    { ...page, changes: [{ ...change, kind: "call" }] }, { ...delta, next: 1 },
    { version: 1, ok: false, error: "not-ready", detail: "private" }]) expect(isUsagePage(bad)).toBe(false);
});

it("counts the v0 envelope and newline, accepts 500 changes and refuses 501", () => {
  expect(usageReplyBytes(page)).toBe(Buffer.byteLength(`${JSON.stringify({ ok: true, value: page })}\n`));
  const changes = Array.from({ length: 500 }, (_, i) => ({ ...change, revision: i + 1, fact: null }));
  const full = { ...page, mode: "delta", after: 0, changes, next: null, complete: true, through: 500 };
  expect(isUsagePage(full)).toBe(true);
  expect(isUsagePage({ ...full, through: 501, changes: [...changes, { ...change, revision: 501 }] })).toBe(false);
});

it("requires the predecessor and independent collector health on source changes", () => {
  const source = { ...page, complete: true, next: null, changes: [{ ...change, kind: "source",
    fact: { machine: null, collectedAt: null, completeCoverage: false } }] };
  expect(isUsagePage(source)).toBe(true);
  expect(isUsagePage({ ...source, after: undefined })).toBe(false);
  expect(isUsagePage({ ...source, changes: [{ ...source.changes[0], fact: { machine: null } }] })).toBe(false);
});
