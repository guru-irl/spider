import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type {
  Artifact, EndpointEvidence, FleetPin, KitChecks, MachinePin, MachineReceipt, PaneObservation, PostInstall, Preflight, TarMember,
} from './release-p-kit.js';

export const MiB: number = 1024 ** 2;
export const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const head = '1234567890abcdef'.repeat(2) + '12345678';
export const oldMarker: string = '// SPIDER_BUILD_ID=01010101@2020-01-01T00:00:00.000Z v0.1.0';

// O, pinned at 6cd7ff19e. Project legacy-pair-upgrade's 64 MiB and stability
// rules and the O kit's install summary and recursive metadata tar check.
// O had no restore/activation. The fleet adapter models the unsafe shortcut
// of reusing a completed O install wave as the proof for either new effect.
export const oChecks: KitChecks = {
  install: (_pin, proof) => proof.journal.bytes > 64 * MiB ||
    proof.journal.before.ordinaryWrites !== proof.journal.after.ordinaryWrites ? 'old-journal-refused' : null,
  postInstall: (pin, proof) => proof.build.activeRoot === pin.releaseRoot &&
    proof.build.archiveSha256 === pin.build.archiveSha256 && proof.build.marker === pin.build.marker &&
    proof.build.cliSha256 === pin.build.cliSha256 ? null : 'old-install-unproved',
  fleet: (pin, receipts) => pin.machines.slice(0, 4).every(machine => {
    const receipt = receipts.find(row => row.machineId === machine.machineId);
    return receipt && oChecks.postInstall(machine, receipt.install) === null;
  }) ? null : 'old-wave-unproved',
  // Model the filter after tar has emitted O's required directory headers.
  tar: members => members.some(entry => /^global\/roam\/(stores|staging)(\/|$)/.test(entry.name)) ? 'old-tar-excluded' : null,
};

export function machineFixture(index: number): MachinePin {
  return {
    machineId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    role: index === 0 ? 'hub' : 'box', coreId: `fixture-core-${index}`, uid: 2001,
    globalRoot: `/fixture/node-${index}/state`, releaseRoot: `/fixture/node-${index}/release-current`,
    build: {
      head, archiveSha256: hash('fixture archive'), marker: '// SPIDER_BUILD_ID=12345678@2020-01-02T00:00:00.000Z v0.1.0',
      bundleSha256: hash('fixture bundle'), filesSha256: hash('fixture release files'), cliSha256: hash('fixture cli'),
    },
    configSha256: hash('fixture config'), policySha256: hash('fixture policy'), journalCeilingBytes: 100 * MiB,
    journalReserveBytes: 10 * MiB, exclusiveWriteLock: index === 2 ? 'fixture-volume-lock' : null,
  };
}

const paneFiles = ['package.json', ...['pane-endpoint.mjs', 'viewer.mjs', 'viewer-pi.mjs', 'remote-runtime.mjs']
  .map(filename => posix.join('dist', 'herdr', filename))];

function paneArtifacts(pin: MachinePin, name: string): {
  digest: string; file: string; package: { root: string; digest: string }; artifacts: Artifact[];
} {
  const digest = hash(`${name} endpoint`), file = `endpoints/pane-endpoint-${digest}.mjs`;
  const packageDigest = hash(`${name} minimal package`), relativeRoot = `packages/${packageDigest}`;
  return {
    digest, file, package: { root: `${pin.globalRoot}/herdr/${relativeRoot}`, digest: packageDigest },
    artifacts: [[file, digest, 0o600], ...paneFiles.map((name): Artifact => [
      `${relativeRoot}/${name}`, name.endsWith('/pane-endpoint.mjs') ? digest : hash(`${relativeRoot}/${name}`), 0o600,
    ])],
  };
}

// Fixture equivalent of the K-2 digest recipe. Snapshot and receipt are
// separate objects so a single-sided change cannot update both by aliasing.
export function sealPaneFixture(observation: PaneObservation): void {
  const masked = { version: 1, packageRoot: null, endpoint: observation.endpoint, previousDigest: observation.previousDigest };
  observation.snapshot.endpointEntriesSha256 = hash(JSON.stringify(masked));
  observation.snapshot.registrySha256 = hash(JSON.stringify({ ...masked, packageRoot: observation.snapshot.root }));
  observation.snapshot.artifactsSha256 = hash(JSON.stringify([...observation.artifacts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
}

export function paneEvidence(pin: MachinePin, shape: 'advanced' | 'pushed' | 'unchanged' = 'advanced'): EndpointEvidence {
  const current = paneArtifacts(pin, 'current'), previous = paneArtifacts(pin, 'previous');
  const before: PaneObservation = {
    snapshot: {
      root: shape === 'pushed' ? current.package.root : shape === 'unchanged' ? pin.releaseRoot : `${pin.globalRoot}/old-release`,
      registrySha256: '', endpointEntriesSha256: '', artifactsSha256: '', verifiedPushedRoot: shape === 'pushed',
    },
    endpoint: { file: current.file, digest: current.digest, protocol: 1, package: current.package, admission: 'managed' },
    previousDigest: previous.digest,
    previousPackage: previous.package,
    artifacts: [...current.artifacts, ...previous.artifacts],
  };
  sealPaneFixture(before);
  const after = structuredClone(before);
  if (shape === 'advanced') after.snapshot.root = pin.releaseRoot;
  sealPaneFixture(after);
  return {
    receipt: { disposition: shape === 'pushed' ? 'verified-pushed-root' : shape,
      before: { ...before.snapshot }, after: { ...after.snapshot } },
    before, after,
  };
}

export function preflightFixture(pin: MachinePin): Preflight {
  const owner = { pid: 41, start: 'boot-fixture:41' }, holder = { store: 'fixture-journal', process: owner };
  return {
    admission: {
      machineId: pin.machineId, coreId: pin.coreId, online: true, load1: 5.9, freeBytes: 60 * 1024 ** 3,
      operationId: 'fixture-install', tickMs: 7,
      lease: { machineId: pin.machineId, head: pin.build.head, operationId: 'fixture-install', stage: 'install', startTickMs: 5, endTickMs: 9 },
    },
    locks: {
      expectedOwners: [{ ...owner }], owners: [{ ...owner }], expectedHolders: [structuredClone(holder)], holders: [structuredClone(holder)],
      writeLock: pin.exclusiveWriteLock ? { name: pin.exclusiveWriteLock, operationId: 'fixture-install' } : null,
      movingHomes: 0, conflictingOperations: 0, newBusyWarnings: 0,
    },
    journal: {
      legacyPairs: 'legacy-upgrade-ready', bytes: Math.round(72.8 * MiB),
      before: { relevantSha256: hash('same relevant facts'), ordinaryWrites: 3 },
      after: { relevantSha256: hash('same relevant facts'), ordinaryWrites: 4 },
    },
    build: { ...pin.build },
    config: { uid: pin.uid, configSha256: pin.configSha256, policySha256: pin.policySha256, reloadAuto: false, privatePathsProved: true },
    endpoint: paneEvidence(pin).before,
  };
}

export function installedFixture(pin: MachinePin, shape?: 'advanced' | 'pushed' | 'unchanged'): PostInstall {
  const { archiveSha256: sha256, marker, bundleSha256, filesSha256 } = pin.build;
  return {
    build: {
      ...pin.build, activeRoot: pin.releaseRoot, selectedCli: posix.join(pin.releaseRoot, 'dist', 'roam', 'cli.mjs'),
      publication: pin.role === 'box' ? { version: 1, sha256, marker, bundleSha256, filesSha256 } : null,
    },
    endpoint: paneEvidence(pin, shape),
  };
}

export function fleetFixture(): { pin: FleetPin; receipts: MachineReceipt[] } {
  const pin = { head, round: 'fixture-fresh-round', machines: Array.from({ length: 8 }, (_, index) => machineFixture(index)) };
  const receipts = pin.machines.map((machine): MachineReceipt => {
    const census = [
      { pid: 31, start: 'fixture-boot:31', role: machine.role === 'hub' ? 'hub' : 'supervisor' },
      { pid: 41, start: 'fixture-boot:41', role: 'pi' },
      { pid: 51, start: 'fixture-boot:51', role: 'usage' },
      { pid: 61, start: 'fixture-boot:61', role: 'writer' },
    ] as const;
    return {
      machineId: machine.machineId, online: true, round: pin.round, install: installedFixture(machine),
      consumers: { census: census.map(row => ({ ...row })), loaded: census.map(row => ({ ...row, marker: machine.build.marker })) },
    };
  });
  return { pin, receipts };
}

export function tarFixture(): TarMember[] {
  return [
    { name: 'global/roam/active-release.json', type: 'file' },
    { name: 'global/roam/move-policy.sha256', type: 'file' },
  ];
}
