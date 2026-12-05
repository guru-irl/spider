import type { CompactionEntry, ExtensionAPI, ExtensionContext, SessionEntry, SessionMessageEntry, SessionProjection } from "@earendil-works/pi-coding-agent";

type HistoryManager = ExtensionContext["sessionManager"];
// An explicit event, even an invalid one, must never select the live leaf.
type CompactionSnapshot = { event: unknown };

type MessageRole = SessionMessageEntry["message"]["role"];
type EntryType = SessionEntry["type"];
type CustomType = "custom" | "custom_message";
type CustomEntry = Extract<SessionEntry, { type: "custom" }>;
type Usage = Extract<SessionEntry, { type: "usage" }>["usage"];
type BillingUsage = Readonly<Omit<Usage, "cost"> & { cost: Readonly<Usage["cost"]> }>;

export type HistorySelector =
  | { type: "message"; role?: MessageRole; customType?: never }
  | { type: CustomType; customType?: string; role?: never }
  | { type: Exclude<EntryType, "message" | CustomType>; role?: never; customType?: never };

export interface SessionHistoryQuery {
  /** Omit for physical order. An explicit leaf selects a root-to-leaf path. */
  on?: { leafId: string | null };
  /** Inclusive physical ordinal, even when a branch is selected. */
  fromOrdinal?: number;
  select?: readonly HistorySelector[];
}

export interface SessionHistoryMetadata extends Pick<SessionEntry, "id" | "parentId" | "type" | "timestamp"> {
  ordinal: number;
  role?: MessageRole;
  customType?: string;
}

export type SessionUsageFact = Readonly<{
  ordinal: number;
  entryId: string;
  timestamp: string;
  usage: BillingUsage;
} & (
  | { source: "assistant"; provider: string; model: string; responseModel?: string; messageTimestamp?: number }
  | { source: "usage"; provider: string; model: string; kind: string }
  | { source: "toolResult" | "compaction" | "branch_summary" }
)>;

type UnknownHistory = { kind: "unknown" };
export type HistoryRead<T> = { kind: "known"; value: T } | UnknownHistory;

export interface HistoryCursor {
  readonly nextOrdinal: number;
  readonly lastEntryId: string | undefined;
}

interface UsageDelta {
  cursor: HistoryCursor;
  restart: boolean;
  facts: readonly SessionUsageFact[];
}

interface WindowedHistory {
  kind: "windowed";
  /** Consume the iterator synchronously here; never return the iterator or let it escape across an await. */
  entries<T>(query: SessionHistoryQuery | undefined, consume: (rows: Iterable<SessionEntry>) => T): HistoryRead<T>;
  metadata<T>(query: SessionHistoryQuery | undefined, consume: (rows: Iterable<SessionHistoryMetadata>) => T): HistoryRead<T>;
  usage<T>(fromOrdinal: number, consume: (facts: Iterable<SessionUsageFact>) => T): HistoryRead<T>;
  usageDelta(previous?: HistoryCursor): HistoryRead<UsageDelta>;
  ordinal(id: string): HistoryRead<number | undefined>;
  position(): HistoryRead<HistoryCursor>;
  contextEntries(): HistoryRead<SessionEntry[]>;
  projection(): HistoryRead<SessionProjection>;
  compaction(id: string): HistoryRead<CompactionEntry | undefined>;
  latestCompaction(snapshot?: CompactionSnapshot): HistoryRead<CompactionEntry | undefined>;
  proseEntries(snapshot?: CompactionSnapshot): HistoryRead<SessionEntry[]>;
}

// Stock Pi exposes getEntryCount at runtime too. It is a requirement for the
// cursor, not a signal that the manager has the new history API.
const narrowMethods = ["getContextBranch", "getBranchSelections", "getSessionAccounting", "getUsageRecords",
  "getEntryOrdinal", "getEntryIdAt", "iterateHistory", "iterateHistoryMetadata"] as const;
const classifications = new WeakMap<object, "stock" | "windowed" | "unknown">();

/** Name incomplete Pi capabilities for the session's background warning. */
export function missingHistoryMethods(manager: object): readonly string[] {
  try {
    const candidate = manager as Partial<Record<typeof narrowMethods[number] | "getEntryCount", unknown>>;
    return ["getEntryCount", ...narrowMethods].filter(method => typeof candidate[method as keyof typeof candidate] !== "function");
  } catch { return ["capability check failed"]; }
}

const diagnosticKey = Symbol.for("spider.history-diagnostics.v1");
const diagnosticHost = globalThis as typeof globalThis & { [diagnosticKey]?: Set<string> };
const warnedSessions = diagnosticHost[diagnosticKey] ??= new Set<string>();

export function registerHistoryDiagnostics(pi: Pick<ExtensionAPI, "on">, report: (ctx: ExtensionContext, text: string) => void): void {
  let activeId: string | undefined;
  pi.on("session_start", (_event, ctx) => {
    const manager = ctx?.sessionManager;
    if (!manager || sessionHistory(manager).kind !== "unknown") return;
    const id = manager.getSessionId();
    activeId = id;
    if (!id || warnedSessions.has(id)) return;
    warnedSessions.add(id);
    const missing = missingHistoryMethods(manager);
    report(ctx, `Session history is unavailable. Missing Pi methods: ${missing.join(", ") || "capability check failed"}. Reopen the session after updating Pi.`);
  });
  pi.on("session_shutdown", (event, ctx) => {
    if (event?.reason === "reload") return;
    const id = ctx?.sessionManager?.getSessionId?.() ?? activeId;
    if (id) warnedSessions.delete(id);
    activeId = undefined;
  });
}

// The installed Pi declarations are intentionally stock. Keep the structural
// compatibility check and the patched method signatures at this boundary.
interface NarrowManager extends Pick<HistoryManager, "getLeafId" | "getEntry" | "buildContextEntries" | "buildSessionProjection"> {
  getEntryCount(): number;
  getEntryIdAt(ordinal: number): string | undefined;
  getEntryOrdinal(id: string): number | undefined;
  getUsageRecords(fromOrdinal?: number): Iterable<SessionUsageFact>;
  iterateHistory(query?: SessionHistoryQuery): Iterable<SessionEntry>;
  iterateHistoryMetadata(query?: SessionHistoryQuery): Iterable<SessionHistoryMetadata>;
}

function attempt<T>(read: () => T): HistoryRead<T> {
  try { return { kind: "known", value: read() }; }
  catch { return { kind: "unknown" }; }
}

function physicalCursor(manager: NarrowManager): HistoryCursor {
  const nextOrdinal = manager.getEntryCount();
  if (!Number.isSafeInteger(nextOrdinal) || nextOrdinal < 0) throw Error("Invalid history count");
  const lastEntryId = nextOrdinal === 0 ? undefined : manager.getEntryIdAt(nextOrdinal - 1);
  if (nextOrdinal > 0 && lastEntryId === undefined) throw Error("Missing physical history tail");
  return { nextOrdinal, lastEntryId };
}

function usageDelta(manager: NarrowManager, previous?: HistoryCursor): UsageDelta {
  const cursor = physicalCursor(manager);
  const restart = !previous || previous.nextOrdinal > cursor.nextOrdinal
    || (previous.nextOrdinal > 0 && previous.lastEntryId !== (previous.nextOrdinal === cursor.nextOrdinal
      ? cursor.lastEntryId : manager.getEntryIdAt(previous.nextOrdinal - 1)));
  const from = restart ? 0 : previous.nextOrdinal;
  // Finish the read before the caller mutates its running totals or advances the cursor.
  const facts = from === cursor.nextOrdinal ? [] : Array.from(manager.getUsageRecords(from));
  return { cursor, restart, facts };
}

function branchScope(manager: NarrowManager, snapshot?: CompactionSnapshot): { leafId: string | null } {
  const leafId = snapshot ? (snapshot.event as { branchLeafId?: unknown } | undefined)?.branchLeafId : manager.getLeafId();
  if (leafId !== null && typeof leafId !== "string") throw Error("Invalid history leaf");
  if (leafId !== null && manager.getEntryOrdinal(leafId) === undefined) throw Error("Missing history leaf");
  return { leafId };
}

function readCompaction(manager: NarrowManager, id: string): CompactionEntry | undefined {
  const entry = manager.getEntry(id);
  if (entry && entry.id !== id) throw Error("History entry ID does not match");
  return entry?.type === "compaction" ? entry : undefined;
}

function latestCompaction(manager: NarrowManager, snapshot?: CompactionSnapshot): CompactionEntry | undefined {
  const on = branchScope(manager, snapshot);
  let id: string | undefined;
  for (const row of manager.iterateHistoryMetadata({ on, select: [{ type: "compaction" }] })) id = row.id;
  if (id === undefined) return undefined;
  const entry = readCompaction(manager, id);
  if (!entry) throw Error("Indexed compaction is unavailable");
  return entry;
}

/** Only stock callers may take their original full-history fallback. */
export function sessionHistory(manager: object): { kind: "stock" } | UnknownHistory | WindowedHistory {
  if ((typeof manager !== "object" && typeof manager !== "function") || manager === null) return { kind: "unknown" };
  let kind = classifications.get(manager);
  if (!kind) {
    const support = attempt(() => {
      if (!narrowMethods.some(method => method in manager)) return "stock";
      const candidate = manager as Partial<Record<typeof narrowMethods[number] | "getEntryCount", unknown>>;
      return (typeof candidate.getEntryCount === "function" && narrowMethods.every(method => typeof candidate[method] === "function"))
        ? "windowed" : "unknown";
    });
    kind = support.kind === "known" ? support.value : "unknown";
    classifications.set(manager, kind);
  }
  if (kind === "unknown") return { kind: "unknown" };
  if (kind === "stock") return { kind: "stock" };
  const narrow = manager as NarrowManager;
  return {
    kind: "windowed",
    // Pi checks each body read against the snapshot; draining would read unused bodies.
    entries: (query, consume) => attempt(() => consume(narrow.iterateHistory(query))),
    metadata: (query, consume) => attempt(() => {
      const iterator = narrow.iterateHistoryMetadata(query)[Symbol.iterator]();
      // A consumer's early exit must not close Pi's iterator before its trailing check.
      const view: Iterable<SessionHistoryMetadata> = { [Symbol.iterator]: () => ({ next: () => iterator.next() }) };
      try {
        const value = consume(view);
        let next = iterator.next();
        while (!next.done) next = iterator.next();
        return value;
      } finally { iterator.return?.(); }
    }),
    usage: (fromOrdinal, consume) => attempt(() => consume(narrow.getUsageRecords(fromOrdinal))),
    usageDelta: previous => attempt(() => usageDelta(narrow, previous)),
    ordinal: id => attempt(() => narrow.getEntryOrdinal(id)),
    position: () => attempt(() => physicalCursor(narrow)),
    contextEntries: () => attempt(() => narrow.buildContextEntries()),
    projection: () => attempt(() => narrow.buildSessionProjection()),
    compaction: id => attempt(() => readCompaction(narrow, id)),
    latestCompaction: snapshot => attempt(() => latestCompaction(narrow, snapshot)),
    proseEntries: snapshot => attempt(() => Array.from(narrow.iterateHistory({ on: branchScope(narrow, snapshot), select: [
      { type: "message", role: "user" }, { type: "message", role: "assistant" },
    ] }))),
  };
}

/** Capture only the selected branch's user and assistant entries, never a window or the file's last leaf. */
export function readOrganismTranscript(manager: HistoryManager, snapshot?: CompactionSnapshot): { kind: "stock" } | HistoryRead<SessionEntry[]> {
  const history = sessionHistory(manager);
  return history.kind === "windowed" ? history.proseEntries(snapshot) : history;
}

/** The latest matching custom row, in physical order unless a leaf is supplied. */
export function latestCustomEntry(
  manager: object,
  customType: string,
  loadStock: () => readonly SessionEntry[] | undefined,
  matches: (entry: CustomEntry) => boolean = () => true,
  activeLeaf?: () => string | null,
): HistoryRead<CustomEntry | undefined> {
  const history = sessionHistory(manager);
  const match = (entry: SessionEntry): entry is CustomEntry => entry.type === "custom" && entry.customType === customType && matches(entry);
  if (history.kind === "stock") return { kind: "known", value: loadStock()?.findLast(match) };
  if (history.kind === "unknown") return history;
  const scope = attempt(() => {
    if (!activeLeaf) return {};
    const leafId = activeLeaf();
    if (leafId !== null && typeof leafId !== "string") throw new Error("Invalid history leaf");
    return { on: { leafId } };
  });
  if (scope.kind === "unknown") return scope;
  const ids = history.metadata({ ...scope.value, select: [{ type: "custom", customType }] }, rows => Array.from(rows, row => row.id));
  if (ids.kind === "unknown") return ids;
  return attempt(() => {
    for (let i = ids.value.length - 1; i >= 0; i--) {
      const id = ids.value[i]!;
      const entry = (manager as NarrowManager).getEntry(id);
      if (!entry || entry.id !== id || entry.type !== "custom" || entry.customType !== customType) throw Error("Indexed custom entry is unavailable");
      if (matches(entry)) return entry;
    }
    return undefined;
  });
}
