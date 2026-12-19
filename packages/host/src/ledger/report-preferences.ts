import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { latestCustomEntry } from "../session-history";

export interface ReportPreferences {
  readonly instructions: string;
  readonly table: boolean;
}

export interface ReportPreferenceStore {
  read(): ReportPreferences;
  readKnown(): ReportPreferences | undefined;
  update(patch: Partial<ReportPreferences>): ReportPreferences;
}

const entryType = "spider-report-preferences";
const defaults: ReportPreferences = Object.freeze({ instructions: "", table: false });

function validInstructions(value: unknown): value is string {
  return typeof value === "string" && !/[\p{Cc}\p{Cs}]/u.test(value) && Buffer.byteLength(value.trim()) <= 512;
}

/** Pi may coerce strings to booleans or drop nulls. Check the original request. */
export function parsePreferencePatch(input: Record<string, unknown>): Partial<ReportPreferences> | undefined {
  if (Object.keys(input).some(key => !["action", "op", "instructions", "table"].includes(key))) return;
  const { instructions, table } = input;
  if (instructions !== undefined && !validInstructions(instructions)) return;
  if (table !== undefined && typeof table !== "boolean") return;
  return {
    ...(instructions !== undefined && { instructions: instructions.trim() }),
    ...(table !== undefined && { table }),
  };
}

type Snapshot = { kind: "known"; value: ReportPreferences; id?: string } | { kind: "invalid" } | { kind: "unavailable" };

// A fork can reuse the original ID and copy every row. Bind to its creation
// time. Moves can rewrite or remove even the parent session path.
function identity(ctx: ExtensionContext): { sessionId: string; lineage: string } | undefined {
  try {
    const manager = ctx.sessionManager;
    const header = manager.getHeader();
    if (!header || header.type !== "session" || !header.id.trim() || header.id !== manager.getSessionId() ||
        typeof header.timestamp !== "string" || !Number.isFinite(Date.parse(header.timestamp))) return;
    const lineage = createHash("sha256").update(JSON.stringify([header.id, header.timestamp])).digest("hex");
    return { sessionId: header.id, lineage };
  } catch { return; }
}

function record(data: unknown): data is Record<string, unknown> {
  return data !== null && typeof data === "object" && !Array.isArray(data);
}

function restore(ctx: ExtensionContext, sessionId: string, lineage: string): Snapshot {
  try {
    const manager = ctx.sessionManager;
    // Only skip demonstrably foreign rows. A corrupt latest row must not
    // resurrect an earlier note, even when the corrupt row was a reset.
    const read = latestCustomEntry(manager, entryType, () => {
      const rows = manager.getEntries();
      if (!Array.isArray(rows)) throw Error("Session history unavailable");
      return rows;
    }, ({ data }) => {
      if (!record(data)) return true;
      if (typeof data.sessionId === "string" && data.sessionId.trim() && data.sessionId !== sessionId) return false;
      return typeof data.lineage !== "string" || !/^[a-f0-9]{64}$/.test(data.lineage) || data.lineage === lineage;
    });
    if (read.kind === "unknown") return { kind: "unavailable" };
    if (!read.value) return { kind: "known", value: defaults };
    const { id, data } = read.value;
    if (!id || !record(data) || Object.keys(data).length !== 5 || data.version !== 1 || data.sessionId !== sessionId || data.lineage !== lineage ||
        !validInstructions(data.instructions) || data.instructions !== data.instructions.trim() || typeof data.table !== "boolean") {
      return { kind: "invalid" };
    }
    return { kind: "known", id, value: Object.freeze({ instructions: data.instructions, table: data.table }) };
  } catch { return { kind: "unavailable" }; }
}

export function createReportPreferences(pi: Pick<ExtensionAPI, "appendEntry">, ctx: ExtensionContext): ReportPreferenceStore {
  const owner = identity(ctx);
  const current = () => !!owner && process.env.PI_SUBAGENT_CHILD !== "1" && identity(ctx)?.lineage === owner.lineage;
  // Stock Pi copies the entire history on getEntries. Keep that off the startup path.
  let saved: Snapshot | undefined;
  function load(): Snapshot {
    const snapshot: Snapshot = owner && current() ? restore(ctx, owner.sessionId, owner.lineage) : { kind: "unavailable" };
    const warn = snapshot.kind !== "known" && (!saved || saved.kind === "known");
    saved = snapshot;
    if (warn) {
      try { ctx.ui.notify("Cannot restore status preferences. Reports will use defaults.", "warning"); }
      catch { /* A missing UI must not prevent reporting. */ }
    }
    return snapshot;
  }
  function readKnown(): ReportPreferences | undefined {
    const snapshot = !saved || saved.kind === "unavailable" ? load() : saved;
    return snapshot.kind === "known" && current() ? snapshot.value : undefined;
  }
  return {
    readKnown,
    read: () => readKnown() ?? defaults,
    update(input) {
      const patch = parsePreferencePatch(input);
      if (!patch) throw Error("Invalid status preferences.");
      if (!owner || !current() || !ctx.sessionManager.getSessionFile() || typeof pi.appendEntry !== "function") {
        throw Error("Status preference storage unavailable.");
      }
      const before = load();
      if (before.kind === "unavailable" || (before.kind === "invalid" && (patch.table === undefined || patch.instructions === undefined))) {
        throw Error("Cannot determine current status preferences.");
      }
      const previous = before.kind === "known" ? before.value : defaults;
      const instructions = patch.instructions ?? previous.instructions;
      const table = patch.table ?? previous.table;
      if (before.kind === "known" && instructions === previous.instructions && table === previous.table) return previous;
      pi.appendEntry(entryType, { version: 1, ...owner, instructions, table });
      // appendEntry returns void even if admission suppressed the write.
      const after = load();
      if (after.kind !== "known" || !after.id || (before.kind === "known" && after.id === before.id) ||
          after.value.instructions !== instructions || after.value.table !== table) {
        throw Error("Cannot confirm status preferences.");
      }
      return after.value;
    },
  };
}
