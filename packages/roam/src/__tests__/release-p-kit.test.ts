import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { pChecks as checks } from './fixtures/release-p-kit.js';
import type { EndpointEvidence, FleetPin, MachineReceipt, PostInstall, Preflight, TarMember } from './fixtures/release-p-kit.js';
import { fleetFixture, hash, installedFixture, machineFixture, MiB, oChecks, oldMarker, preflightFixture, sealPaneFixture, tarFixture } from './fixtures/release-p-kit-data.js';

// Observe the proposed effect at the edge of the synthetic caller. No effect
// port exists in the proof code or in the draft release kit.
function attempt(verify: () => string | null, effectName: string): { reason: string | null; effects: string[] } {
  const effects: string[] = [];
  const effect = () => effects.push(effectName);
  const reason = verify();
  if (reason === null) effect();
  return { reason, effects };
}

const installHolds: [string, (proof: Preflight) => void, string][] = [
  ['load reaches 6', proof => { proof.admission.load1 = 6; }, 'resources-unproved'],
  ['free space falls below 60 GiB', proof => { proof.admission.freeBytes--; }, 'resources-unproved'],
  ['the Core identity differs', proof => { proof.admission.coreId = 'other-core'; }, 'destination-unproved'],
  ['the install lease expires', proof => { proof.admission.tickMs = proof.admission.lease!.endTickMs; }, 'lease-unproved'],
  ['the lease is for a different stage', proof => { proof.admission.lease!.stage = 'refresh'; }, 'lease-unproved'],
  ['the write lock belongs to a different attempt', proof => { proof.locks.writeLock!.operationId = 'other-attempt'; }, 'write-lock-unproved'],
  ['a moving home appears', proof => { proof.locks.movingHomes = 1; }, 'lock-census-unproved'],
  ['an owner PID is reused', proof => { proof.locks.owners[0].start = 'different-start'; }, 'lock-census-unproved'],
  ['an unexpected holder appears', proof => { proof.locks.holders.push({ store: 'fixture-journal', process: { pid: 44, start: 'other' } }); }, 'lock-census-unproved'],
  ['the relevant journal facts change', proof => { proof.journal.after.relevantSha256 = hash('different facts'); }, 'journal-unproved'],
  ['legacy enrollment remains', proof => { proof.journal.legacyPairs = 'legacy-upgrade-blocked'; }, 'journal-unproved'],
  ['the journal would eat into the configured reserve', proof => { proof.journal.bytes = 90 * MiB + 1; }, 'journal-reserve-unproved'],
  ['the candidate archive digest changes', proof => { proof.build.archiveSha256 = hash('different archive'); }, 'candidate-unproved'],
  ['the config bytes change', proof => { proof.config.configSha256 = hash('changed config'); }, 'config-unproved'],
  ['the path permissions are unproved', proof => { proof.config.privatePathsProved = false; }, 'config-unproved'],
  ['auto reload is on', proof => { proof.config.reloadAuto = true; }, 'config-unproved'],
  ['the endpoint baseline is missing a retained file', proof => { proof.endpoint!.artifacts.pop(); }, 'endpoint-unproved'],
];

describe('live install admission', () => {
  it('admits a known live holder making ordinary SQLite writes with a 72.8 MiB journal', () => {
    const machine = machineFixture(2), proof = preflightFixture(machine);
    expect(attempt(() => checks.install(machine, proof), 'install')).toEqual({ reason: null, effects: ['install'] });
  });

  it.each(installHolds)('holds before install when %s', (_label, change, reason) => {
    const machine = machineFixture(2), proof = preflightFixture(machine);
    change(proof);
    expect(attempt(() => checks.install(machine, proof), 'install')).toEqual({ reason, effects: [] });
  });
});

const postInstallHolds: [string, (proof: PostInstall) => void, string][] = [
  ['a managed field changes with the endpoint digest unchanged', proof => { proof.endpoint.after!.endpoint!.admission = 'legacy'; }, 'endpoint-unproved'],
  ['the managed endpoint package root follows the new release instead of staying pinned', proof => {
    proof.endpoint.after!.endpoint!.package!.root = proof.build.activeRoot;
  }, 'endpoint-unproved'],
  ['the staged endpoint digest changes', proof => { proof.endpoint.after!.artifacts[0][1] = hash('different endpoint'); }, 'endpoint-unproved'],
  ['a pushed package file digest changes', proof => {
    proof.endpoint.after!.artifacts.find(([name]) => name.startsWith('packages/') && name.endsWith('/viewer.mjs'))![1] = hash('different viewer');
  }, 'endpoint-unproved'],
  ['a previous staged endpoint mode changes', proof => {
    proof.endpoint.after!.artifacts.find(([name]) => name === `endpoints/pane-endpoint-${proof.endpoint.after!.previousDigest}.mjs`)![2] = 0o640;
  }, 'endpoint-unproved'],
  ['the previous pushed package drops an entry from both observations and the receipt', proof => {
    for (const side of ['before', 'after'] as const) {
      const view = proof.endpoint[side]!;
      const entry = posix.join('packages', view.previousPackage!.digest, 'dist', 'herdr', 'viewer-pi.mjs');
      view.artifacts = view.artifacts.filter(([name]) => name !== entry);
      sealPaneFixture(view);
      proof.endpoint.receipt[side] = { ...view.snapshot };
    }
  }, 'endpoint-unproved'],
  ['a non-pushed registry root stays on the old release', proof => {
    const view = proof.endpoint.after!;
    view.snapshot.root = proof.endpoint.before!.snapshot.root;
    sealPaneFixture(view);
    proof.endpoint.receipt.after = { ...view.snapshot };
    proof.endpoint.receipt.disposition = 'unchanged';
  }, 'registry-root-unproved'],
  ['the receipt calls a stale non-package root verified pushed', proof => {
    proof.endpoint.receipt.disposition = 'verified-pushed-root';
    for (const side of ['before', 'after'] as const) {
      const view = proof.endpoint[side]!;
      view.snapshot.root = proof.endpoint.before!.snapshot.root;
      view.snapshot.verifiedPushedRoot = true;
      sealPaneFixture(view);
      proof.endpoint.receipt[side] = { ...view.snapshot };
    }
  }, 'registry-root-unproved'],
  ['a registry receipt disagrees with the final read back', proof => {
    proof.endpoint.receipt.after!.registrySha256 = hash('not the observed registry');
  }, 'registry-receipt-unproved'],
  ['the package publication receipt names different installed files', proof => {
    proof.build.publication!.filesSha256 = hash('other file set');
  }, 'publication-unproved'],
  ['the selected CLI resolves to an older release', proof => {
    proof.build.selectedCli = posix.join('/fixture/old', 'dist', 'roam', 'cli.mjs');
  }, 'installed-build-unproved'],
];

describe('final install proof', () => {
  it.each(['advanced', 'pushed', 'unchanged'] as const)('permits %s when managed admission and both artifact trees match', shape => {
    const machine = machineFixture(1), proof = installedFixture(machine, shape);
    expect(attempt(() => checks.postInstall(machine, proof), 'refresh')).toEqual({ reason: null, effects: ['refresh'] });
  });

  it('does not require a first endpoint admission for a proved absent registry', () => {
    const machine = machineFixture(1), proof = installedFixture(machine);
    const absent: EndpointEvidence = { before: null, after: null, receipt: { disposition: 'absent', before: null, after: null } };
    expect(checks.postInstall(machine, { ...proof, endpoint: absent })).toBeNull();
  });

  it.each(postInstallHolds)('holds before refresh when %s', (_label, change, reason) => {
    const machine = machineFixture(1), proof = installedFixture(machine);
    change(proof);
    expect(attempt(() => checks.postInstall(machine, proof), 'refresh')).toEqual({ reason, effects: [] });
  });
});

const fleetHolds: [string, (pin: FleetPin, receipts: MachineReceipt[]) => void, string][] = [
  ['only seven receipts arrive', (_pin, receipts) => { receipts.pop(); }, 'fleet-roster-unproved'],
  ['eight receipts repeat one UUID and omit another', (_pin, receipts) => { receipts[7] = receipts[6]; }, 'fleet-roster-unproved'],
  ['an eighth receipt names an unapproved UUID', (_pin, receipts) => { receipts[7].machineId = '00000000-0000-4000-8000-000000000099'; }, 'fleet-roster-unproved'],
  ['one peer is offline', (_pin, receipts) => { receipts[7].online = false; }, 'fleet-round-unproved'],
  ['a receipt is from a prior round', (_pin, receipts) => { receipts[7].round = 'old-round'; }, 'fleet-round-unproved'],
  ['a loaded N supervisor remains under the P pointer', (_pin, receipts) => { receipts[1].consumers.loaded[0].marker = oldMarker; }, 'loaded-consumers-unproved'],
  ['the hub proof omits a live top-level Pi', (_pin, receipts) => { receipts[0].consumers.loaded.splice(1, 1); }, 'loaded-consumers-unproved'],
  ['a database writer has reused a PID', (_pin, receipts) => { receipts[2].consumers.loaded[3].start = 'other-start'; }, 'loaded-consumers-unproved'],
];

describe('exact candidate compatibility', () => {
  it.each(['restore-history', 'activate-session-rows'])('eight fresh exact-candidate receipts admit %s in the fixture', effect => {
    const { pin, receipts } = fleetFixture();
    expect(attempt(() => checks.fleet(pin, receipts), effect)).toEqual({ reason: null, effects: [effect] });
  });

  it.each(fleetHolds)('holds before either fleet effect when %s', (_label, change, reason) => {
    const { pin, receipts } = fleetFixture();
    change(pin, receipts);
    for (const effect of ['restore-history', 'activate-session-rows']) {
      expect(attempt(() => checks.fleet(pin, receipts), effect)).toEqual({ reason, effects: [] });
    }
  });
});

describe('metadata archive member list', () => {
  it('permits only explicit metadata files in a complete listing', () => {
    expect(attempt(() => checks.tar(tarFixture()), 'accept-metadata-archive')).toEqual({ reason: null, effects: ['accept-metadata-archive'] });
  });

  it.each(['global/spider.db', 'global/usage.db', 'global/roam/journal.db', 'global/spider.db-wal', 'global/roam/journal.db-shm',
    'global/usage.db-journal', 'global/another.sqlite3', 'state-wal', 'state-shm'])('rejects the database class represented by %s', name => {
    const members = [...tarFixture(), { name, type: 'file' as const }];
    expect(attempt(() => checks.tar(members), 'accept-metadata-archive')).toEqual({ reason: 'tar-database-member', effects: [] });
  });

  const unsafeMembers: TarMember[] = [
    { name: 'global/config.json', type: 'file' },
    { name: '../global/roam/active-release.json', type: 'file' },
    { name: '/global/roam/active-release.json', type: 'file' },
    { name: 'global/roam/active-release.json', type: 'symlink' },
    { name: 'global/roam/active-release.json', type: 'hardlink' },
    { name: 'global/roam/active-release.json', type: 'directory' },
    { name: 'global/roam/active-release.json', type: 'file' },
  ];
  it.each(unsafeMembers)('rejects an unlisted, duplicate, or non-file member: $type $name', member => {
    expect(attempt(() => checks.tar([...tarFixture(), member]), 'accept-metadata-archive')).toEqual({ reason: 'tar-member-unproved', effects: [] });
  });
});

it('pins the O journal refusal separately for size and ordinary-write drift', () => {
  const machine = machineFixture(1), proof = preflightFixture(machine);
  proof.journal.before.ordinaryWrites = proof.journal.after.ordinaryWrites;
  expect(oChecks.install(machine, proof)).toBe('old-journal-refused');
  proof.journal.bytes = 64 * MiB;
  expect(oChecks.install(machine, proof)).toBeNull();
  proof.journal.after.ordinaryWrites++;
  expect(oChecks.install(machine, proof)).toBe('old-journal-refused');
});

const backupWorker = fileURLToPath(new URL('./fixtures/release-p-sqlite-backup.py', import.meta.url));
const sqliteOutputs = [
  ['catalog', 'spider.sqlite', 'global/spider.db'],
  ['usage', 'usage.sqlite', 'global/usage.db'],
  ['journal', 'roam-journal.sqlite', 'global/roam/journal.db'],
  ['worktree', 'linked-worktree.sqlite', 'global/roam/stores/worktree.db'],
  ['repo', 'linked-repo.sqlite', 'global/roam/stores/repo.db'],
  ['intercom', 'intercom.sqlite', 'global/roam/intercom/queue.db'],
] as const;

function backupFixture(control: 'online' | 'wrong-store' | 'unsafe-source' | 'unsafe-tar') {
  const root = mkdtempSync(join(process.env.SPIDER_GLOBAL_ROOT!, 'backup-fixture-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const child = spawnSync('/usr/bin/python3', ['-I', backupWorker, control], {
    cwd: root, env: { PATH: '/usr/bin:/bin', HOME: root }, encoding: 'utf8',
  });
  if (child.error) throw child.error;
  return { root, backups: join(root, 'backups'), child };
}

function privateFile(file: string) {
  const info = lstatSync(file);
  expect(info.isFile()).toBe(true);
  expect({ mode: info.mode & 0o7777, uid: info.uid, links: info.nlink }).toEqual({ mode: 0o600, uid: process.getuid!(), links: 1 });
  const bytes = readFileSync(file); // Only finished fixture outputs, never the source or sidecars.
  expect(info.size).toBe(bytes.length);
  return { file: posix.basename(file), mode: 0o600, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

describe('SQLite-only backup', () => {
  it('publishes individual store-bound snapshots with committed WAL content and a separate metadata archive', () => {
    const { root, backups, child } = backupFixture('online');
    expect(child.status, child.stderr).toBe(0);
    expect(readdirSync(backups)).toEqual(['fixture-install']);
    const completed = join(backups, 'fixture-install');
    expect(readdirSync(completed).sort()).toEqual(['metadata.tar', 'receipt.json', ...sqliteOutputs.map(([, file]) => file)].sort());
    expect(lstatSync(completed).mode & 0o7777).toBe(0o700);

    const expected = { version: 1, kind: 'sqlite-online-backup', machineId: '00000000-0000-4000-8000-000000000002', operationId: 'fixture-install' };
    const stores = sqliteOutputs.map(([key, file, sourceName]) => {
      const path = join(completed, file);
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        expect(db.prepare('PRAGMA quick_check').get()).toEqual({ quick_check: 'ok' });
        expect(db.prepare('SELECT * FROM binding').all()).toEqual([{ machine: expected.machineId, store: key, stream: `stream-${key}` }]);
        expect(db.prepare('SELECT value FROM facts').all()).toEqual([{ value: `committed-in-wal:${key}` }]);
      } finally { db.close(); }
      const sourcePath = join(root, sourceName);
      const { dev, ino } = lstatSync(sourcePath, { bigint: true });
      const source = new DatabaseSync(sourcePath, { readOnly: true });
      try {
        expect(source.prepare('SELECT value FROM facts').all()).toEqual([
          { value: `committed-in-wal:${key}` }, { value: 'after-backup' },
        ]);
      } finally { source.close(); }
      return { storeKey: key, streamId: `stream-${key}`, source: { name: sourceName, dev: String(dev), ino: String(ino) },
        quickCheck: 'ok', ...privateFile(path) };
    });
    const archive = privateFile(join(completed, 'metadata.tar'));
    const members = execFileSync('/usr/bin/tar', ['-tf', join(completed, archive.file)], {
      cwd: completed, env: { PATH: '/usr/bin:/bin' }, encoding: 'utf8',
    }).trimEnd().split('\n');
    expect(members).toEqual(['global/roam/active-release.json', 'global/roam/move-policy.sha256']);
    const receiptFile = join(completed, 'receipt.json');
    privateFile(receiptFile);
    expect(JSON.parse(readFileSync(receiptFile, 'utf8'))).toEqual({ ...expected, stores, metadata: { ...archive, members } });
  });

  it.each([['wrong-store', 'backup-store-unproved'], ['unsafe-source', 'backup-source-unproved'],
    ['unsafe-tar', 'tar-database-member']] as const)('holds %s without publishing a completed operation', (control, reason) => {
    const { backups, child } = backupFixture(control);
    expect(child.status, child.stderr).toBe(1);
    expect(child.stderr.trim()).toBe(`HOLD (fixture only): ${reason}`);
    expect(existsSync(join(backups, 'fixture-install'))).toBe(false);
    if (control !== 'unsafe-tar') expect(existsSync(backups)).toBe(false);
    else expect(existsSync(join(backups, 'fixture-install.partial', 'receipt.json'))).toBe(false);
  });
});

it('pins the O archive filter: exempt content stays in global but store and staging subtrees are excluded', () => {
  expect(oChecks.tar([{ name: 'global/spider.db', type: 'file' }])).toBeNull();
  expect(oChecks.tar([{ name: 'global/roam/stores/one.db', type: 'file' }])).toBe('old-tar-excluded');
  expect(oChecks.tar([{ name: 'global/roam/staging/chunk', type: 'file' }])).toBe('old-tar-excluded');
});
