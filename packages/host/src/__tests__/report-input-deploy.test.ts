import { mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { installLedgerSchema, installLedgerSnapshotSchema, openDb, WORKTREE_SCHEMA } from '@spider/db-core';
import { addRoamSchema } from '@spider/db-core/roam/schema';
import { scratchDbPath } from '@spider/db-core/testutil';
import { commitChange, leaseSnapshot, requestReport, stageLedgerDigest, type Owner, type SnapshotPorts } from '@spider/ledger';
import { collectInputs } from '../ledger/report-input';

it.each(['individual', 'bulk'])('uses the outcome when delivered work has no checkpoint in the %s digest', mode => {
  const root = mkdtempSync(join(dirname(scratchDbPath('ledger')), 'report-outcome-'));
  const db = openDb(join(root, 'fixture.db'));
  onTestFinished(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const owner: Owner = { project: 'worktree:fixture:main', sessionId: 'parent' };
  db.exec(WORKTREE_SCHEMA); addRoamSchema(db, 'worktree', 'local');
  db.prepare('UPDATE roam_meta SET store_key=?').run(owner.project);
  db.exec("INSERT INTO sessions(id, started_at, origin_machine) VALUES ('parent',1,'local')");
  installLedgerSchema(db); installLedgerSnapshotSchema(db);
  const work = commitChange(db, owner, { op: 'add', operationId: 'add', goal: 'Ship', doneWhen: 'Verified', next: 'Test' });
  for (let i = 0; i < 7; i++) commitChange(db, owner, { op: 'record', id: work.id, operationId: `record-${i}`,
    expectedRevision: i + 1, checkpoint: `Progress ${i} ${'x'.repeat(1400)}`,
    references: [{ kind: 'check', destination: `fixture:${i}`, label: `Check ${i}` }] });
  commitChange(db, owner, { op: 'deliver', id: work.id, operationId: 'deliver', expectedRevision: 8,
    outcome: 'The result was verified', verification: { kind: 'check', destination: 'fixture:proof', label: 'Proof' } });
  // Older imported deliveries can lack the current checkpoint even though they have an outcome.
  db.prepare('UPDATE ledger_work SET checkpoint=NULL WHERE id=?').run(work.id);
  const request = requestReport(db, owner, { eventId: 'refresh', ready: true });
  const ports: SnapshotPorts = { isCurrentRun: () => true, unresolved: () => 0, previous: () => null, previousRow: () => null };
  const snapshot = leaseSnapshot(db, owner, request, 'run', ports);
  if (mode === 'individual') {
    expect(collectInputs(snapshot, () => {})).toMatchObject([{ id: work.id, checkpoint: 'The result was verified' }]);
  } else {
    stageLedgerDigest(snapshot, text => text);
    const sections = db.prepare('SELECT part_json FROM ledger_draft_parts').all().map(row => JSON.parse((row as { part_json: string }).part_json));
    expect(sections).toContainEqual(expect.objectContaining({ kind: 'section', id: work.id, text: 'The result was verified' }));
  }
});
