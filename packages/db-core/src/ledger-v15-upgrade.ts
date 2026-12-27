import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Db } from "./db";
import { LEDGER_CORE_SQL } from "./ledger-schema";
import { LEDGER_REVIEW_SQL } from "./ledger-review-schema";
import { LEDGER_SNAPSHOT_SQL } from "./ledger-snapshot-schema";
import { LEDGER_PUBLICATION_SQL } from "./ledger-publication-schema";
import { GENERATED_SESSION_ROW_TRIGGERS, GENERATED_TRIGGERS } from "./roam/generated";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "./roam/generate";
import { migrateHomeV0 } from "./roam/home-v0-migration";
import { checkRoamStructure, validateRoamLayout } from "./roam/layout";
import { assertLedgerLayoutSafe, putRoot } from "./roam/upgrade-state";
import { seedConvertedWork } from "./roam/seed";
import { checkNativeRows, nativeLedgerDigest } from "./roam/ledger-seed";
import { describeSeed } from "./roam/upgrade-readback";
import type { Scope } from "./roam/types";
import { canonicalScopedJson, matchingSavedFileIdentity, scopedFileIdentity } from "./roam/scoped-prefix";
import { preserveHeldTodos } from "./roam/upgrade-deploy";
import { validUnicode } from "./roam/hlc";
import type { CheckedFile, HomeCut, HomeProof, Mapping, RootProof, Selected } from "./roam/upgrade-contracts";
import type { LegacyInventory } from "./roam/upgrade-input";

function validTimestamp(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 0 && ms < Date.UTC(10000, 0);
}

function validText(value: unknown): value is string {
  return validUnicode(value) && !!value.trim() && !value.includes("\0");
}

function normalizeGoal(text: string): string {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function selectedDigest(row: Omit<Selected, "digest">): string {
  const { instance, id, session, uuid, seq, text, created, updated } = row;
  return createHash("sha256").update(canonicalScopedJson({ instance, id, session, uuid, seq, text, created, updated })).digest("hex");
}

/** Map only the sources already selected by the checked migration input. */
export function copyOpenTodos(db: Db, roots: readonly HomeCut[], savedInstance?: string): void {
  if (!db.raw.inTransaction) throw new Error("Todo conversion requires a transaction");
  const file = scopedFileIdentity(db.raw.name);
  const instance = savedInstance ? matchingSavedFileIdentity(file, savedInstance)?.instance : file.instance;
  if (!instance) throw new Error("Todo source identity changed");
  let read: ReturnType<Db["prepare"]> | undefined;
  const seenRoots = new Set<string>();
  const seenSources = new Set<string>();
  const seenWork = new Map<string, { rootKey: string; row: Selected }>();
  const ordered = [...roots].sort((a, b) => compare(a.project, b.project) || compare(a.root, b.root));
  const groups: { project: string; root: string; rows: Selected[] }[] = [];
  for (const cut of ordered) {
    if (!validText(cut.project) || !validText(cut.root)) throw new Error("Invalid selected root");
    const rootKey = JSON.stringify([cut.project, cut.root]);
    if (seenRoots.has(rootKey)) throw new Error("Duplicate selected root");
    seenRoots.add(rootKey);
    if (cut.kind === "waiting") {
      if (db.prepare("SELECT 1 FROM ledger_owners WHERE project=? AND session_id=?").get(cut.project, cut.root)) {
        throw new Error("Waiting root already has an owner");
      }
      continue;
    }
    const rows = [...cut.rows];
    rows.sort((a, b) => Number(a.session !== cut.root) - Number(b.session !== cut.root) ||
      compare(a.session, b.session) || a.seq - b.seq || compare(a.uuid, b.uuid) || a.id - b.id || compare(a.instance, b.instance));
    const uniqueRows: Selected[] = [];
    for (const row of rows) {
      if (!/^[a-f0-9]{64}$/.test(row.instance) || !Number.isSafeInteger(row.id) || !validText(row.session) ||
          !validText(row.text) || !validText(row.uuid) ||
          !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(row.uuid) ||
          !Number.isSafeInteger(row.seq) || row.seq < 1 || !validTimestamp(row.created) ||
          !(row.updated === null || validTimestamp(row.updated))) throw new Error("Invalid selected todo");
      const { digest, ...fields } = row;
      if (!/^[a-f0-9]{64}$/.test(digest) || selectedDigest(fields) !== digest) {
        throw new Error("Selected todo digest mismatch");
      }
      const sourceKey = JSON.stringify([row.instance, row.id]);
      const operationId = JSON.stringify(["todo", row.session, row.uuid]);
      if (seenSources.has(sourceKey)) throw new Error("Duplicate selected todo source");
      seenSources.add(sourceKey);
      if (row.instance === instance) {
        read ??= db.prepare(`SELECT id,session_id,seq,uuid,text,created_at,updated_at,done FROM todos NOT INDEXED WHERE id=?`);
        const original = read.get(row.id) as { id: number; session_id: string; seq: number; uuid: string; text: string;
          created_at: number; updated_at: number | null; done: number } | undefined;
        if (!original || original.id !== row.id || original.session_id !== row.session || original.seq !== row.seq ||
            original.uuid !== row.uuid || original.text !== row.text || original.created_at !== row.created ||
            original.updated_at !== row.updated || original.done !== 0) throw new Error("Selected todo changed");
      }
      const previous = seenWork.get(operationId);
      if (previous) {
        const other = previous.row;
        if (previous.rootKey !== rootKey || other.seq !== row.seq || other.text !== row.text ||
            other.created !== row.created || other.updated !== row.updated) throw new Error("Conflicting selected todo originals");
      } else {
        seenWork.set(operationId, { rootKey, row });
        uniqueRows.push(row);
      }
    }
    groups.push({ project: cut.project, root: cut.root, rows: uniqueRows });
  }
  const owner = db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,?,?,?)");
  const work = db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,
    state,next,revision,owner_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'next',?,1,?,?,?)`);
  const event = db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,
    source_event_id,time,phase,decision,reason,evidence,result,change_json) VALUES (?,?,?,?,1,?,?,?,?,'add',?,'','[]','next',?)`);
  const operation = db.prepare(`INSERT INTO ledger_operations(project,session_id,operation_id,digest,receipt_json) VALUES (?,?,?,?,?)`);
  const doneWhen = "Verify the outcome described in the goal.";
  for (const group of groups) {
    const { project, root, rows } = group;
    if (!rows.length) {
      if (db.prepare("SELECT 1 FROM ledger_owners WHERE project=? AND session_id=?").get(project, root)) {
        throw new Error("Empty selected root already has an owner");
      }
      continue;
    }
    owner.run(project, root, rows.length, rows.length + 1);
    const goals = new Set<string>();
    const expectedWork: Array<Record<string, string | number>> = [];
    const expectedEvents: Array<Record<string, string | number>> = [];
    const expectedOperations: Array<{ operation_id: string; digest: string; receipt_json: string }> = [];
    for (const [index, todo] of rows.entries()) {
      const number = index + 1;
      const operationId = JSON.stringify(["todo", todo.session, todo.uuid]);
      const id = `work:${operationId}`;
      const created = new Date(todo.created).toISOString();
      const updated = new Date(todo.updated ?? todo.created).toISOString();
      let goal = todo.text;
      for (let n = 1; goals.has(normalizeGoal(goal)); n++) {
        goal = `${todo.text} (${todo.uuid})${n === 1 ? "" : ` ${n}`}`;
      }
      const normalized = normalizeGoal(goal);
      goals.add(normalized);
      const command = { op: "add", operationId, goal, doneWhen, next: todo.text };
      const digest = createHash("sha256").update(JSON.stringify(command, Object.keys(command).sort())).digest("hex");
      const receipt = JSON.stringify({ id, displayNumber: number, revision: 1, ownerRevision: number });
      const change = JSON.stringify({ command });
      work.run(id, project, root, number, goal, normalized, doneWhen, todo.text, number, created, updated);
      event.run(`event:${operationId}`, project, root, id, number, root, `parent:${operationId}`, created, goal, change);
      operation.run(project, root, operationId, digest, receipt);
      expectedWork.push({ id, display_number: number, goal, normalized_goal: normalized, done_when: doneWhen, state: "next",
        next: todo.text, revision: 1, owner_revision: number, created_at: created, updated_at: updated });
      expectedEvents.push({ id: `event:${operationId}`, work_id: id, revision: 1, owner_revision: number, actor: root,
        source_event_id: `parent:${operationId}`, time: created, phase: "add", decision: goal, reason: "", evidence: "[]",
        result: "next", change_json: change });
      expectedOperations.push({ operation_id: operationId, digest, receipt_json: receipt });
    }
    expectedOperations.sort((a, b) => compare(a.operation_id, b.operation_id));
    const actualOwner = db.prepare("SELECT revision,next_number FROM ledger_owners WHERE project=? AND session_id=?").get(project, root);
    const actualWork = db.prepare(`SELECT id,display_number,goal,normalized_goal,done_when,state,next,revision,owner_revision,created_at,updated_at
      FROM ledger_work WHERE project=? AND session_id=? ORDER BY display_number`).all(project, root);
    const actualEvents = db.prepare(`SELECT id,work_id,revision,owner_revision,actor,source_event_id,time,phase,decision,reason,evidence,result,change_json
      FROM ledger_events WHERE project=? AND session_id=? ORDER BY owner_revision`).all(project, root);
    const actualOperations = db.prepare(`SELECT operation_id,digest,receipt_json FROM ledger_operations
      WHERE project=? AND session_id=? ORDER BY operation_id`).all(project, root);
    if (JSON.stringify(actualOwner) !== JSON.stringify({ revision: rows.length, next_number: rows.length + 1 }) ||
        JSON.stringify(actualWork) !== JSON.stringify(expectedWork) || JSON.stringify(actualEvents) !== JSON.stringify(expectedEvents) ||
        JSON.stringify(actualOperations) !== JSON.stringify(expectedOperations)) throw new Error("Incomplete selected todo mapping");
  }
}

/** Recheck a committed native result before granting access to the root. */
export function verifyNativeConversion(db: Db, proof: Extract<RootProof, { kind: "native" }>): void {
  if (db.raw.inTransaction || Number(db.pragma("user_version")) !== 15) {
    throw new Error("Native readback requires a committed schema 15 store");
  }
  db.raw.transaction(() => checkNativeRows(db, proof)).deferred();
}

function verifyRepoSnapshot(db: Db, repo: LegacyInventory): void {
  if (!Object.hasOwn(repo.tables, "todos")) throw new Error("Missing repo todo inventory");
  const expected = repo.tables.todos;
  const present = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='todos'").get();
  if (expected === null && !present) return;
  if (!expected || !present) throw new Error("Repo todo source changed");
  const columns = (db.prepare("PRAGMA table_info(todos)").all() as { name: string }[]).map(column => column.name);
  if (JSON.stringify(columns) !== JSON.stringify(expected.columns)) throw new Error("Repo todo columns changed");
  const rows = db.prepare("SELECT * FROM todos NOT INDEXED").safeIntegers().all() as Record<string, unknown>[];
  const normalized = rows.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (typeof value === "bigint") {
      const number = Number(value);
      if (!Number.isSafeInteger(number)) throw new Error("Unsafe repo todo integer");
      return [key, number];
    }
    if (Buffer.isBuffer(value)) return [key, { blobBase64: value.toString("base64") }];
    if (value === null || typeof value === "string" || typeof value === "number" && Number.isFinite(value)) return [key, value];
    throw new Error("Invalid repo todo value");
  })));
  const canonical = (items: Record<string, unknown>[]) => items.map(canonicalScopedJson).sort();
  if (JSON.stringify(canonical(normalized)) !== JSON.stringify(canonical(expected.rows))) {
    throw new Error("Repo todo source changed");
  }
}

/** Homes must be independently read and authenticated by the migration caller. */
export function verifyRepoDisposition(repo: LegacyInventory, homes: readonly HomeProof[]): void {
  if (repo.scope !== "repo" || !/^[a-f0-9]{64}$/.test(repo.file.instance) || !Object.hasOwn(repo.tables, "todos")) {
    throw new Error("Invalid repo inventory");
  }
  const todos = repo.tables.todos;
  if (todos === null) return;
  if (!todos || !["id", "session_id", "seq", "text", "done", "created_at", "updated_at"].every(column => todos.columns.includes(column))) {
    throw new Error("Unsupported repo todo inventory");
  }
  const mappings = new Map<number, { session: string; uuid: string; digest: string; workId: string; number: number }>();
  for (const home of homes) {
    if (!/^[a-f0-9]{64}$/.test(home.manifest) || !/^[a-f0-9]{64}$/.test(home.readback)) throw new Error("Invalid home readback");
    const numbers = new Map<number, string>();
    const works = new Map<string, number>();
    for (const mapping of home.root.mapping) {
      if (!Number.isSafeInteger(mapping.number) || mapping.number < 1 ||
          numbers.has(mapping.number) && numbers.get(mapping.number) !== mapping.workId ||
          works.has(mapping.workId) && works.get(mapping.workId) !== mapping.number) {
        throw new Error("Conflicting home mapping numbers");
      }
      numbers.set(mapping.number, mapping.workId);
      works.set(mapping.workId, mapping.number);
      if (mapping.instance !== repo.file.instance) continue;
      if (!Number.isSafeInteger(mapping.id) || mappings.has(mapping.id)) throw new Error("Conflicting repo source mappings");
      mappings.set(mapping.id, mapping);
    }
  }
  const ids = new Set<number>();
  const openIds = new Set<number>();
  for (const row of todos.rows) {
    const { id, session_id: session, seq, text, done, created_at: created, updated_at: updated, uuid } = row;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || ids.has(id) || !validText(session) ||
        typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1 || !validText(text) ||
        (done !== 0 && done !== 1) || typeof created !== "number" || !validTimestamp(created) ||
        !(updated === null || typeof updated === "number" && validTimestamp(updated))) {
      throw new Error("Invalid repo todo inventory");
    }
    ids.add(id);
    if (done === 1) continue;
    openIds.add(id);
    if (!validText(uuid) || !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(uuid)) {
      throw new Error("Open repo todo has no original UUID");
    }
    const mapping = mappings.get(id);
    const fields = { instance: repo.file.instance, id, session, uuid, seq, text, created, updated };
    const workId = `work:${JSON.stringify(["todo", session, uuid])}`;
    if (!mapping || mapping.session !== session || mapping.uuid !== uuid || mapping.workId !== workId ||
        mapping.digest !== selectedDigest(fields)) throw new Error("Repo todo has no matching committed home mapping");
  }
  if ([...mappings.keys()].some(id => !openIds.has(id))) throw new Error("Home mapping has no open repo source");
}

function selectedMapping(db: Db, cut: Exclude<HomeCut, { kind: "waiting" }>): Mapping[] {
  return cut.rows.map(row => {
    const workId = `work:${JSON.stringify(["todo", row.session, row.uuid])}`;
    const number = db.prepare("SELECT display_number FROM ledger_work WHERE id=? AND project=? AND session_id=?")
      .pluck().get(workId, cut.project, cut.root) as number | undefined;
    if (!Number.isSafeInteger(number) || !number || number < 1) throw new Error("Missing selected todo mapping");
    return { instance: row.instance, id: row.id, session: row.session, uuid: row.uuid, digest: row.digest, workId, number };
  }).sort((a, b) => a.number - b.number || compare(a.instance, b.instance) || a.id - b.id);
}

function commitSelectedRoots(db: Db, checked: CheckedFile): void {
  copyOpenTodos(db, checked.roots, checked.inventory.file.instance);
  const roots = [...checked.roots].sort((a, b) => compare(a.project, b.project) || compare(a.root, b.root));
  for (const cut of roots) {
    if (cut.kind === "waiting") {
      const { kind: _kind, ...origin } = cut;
      putRoot(db, cut.project, cut.root, { kind: "waiting", origin, expected: null });
    } else if (cut.kind === "home") {
      const range = seedConvertedWork(db, { project: cut.home.key, sessionId: cut.root, epoch: cut.epoch });
      // An empty root owns no slots, including those emitted by earlier siblings.
      const value = describeSeed(db, cut, range.ids.length ? range : {
        after: cut.home.through, through: cut.home.through, ids: [],
      });
      putRoot(db, cut.project, cut.root, { kind: "home", value, mapping: selectedMapping(db, cut) });
    } else {
      const { kind: _kind, rows: _rows, ...owner } = cut;
      const rows = nativeLedgerDigest(db, owner);
      putRoot(db, cut.project, cut.root, { kind: "native", owner, mapping: selectedMapping(db, cut), rows, enrollment: null });
    }
  }
}

/** Called inside migrate's immediate transaction, before the version stamp. */
export function upgradeLedgerV15(db: Db, scope: Scope, options: {
  from: "fresh" | "pre14" | "v14"; projectKey?: string; upgrade?: CheckedFile;
}): void {
  if (!options || !["fresh", "pre14", "v14"].includes(options.from)) {
    throw new Error("An explicit Ledger layout source is required");
  }
  const { from, upgrade } = options;
  if (!upgrade) assertLedgerLayoutSafe(db, from);
  else {
    if (!db.raw.inTransaction || from === "fresh" || upgrade.inventory.scope !== scope ||
        upgrade.inventory.version !== Number(db.pragma("user_version")) ||
        !matchingSavedFileIdentity(scopedFileIdentity(db.raw.name), upgrade.inventory.file.instance)) {
      throw new Error("Checked upgrade file identity or transaction changed");
    }
    const meta = db.prepare("SELECT machine_id,stream_id,store_key,capture_enabled,importing FROM roam_meta WHERE id=1").get() as
      { machine_id: string; stream_id: string; store_key: string | null; capture_enabled: number; importing: number } | undefined;
    if (!meta || meta.machine_id !== upgrade.machine || upgrade.inventory.machine !== null && meta.machine_id !== upgrade.inventory.machine ||
        upgrade.inventory.stream !== null && meta.stream_id !== upgrade.inventory.stream ||
        upgrade.inventory.storeKey !== null && meta.store_key !== upgrade.inventory.storeKey) {
      throw new Error("Checked upgrade store identity changed");
    }
    const head = db.prepare("SELECT coalesce(max(seq),0) FROM roam_changes").pluck().get() as number;
    if (!Number.isSafeInteger(head) || head < 0 || upgrade.inventory.head !== null && head !== upgrade.inventory.head) {
      throw new Error("Checked upgrade cut changed");
    }
    if (scope !== "worktree" && upgrade.roots.length) throw new Error("Non worktree upgrade has roots");
    for (const cut of upgrade.roots) {
      if (cut.kind === "native") {
        if (!isAbsolute(cut.project) || cut.project !== upgrade.inventory.nativeProject || meta.store_key !== null ||
            upgrade.inventory.storeKey !== null || meta.capture_enabled !== 0 || meta.importing !== 0 || head !== 0 ||
            ["roam_sessions", "roam_seed_progress", "roam_cursors", "roam_receipts", "roam_versions"].some(table =>
              db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())) throw new Error("Native conversion lacks original local authority");
      } else if (cut.project !== meta.store_key || cut.kind === "home" && (cut.home.machine !== meta.machine_id ||
          cut.home.instance !== upgrade.inventory.file.instance || cut.home.key !== cut.project || cut.home.stream !== meta.stream_id ||
          cut.home.through !== upgrade.inventory.head)) {
        throw new Error("Checked upgrade root identity changed");
      }
    }
  }
  let sessionRows = false;
  let old: ReturnType<typeof checkRoamStructure> | undefined;
  if (from !== "fresh" && scope === "global") migrateHomeV0(db);
  if (from === "v14") {
    const checked = checkRoamStructure(db, scope, GENERATED_TRIGGERS[scope], GENERATED_SESSION_ROW_TRIGGERS, 14);
    old = checked;
    const replaced = new Set([...GENERATED_TRIGGERS[scope], ...(checked.hasSessionRows ? GENERATED_SESSION_ROW_TRIGGERS : [])]
      .map(trigger => trigger.name));
    // Replacing an already-current definition is safe; compare SQLite's stored SQL exactly.
    const current = new Map([...GENERATED_V15_TRIGGERS[scope], ...(checked.hasSessionRows ? GENERATED_V15_SESSION_ROW_TRIGGERS : [])]
      .map(trigger => [trigger.name, trigger.sql.trim().replace(/;$/, "")]));
    for (const trigger of checked.actual) {
      if (replaced.has(trigger.name) && current.get(trigger.name) === trigger.sql) checked.drift.delete(trigger.name);
    }
    sessionRows = checked.hasSessionRows && !GENERATED_SESSION_ROW_TRIGGERS.some(trigger => checked.drift.has(trigger.name));
    // Unknown triggers on retired todo tables remain in the pre-upgrade backup.
    // Refuse rather than replace an unknown trigger on a surviving table.
    const unsafe = checked.actual.filter(trigger => replaced.has(trigger.name) && checked.drift.has(trigger.name) &&
      trigger.tbl_name !== "todos" && trigger.tbl_name !== "todos_fts");
    if (unsafe.length) throw new Error(`Roaming trigger layout drift: ${unsafe.map(trigger => trigger.name).sort().join(", ")}`);
    if (upgrade && old.drift.size) throw new Error(`Roaming trigger layout drift: ${[...old.drift].sort().join(", ")}`);
  }
  if (scope === "worktree") {
    for (const sql of [LEDGER_CORE_SQL, LEDGER_REVIEW_SQL, LEDGER_SNAPSHOT_SQL, LEDGER_PUBLICATION_SQL]) db.exec(sql);
    if (upgrade) commitSelectedRoots(db, upgrade);
  }
  if (scope === "worktree" && upgrade) preserveHeldTodos(db, upgrade);
  if (scope === "repo" && upgrade) {
    verifyRepoSnapshot(db, upgrade.inventory);
    const held = preserveHeldTodos(db, upgrade);
    const { tables } = upgrade.inventory;
    if (held.size && tables.todos) {
      const todos = { ...tables.todos, rows: tables.todos.rows.filter(row => !held.has(String(row.id))) };
      verifyRepoDisposition({ ...upgrade.inventory, tables: { ...tables, todos } }, upgrade.homes);
    } else verifyRepoDisposition(upgrade.inventory, upgrade.homes);
  }
  if (old) {
    for (const trigger of GENERATED_TRIGGERS[scope]) db.exec(`DROP TRIGGER IF EXISTS main.${trigger.name}`);
    if (old.hasSessionRows) for (const trigger of GENERATED_SESSION_ROW_TRIGGERS) db.exec(`DROP TRIGGER IF EXISTS main.${trigger.name}`);
    if (old.drift.size) {
      const drift = `Roaming trigger layout drift: ${[...old.drift].sort().join(", ")}`;
      const problem = old.meta.problem;
      db.prepare("UPDATE roam_meta SET capture_enabled=0, problem=? WHERE id=1")
        .run(!problem ? drift : problem.includes(drift) ? problem : `${problem}; ${drift}`);
    }
  }
  if (scope === "repo") {
    db.exec("DROP TABLE IF EXISTS main.todos_fts; DROP TABLE IF EXISTS main.todos");
  }
  if (scope === "worktree") {
    if (from !== "fresh") {
      db.exec("DROP TABLE IF EXISTS main.todos_fts; DROP TABLE IF EXISTS main.todos");
      db.exec(`UPDATE roam_meta SET roamable=1, problem=NULL WHERE roamable=0
        AND problem GLOB 'Duplicate todo sequence for row IDs *' AND instr(problem,';')=0`);
    }
  }
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Foreign key violation upgrading to schema 15");
  for (const trigger of GENERATED_V15_TRIGGERS[scope]) db.exec(trigger.sql);
  if (sessionRows) for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  validateRoamLayout(db, scope);
}
