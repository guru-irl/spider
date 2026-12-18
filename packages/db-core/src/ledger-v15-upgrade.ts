import { seedConvertedWork } from "./roam/seed";
import { createHash } from "node:crypto";
import { basename, dirname, isAbsolute } from "node:path";
import type { Db } from "./db";
import { LEDGER_CORE_SQL } from "./ledger-schema";
import { LEDGER_REVIEW_SQL } from "./ledger-review-schema";
import { LEDGER_SNAPSHOT_SQL } from "./ledger-snapshot-schema";
import { LEDGER_PUBLICATION_SQL } from "./ledger-publication-schema";
import { GENERATED_SESSION_ROW_TRIGGERS, GENERATED_TRIGGERS } from "./roam/generated";
import { GENERATED_V15_SESSION_ROW_TRIGGERS, GENERATED_V15_TRIGGERS } from "./roam/generated-v15";
import { migrateHomeV0 } from "./roam/home-v0-migration";
import { checkRoamStructure, validateRoamLayout } from "./roam/layout";
import type { Scope } from "./roam/types";

type Todo = {
  id: number; session_id: string; seq: number; uuid: string; text: string;
  created_at: number; updated_at: number | null;
};

function nativeProject(file: string): string | undefined {
  if (isAbsolute(file) && basename(file) === "project.db" && basename(dirname(file)) === ".spider") {
    return dirname(dirname(file));
  }
}

function validTimestamp(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 0 && ms < Date.UTC(10000, 0);
}

function validText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && !value.includes("\0");
}

function normalizeGoal(text: string): string {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function copyOpenTodos(db: Db, projectKey?: string): void {
  const project = db.prepare("SELECT store_key FROM roam_meta WHERE id=1").pluck().get() ?? nativeProject(db.raw.name) ?? projectKey;
  const parent = db.prepare("SELECT parent_session_id FROM sessions WHERE id=?").pluck();
  const replica = db.prepare("SELECT 1 FROM roam_sessions WHERE session_id=? AND state<>'active'");
  let invalid = 0;
  let workers = 0;
  const byOwner = new Map<string, Todo[]>();
  const todos = db.prepare(`SELECT id, session_id, seq, uuid, text, created_at, updated_at FROM todos NOT INDEXED
    WHERE done=0 ORDER BY session_id, seq, uuid, id`).all() as Todo[];
  for (const todo of todos) {
    if (!validText(project) || !validText(todo.text) || !validText(todo.uuid) ||
        !/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(todo.uuid) ||
        !Number.isSafeInteger(todo.seq) || todo.seq < 1 || !validTimestamp(todo.created_at) ||
        !validTimestamp(todo.updated_at ?? todo.created_at)) {
      invalid++;
      continue;
    }
    const seen = new Set<string>();
    let session: unknown = todo.session_id;
    while (true) {
      if (!validText(session) || seen.has(session)) {
        invalid++;
        break;
      }
      seen.add(session);
      const next = parent.get(session);
      if (next === null || next === undefined) {
        // Only the owner's own todos replicated in v14. Local workers on a
        // former home belong in the backup, not the new home's history.
        if (session !== todo.session_id && replica.get(session)) {
          workers++;
          break;
        }
        const group = byOwner.get(session) ?? [];
        group.push(todo);
        byOwner.set(session, group);
        break;
      }
      session = next;
    }
  }

  if (invalid || workers) {
    const reason = validText(project) ? "invalid open" : "open";
    const detail = validText(project) ? "" : " (missing project key)";
    const skipped = [];
    if (invalid) skipped.push(`${invalid} ${reason} todo${invalid === 1 ? "" : "s"}${detail}`);
    if (workers) skipped.push(`${workers} worker todo${workers === 1 ? "" : "s"} on this replica`);
    console.warn(`Spider skipped ${skipped.join(" and ")}; see the pre-upgrade backup.`);
  }
  const owner = db.prepare("INSERT INTO ledger_owners(project,session_id,revision,next_number) VALUES (?,?,?,?)");
  const work = db.prepare(`INSERT INTO ledger_work(id,project,session_id,display_number,goal,normalized_goal,done_when,
    state,next,revision,owner_revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'next',?,1,?,?,?)`);
  const event = db.prepare(`INSERT INTO ledger_events(id,project,session_id,work_id,revision,owner_revision,actor,
    source_event_id,time,phase,decision,reason,evidence,result,change_json) VALUES (?,?,?,?,1,?,?,?,?,'add',?,'','[]','next',?)`);
  const operation = db.prepare(`INSERT INTO ledger_operations(project,session_id,operation_id,digest,receipt_json) VALUES (?,?,?,?,?)`);
  const doneWhen = "Verify the outcome described in the goal.";
  for (const [session, group] of byOwner) {
    // Keep the replicated prefix identical, including duplicate-goal suffixes.
    group.sort((a, b) => Number(a.session_id !== session) - Number(b.session_id !== session));
    owner.run(project, session, group.length, group.length + 1);
    const goals = new Set<string>();
    for (const [index, todo] of group.entries()) {
      try {
        const number = index + 1;
        const operationId = JSON.stringify(["todo", todo.session_id, todo.uuid]);
        const id = `work:${operationId}`;
        const created = new Date(todo.created_at).toISOString();
        const updated = new Date(todo.updated_at ?? todo.created_at).toISOString();
        let goal = todo.text;
        for (let n = 1; goals.has(normalizeGoal(goal)); n++) {
          goal = `${todo.text} (${todo.uuid})${n === 1 ? "" : ` ${n}`}`;
        }
        const normalized = normalizeGoal(goal);
        goals.add(normalized);
        const command = { op: "add", operationId, goal, doneWhen, next: todo.text };
        // An add from a todo has no nested keys.
        const digest = createHash("sha256").update(JSON.stringify(command, Object.keys(command).sort())).digest("hex");
        const receipt = { id, displayNumber: number, revision: 1, ownerRevision: number };
        work.run(id, project, session, number, goal, normalized, doneWhen, todo.text, number, created, updated);
        event.run(`event:${operationId}`, project, session, id, number, session, `parent:${operationId}`, created, goal, JSON.stringify({ command }));
        operation.run(project, session, operationId, digest, JSON.stringify(receipt));
      } catch (cause) {
        throw new Error(`Cannot migrate todo ${todo.id}`, { cause });
      }
    }
  }
  // Each join is one-to-one by primary key. Verify the IDs against the source,
  // not just against the number of successful inserts.
  const mapped = db.prepare(`SELECT o.session_id, o.revision, o.next_number, count(*) AS n
    FROM todos t NOT INDEXED
    JOIN ledger_work w ON w.id='work:'||json_array('todo',t.session_id,t.uuid)
    JOIN ledger_owners o ON o.project=w.project AND o.session_id=w.session_id
    JOIN ledger_operations p ON p.project=w.project AND p.session_id=w.session_id
      AND p.operation_id=json_array('todo',t.session_id,t.uuid)
    JOIN ledger_events e ON e.work_id=w.id AND e.id='event:'||p.operation_id AND e.phase='add'
    WHERE t.done=0 AND w.display_number=w.owner_revision AND w.display_number<=o.revision
    GROUP BY o.session_id`).all() as { session_id: string; revision: number; next_number: number; n: number }[];
  if (mapped.length !== byOwner.size || mapped.some(row => row.n !== byOwner.get(row.session_id)?.length ||
      row.revision !== row.n || row.next_number !== row.n + 1)) throw new Error("Incomplete open todo migration");
}

/** Called inside migrate's immediate transaction, before the version stamp. */
export function upgradeLedgerV15(db: Db, scope: Scope, options: {
  from?: "fresh" | "pre14" | "v14"; projectKey?: string;
} = {}): void {
  const from = options.from ?? "v14";
  let sessionRows = false;
  if (from !== "fresh" && scope === "global") migrateHomeV0(db);
  if (from === "v14") {
    const old = checkRoamStructure(db, scope, GENERATED_TRIGGERS[scope], GENERATED_SESSION_ROW_TRIGGERS, 14);
    const replaced = new Set([...GENERATED_TRIGGERS[scope], ...(old.hasSessionRows ? GENERATED_SESSION_ROW_TRIGGERS : [])]
      .map(trigger => trigger.name));
    // Replacing an already-current definition is safe; compare SQLite's stored SQL exactly.
    const current = new Map([...GENERATED_V15_TRIGGERS[scope], ...(old.hasSessionRows ? GENERATED_V15_SESSION_ROW_TRIGGERS : [])]
      .map(trigger => [trigger.name, trigger.sql.trim().replace(/;$/, "")]));
    for (const trigger of old.actual) {
      if (replaced.has(trigger.name) && current.get(trigger.name) === trigger.sql) old.drift.delete(trigger.name);
    }
    sessionRows = old.hasSessionRows && !GENERATED_SESSION_ROW_TRIGGERS.some(trigger => old.drift.has(trigger.name));
    // Unknown triggers on retired todo tables remain in the pre-upgrade backup.
    // Refuse rather than replace an unknown trigger on a surviving table.
    const unsafe = old.actual.filter(trigger => replaced.has(trigger.name) && old.drift.has(trigger.name) &&
      trigger.tbl_name !== "todos" && trigger.tbl_name !== "todos_fts");
    if (unsafe.length) throw new Error(`Roaming trigger layout drift: ${unsafe.map(trigger => trigger.name).sort().join(", ")}`);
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
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='todos'").get()) {
      const count = db.prepare("SELECT count(*) FROM todos").pluck().get() as number;
      if (count) console.warn(`Spider skipped ${count} repo todo${count === 1 ? "" : "s"}; see the pre-upgrade backup.`);
    }
    db.exec("DROP TABLE IF EXISTS main.todos_fts; DROP TABLE IF EXISTS main.todos");
  }
  if (scope === "worktree") {
    for (const sql of [LEDGER_CORE_SQL, LEDGER_REVIEW_SQL, LEDGER_SNAPSHOT_SQL, LEDGER_PUBLICATION_SQL]) db.exec(sql);
    if (from !== "fresh") {
      copyOpenTodos(db, options.projectKey);
      db.exec("DROP TABLE main.todos_fts; DROP TABLE main.todos");
      db.exec(`UPDATE roam_meta SET roamable=1, problem=NULL WHERE roamable=0
        AND problem GLOB 'Duplicate todo sequence for row IDs *' AND instr(problem,';')=0`);
      seedConvertedWork(db);
    }
  }
  if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Foreign key violation upgrading to schema 15");
  for (const trigger of GENERATED_V15_TRIGGERS[scope]) db.exec(trigger.sql);
  if (sessionRows) for (const trigger of GENERATED_V15_SESSION_ROW_TRIGGERS) db.exec(trigger.sql);
  validateRoamLayout(db, scope);
}
