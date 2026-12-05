import { describe, expect, it, vi } from "vitest";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { latestCustomEntry, sessionHistory } from "./session-history.js";
import { billedAssistant, billingTime, windowedHistory } from "./__tests__/fixtures/windowed-session.js";

const readId = (rows: Iterable<{ id: string }>) => Array.from(rows, row => row.id);
const customRow = (id: string, parentId: string, customType: string): SessionEntry =>
  ({ type: "custom", id, parentId, customType, timestamp: billingTime });

describe("session history adapter", () => {
  it("classifies the installed Pi session manager as stock", () => {
    expect(sessionHistory(SessionManager.inMemory(process.cwd()))).toEqual({ kind: "stock" });
  });

  it("classifies each manager once without retaining entry objects", () => {
    let probes = 0;
    const manager = new Proxy({}, { has(target, key) { probes++; return Reflect.has(target, key); } });
    expect(sessionHistory(manager)).toEqual({ kind: "stock" });
    const initialProbes = probes;
    expect(initialProbes).toBeGreaterThan(0);
    expect(sessionHistory(manager)).toEqual({ kind: "stock" });
    expect(probes).toBe(initialProbes);
  });

  it("distinguishes stock from an incomplete history API without reading either", () => {
    const getEntries = vi.fn(() => []);
    const getEntryCount = vi.fn(() => 0); // Also present at runtime on stock Pi.
    const stock = { getEntries, getEntryCount };
    const partial = { ...stock, iterateHistory: vi.fn(() => []) };
    expect(sessionHistory(stock)).toEqual({ kind: "stock" });
    expect(sessionHistory(partial)).toEqual({ kind: "unknown" });
    expect(sessionHistory({ ...partial, iterateHistory: undefined })).toEqual({ kind: "unknown" });
    expect(getEntries).not.toHaveBeenCalled();
    expect(getEntryCount).not.toHaveBeenCalled();
    expect(partial.iterateHistory).not.toHaveBeenCalled();
  });

  it("keeps a captured leaf, physical order, and selector semantics separate", () => {
    const rows = [billedAssistant("root", null, 10), customRow("old", "root", "notice"),
      customRow("sibling", "root", "notice"), customRow("other-type", "sibling", "different")];
    const history = sessionHistory(windowedHistory(() => rows, () => "old"));
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    const select = [{ type: "custom", customType: "notice" }] as const;
    expect(history.entries({ select }, readId)).toEqual({ kind: "known", value: ["old", "sibling"] });
    expect(history.entries({ select, on: { leafId: "old" } }, readId)).toEqual({ kind: "known", value: ["old"] });
    expect(history.metadata({ select, fromOrdinal: 2 }, readId)).toEqual({ kind: "known", value: ["sibling"] });
    expect(history.metadata({ on: { leafId: null } }, readId)).toEqual({ kind: "known", value: [] });
    expect(history.position()).toEqual({ kind: "known", value: { nextOrdinal: 4, lastEntryId: "other-type" } });
    expect(history.ordinal("old")).toEqual({ kind: "known", value: 1 });
    expect(history.ordinal("missing")).toEqual({ kind: "known", value: undefined });
  });

  it("normalizes token-only usage into immutable zero-cost facts", () => {
    const row = billedAssistant("legacy", null, 125);
    Reflect.deleteProperty(row.message.usage, "cost");
    Object.assign(row.message.usage, { irrelevant: "discard me" });
    const manager = windowedHistory(() => [row], () => row.id);
    const facts = Array.from(manager.getUsageRecords());
    expect(facts).toHaveLength(1);
    expect(facts[0]?.usage).toEqual({ input: 125, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 125,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
    expect(Object.isFrozen(facts[0])).toBe(true);
    expect(Object.isFrozen(facts[0]?.usage)).toBe(true);
    expect(Object.isFrozen(facts[0]?.usage.cost)).toBe(true);
  });

  it.each([
    { type: "not-a-type" },
    { type: "usage", role: "assistant" },
    { type: "message", customType: "notice" },
  ])("rejects invalid selectors like Pi: %j", selector => {
    const manager = windowedHistory(() => [], () => null);
    const query = { select: [selector] } as never;
    expect(() => manager.iterateHistory(query)).toThrow("Invalid history selector");
    expect(() => manager.iterateHistoryMetadata(query)).toThrow("Invalid history selector");
  });

  it("reports unknown after a cold iterator fails mid-scan rather than returning partial evidence", () => {
    const row = customRow("old", "root", "notice");
    const manager = windowedHistory(() => [row], () => row.id);
    const getEntries = vi.fn(() => []);
    const history = sessionHistory({ ...manager, getEntries, iterateHistory: () => ({
      *[Symbol.iterator]() {
        yield { ...row };
        throw Error("cold body unreadable");
      },
    }) });
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    expect(history.entries({ select: [{ type: "custom", customType: "notice" }] }, readId)).toEqual({ kind: "unknown" });
    expect(getEntries).not.toHaveBeenCalled();
  });

  it("reads only the newest matching custom snapshot body, falling back when needed", () => {
    const old = customRow("old", "root", "setting");
    const latest = customRow("latest", "root", "setting");
    const rows = [billedAssistant("root", null, 10), old, latest, customRow("unrelated", "latest", "different")];
    const loadStock = vi.fn(() => rows);
    let fail = false;
    const bodies: string[] = [];
    const manager = windowedHistory(() => rows, () => old.id, { readBody(row) {
      bodies.push(row.id);
      if (fail && row.id === latest.id) throw Error("Unreadable latest snapshot");
    } });
    const read = () => latestCustomEntry(manager, "setting", loadStock);
    expect(read()).toEqual({ kind: "known", value: latest });
    fail = true;
    expect(read()).toEqual({ kind: "unknown" });
    expect(latestCustomEntry(manager, "setting", loadStock, undefined, () => manager.getLeafId())).toEqual({ kind: "known", value: old });
    expect(bodies).toEqual(["latest", "latest", "old"]);
    fail = false;
    bodies.length = 0;
    expect(latestCustomEntry(manager, "setting", loadStock, entry => entry.id === "old")).toEqual({ kind: "known", value: old });
    expect(bodies).toEqual(["latest", "old"]);
    expect(loadStock).not.toHaveBeenCalled();
  });

  it("distinguishes an empty branch from a missing indexed checkpoint body", () => {
    const checkpoint: SessionEntry = { type: "compaction", id: "checkpoint", parentId: null, timestamp: billingTime,
      firstKeptEntryId: "checkpoint", summary: "Saved checkpoint", tokensBefore: 8 };
    const manager = windowedHistory(() => [checkpoint], () => null);
    const history = sessionHistory({ ...manager, getEntry: () => undefined });
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    expect(history.latestCompaction()).toEqual({ kind: "known", value: undefined });
    expect(history.latestCompaction({ event: { branchLeafId: checkpoint.id } })).toEqual({ kind: "unknown" });
    expect(history.latestCompaction({ event: { branchLeafId: "missing-leaf" } })).toEqual({ kind: "unknown" });
  });

  it("withholds metadata when the trailing snapshot check fails after an early return", () => {
    const rows = [customRow("first", "root", "notice"), customRow("second", "first", "notice")];
    const bodies = vi.fn();
    let checks = 0;
    const manager = windowedHistory(() => rows, () => "second", {
      assertSnapshot() { if (++checks === 2) throw Error("Stale history snapshot"); }, readBody: bodies,
    });
    const history = sessionHistory(manager);
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    const result = history.metadata({}, entries => {
      for (const entry of entries) return entry.id;
      return undefined;
    });
    expect(result).toEqual({ kind: "unknown" });
    expect(checks).toBe(2);
    expect(bodies).not.toHaveBeenCalled();
  });

  it("does not publish counts when opening a narrow query fails", () => {
    const manager = windowedHistory(() => [], () => null);
    const history = sessionHistory({ ...manager, iterateHistoryMetadata() { throw Error("stale history snapshot"); } });
    if (history.kind !== "windowed") throw Error("Expected a complete windowed API");
    expect(history.metadata({}, readId)).toEqual({ kind: "unknown" });
  });
});
