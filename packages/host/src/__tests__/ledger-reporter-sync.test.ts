import { expect, it, onTestFinished } from "vitest";
import { createReplica } from "@spider/db-core/testutil";
import { applyBatch } from "@spider/db-core/roam/apply";
import { HARD_BATCH_BYTES, validateBatch } from "@spider/db-core/roam/codec";
import { createReplicaEffects } from "@spider/db-core/roam/effects";
import { createExportPolicy } from "@spider/db-core/roam/event-policy";
import { exportBatch } from "@spider/db-core/roam/export";
import { seedSession } from "@spider/db-core/roam/seed";
import { commitChange, previous, previousRow, publishReport, requestReport, unresolved } from "@spider/ledger";
import { runReporter } from "../ledger/reporter";

it.each([false, true])("exports literal sections and preserves notice acknowledgement (silent=%s)", async silent => {
  const machine = "11111111-1111-4111-8111-111111111111";
  const source = createReplica("worktree", machine);
  const dest = createReplica("worktree", "22222222-2222-4222-8222-222222222222");
  onTestFinished(() => { source.close(); dest.close(); });
  const { db } = source;
  const owner = { project: source.storeKey, sessionId: "parent" };
  db.prepare("INSERT INTO sessions(id,started_at,origin_machine) VALUES ('parent',1,?)").run(machine);
  db.prepare("INSERT INTO roam_sessions(session_id,epoch,state) VALUES ('parent',1,'active')").run();
  for (let i = 0; i < 64; i++) {
    const work = commitChange(db, owner, { op: "add", operationId: `add-${i}`, goal: `Goal ${i}`, doneWhen: "Verified", next: "Check" });
    if (i === 0) commitChange(db, owner, { op: "record", operationId: "long", id: work.id,
      expectedRevision: work.revision, checkpoint: "\u001b[31mred\u001b[0m\n" + "word ".repeat(1200) });
    if (i === 1) commitChange(db, owner, { op: "record", operationId: "controls", id: work.id,
      expectedRevision: work.revision, checkpoint: "\u001b[31m\u001b[0m" });
  }
  const request = requestReport(db, owner, { eventId: "report", ready: !silent });
  const result = await runReporter({ db, owner, request, runId: "run", ports: { previous, previousRow, unresolved, isCurrentRun: () => true },
    skills: { "status-report": "a", unslop: "c", bro: "d" },
    model: { overview: async () => JSON.stringify({ text: "Current work" }) },
    signal: new AbortController().signal, maxTurns: 64 });
  expect(result.status).toBe("staged");
  if (result.status !== "staged") return;
  const publication = publishReport(db, owner, { ...result, silent });
  while (!seedSession(db, owner.sessionId, 1, source.storeKey, HARD_BATCH_BYTES).complete) { /* seed all rows */ }
  const policy = createExportPolicy((_path, origin) => ({ machineId: origin, reference: "fixture" }));
  let after = 0;
  for (;;) {
    const artifact = await exportBatch(db, { after, targetBytes: HARD_BATCH_BYTES, batchId: `batch-${after}` }, policy);
    if (!artifact.header.count) break;
    const batch = await validateBatch(artifact, { storeKey: dest.storeKey, senderMachine: artifact.header.senderMachine,
      senderStream: artifact.header.senderStream, now: Date.now() });
    applyBatch(dest.db, batch, { hubMachine: machine, now: Date.now(), effects: createReplicaEffects(() => {}), sessionHome: () => ({ sessionId: owner.sessionId, machineId: machine, epoch: 1, moveId: null, updatedAt: 1 }) });
    after = artifact.header.through;
  }
  expect(dest.db.prepare("SELECT acknowledged_at FROM ledger_notice_intents WHERE publication_id=?").pluck().get(publication.publicationId))
    .toBe(silent ? publication.publishedAt : null);
  const sections = dest.db.prepare("SELECT payload FROM ledger_report_sections WHERE position>0 ORDER BY position").all() as { payload: string }[];
  expect(sections).toHaveLength(64);
  const texts = sections.map(row => JSON.parse(row.payload).text as string);
  for (const text of texts) {
    expect(typeof text).toBe("string");
    expect(text.trim()).not.toBe("");
    expect(text.length).toBeLessThanOrEqual(320);
    expect(text).not.toMatch(/[\p{Cc}\p{Cf}\u2028\u2029]/u);
  }
  expect(texts[0]).toMatch(/^red word /u);
  expect(texts[1]).toBe("…");
  expect(texts[2]).toBe("Done when: Verified");
}, 15_000);
