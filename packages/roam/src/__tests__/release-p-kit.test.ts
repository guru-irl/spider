import { describe, expect, it } from 'vitest';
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
      const entry = `packages/${view.previousPackage!.digest}/dist/herdr/viewer-pi.mjs`;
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
  ['the selected CLI resolves to an older release', proof => { proof.build.selectedCli = '/fixture/old/dist/roam/cli.mjs'; }, 'installed-build-unproved'],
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

it('pins the O archive filter: exempt content stays in global but store and staging subtrees are excluded', () => {
  expect(oChecks.tar([{ name: 'global/spider.db', type: 'file' }])).toBeNull();
  expect(oChecks.tar([{ name: 'global/roam/stores/one.db', type: 'file' }])).toBe('old-tar-excluded');
  expect(oChecks.tar([{ name: 'global/roam/staging/chunk', type: 'file' }])).toBe('old-tar-excluded');
});
