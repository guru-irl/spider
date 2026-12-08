import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

// Fixture projections. These are not wire formats or proof collectors.
export interface BuildPin {
  head: string;
  archiveSha256: string;
  marker: string;
  bundleSha256: string;
  filesSha256: string;
  cliSha256: string;
}

export interface MachinePin {
  machineId: string;
  role: 'hub' | 'box';
  coreId: string;
  uid: number;
  globalRoot: string;
  releaseRoot: string;
  build: BuildPin;
  configSha256: string;
  policySha256: string;
  journalCeilingBytes: number;
  journalReserveBytes: number;
  exclusiveWriteLock: string | null;
}

export type Stage = 'install' | 'refresh' | 'pi-transition';
export interface Admission {
  machineId: string;
  coreId: string;
  online: boolean;
  load1: number;
  freeBytes: number;
  operationId: string;
  tickMs: number;
  lease: {
    machineId: string;
    head: string;
    operationId: string;
    stage: Stage;
    startTickMs: number;
    endTickMs: number;
  } | null;
}

export interface ProcessIdentity { pid: number; start: string }
interface Holder { store: string; process: ProcessIdentity }
export interface LockEvidence {
  expectedOwners: ProcessIdentity[];
  owners: ProcessIdentity[];
  expectedHolders: Holder[];
  holders: Holder[];
  writeLock: { name: string; operationId: string } | null;
  movingHomes: number;
  conflictingOperations: number;
  newBusyWarnings: number;
}

export interface JournalEvidence {
  legacyPairs: string;
  bytes: number;
  before: { relevantSha256: string; ordinaryWrites: number };
  after: { relevantSha256: string; ordinaryWrites: number };
}

export interface ConfigEvidence {
  uid: number;
  configSha256: string;
  policySha256: string;
  reloadAuto: boolean;
  privatePathsProved: boolean;
}

export interface Preflight {
  admission: Admission;
  locks: LockEvidence;
  journal: JournalEvidence;
  build: BuildPin;
  config: ConfigEvidence;
  endpoint: PaneObservation | null;
}

// Projections of K's publication and registry switch receipts. A real adapter
// must validate the shipped formats and independently collect the observations.
export interface Publication {
  version: 1;
  sha256: string;
  marker: string;
  bundleSha256: string;
  filesSha256: string;
}
export interface InstalledBuild extends BuildPin {
  activeRoot: string;
  selectedCli: string;
  publication: Publication | null;
}

export type Artifact = [path: string, sha256: string, mode: number];
export interface RegistrySnapshot {
  root: string;
  registrySha256: string;
  endpointEntriesSha256: string;
  artifactsSha256: string;
  verifiedPushedRoot: boolean;
}
interface PushedPackage { root: string; digest: string }
export interface PaneObservation {
  snapshot: RegistrySnapshot;
  endpoint: { digest: string; file: string; protocol: number; package?: PushedPackage; [field: string]: unknown } | null;
  previousDigest: string | null;
  previousPackage: PushedPackage | null;
  artifacts: Artifact[];
}
export interface EndpointEvidence {
  receipt: {
    disposition: 'absent' | 'unchanged' | 'advanced' | 'verified-pushed-root';
    before: RegistrySnapshot | null;
    after: RegistrySnapshot | null;
  };
  before: PaneObservation | null;
  after: PaneObservation | null;
}

export interface PostInstall { build: InstalledBuild; endpoint: EndpointEvidence }
export interface Consumer extends ProcessIdentity { role: 'hub' | 'supervisor' | 'pi' | 'usage' | 'writer' }
export interface LoadedEvidence {
  census: Consumer[];
  loaded: (Consumer & { marker: string })[];
}
export interface MachineReceipt {
  machineId: string;
  online: boolean;
  round: string;
  install: PostInstall;
  consumers: LoadedEvidence;
}
export interface FleetPin { head: string; machines: MachinePin[]; round: string }

export interface TarMember { name: string; type: 'file' | 'directory' | 'symlink' | 'hardlink' | 'other' }
export interface KitChecks {
  install: (pin: MachinePin, proof: Preflight) => string | null;
  postInstall: (pin: MachinePin, proof: PostInstall) => string | null;
  fleet: (pin: FleetPin, receipts: MachineReceipt[]) => string | null;
  tar: (members: TarMember[]) => string | null;
}

const sha256 = /^[0-9a-f]{64}$/;
const gitSha = /^[0-9a-f]{40}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const diskFloor = 60 * 1024 ** 3;
const paneEntry = (filename: string) => posix.join('dist', 'herdr', filename);
const paneEndpoint = paneEntry('pane-endpoint.mjs');
const panePackageFiles = ['package.json', paneEndpoint, ...['viewer.mjs', 'viewer-pi.mjs', 'remote-runtime.mjs'].map(paneEntry)];

function opaque(value: string): boolean {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
}
function absolute(path: string): boolean {
  return typeof path === 'string' && posix.isAbsolute(path) && posix.resolve(path) === path && !/[\u0000-\u001f\u007f]/.test(path);
}
function nonnegative(value: number): boolean { return Number.isSafeInteger(value) && value >= 0; }
function sameSet(before: string[], after: string[]): boolean {
  const want = new Set(before), got = new Set(after);
  return want.size === before.length && got.size === after.length && want.size === got.size && after.every(key => want.has(key));
}
function processKey(row: ProcessIdentity): string { return JSON.stringify([row.pid, row.start]); }
function validProcess(row: ProcessIdentity): boolean { return Number.isSafeInteger(row.pid) && row.pid > 0 && opaque(row.start); }

export function verifyAdmission(pin: MachinePin, proof: Admission, stage: Stage): string | null {
  if (proof.online !== true || !uuid.test(pin.machineId) || proof.machineId !== pin.machineId ||
      !opaque(pin.coreId) || proof.coreId !== pin.coreId) return 'destination-unproved';
  if (!Number.isFinite(proof.load1) || proof.load1 < 0 || proof.load1 >= 6 ||
      !nonnegative(proof.freeBytes) || proof.freeBytes < diskFloor) return 'resources-unproved';
  const { lease, tickMs, operationId } = proof;
  if (!lease || !opaque(operationId) || !gitSha.test(pin.build.head) || lease.stage !== stage || lease.machineId !== pin.machineId ||
      lease.head !== pin.build.head || lease.operationId !== operationId ||
      ![tickMs, lease.startTickMs, lease.endTickMs].every(nonnegative) ||
      tickMs < lease.startTickMs || tickMs >= lease.endTickMs) return 'lease-unproved';
  return null;
}

export function verifyLocks(pin: MachinePin, proof: LockEvidence, operationId: string): string | null {
  const expected = pin.exclusiveWriteLock === null ? null : { name: pin.exclusiveWriteLock, operationId };
  if (!isDeepStrictEqual(proof.writeLock, expected)) return 'write-lock-unproved';
  const holderKey = (row: Holder) => JSON.stringify([row.store, row.process.pid, row.process.start]);
  if (proof.movingHomes !== 0 || proof.conflictingOperations !== 0 || proof.newBusyWarnings !== 0 ||
      ![...proof.owners, ...proof.expectedOwners].every(validProcess) ||
      !sameSet(proof.expectedOwners.map(processKey), proof.owners.map(processKey)) ||
      ![...proof.holders, ...proof.expectedHolders].every(row => opaque(row.store) && validProcess(row.process)) ||
      !sameSet(proof.expectedHolders.map(holderKey), proof.holders.map(holderKey))) return 'lock-census-unproved';
  return null;
}

export function verifyJournal(pin: MachinePin, proof: JournalEvidence): string | null {
  // A normal WAL commit can change size and write counts without changing
  // U's verdict. Only the configured reserve and the relevant proof matter.
  if (!nonnegative(proof.bytes) || !nonnegative(pin.journalCeilingBytes) ||
      !nonnegative(pin.journalReserveBytes) || pin.journalReserveBytes === 0 ||
      proof.bytes > pin.journalCeilingBytes - pin.journalReserveBytes) return 'journal-reserve-unproved';
  if (proof.legacyPairs !== 'legacy-upgrade-ready' || !sha256.test(proof.before.relevantSha256) ||
      proof.before.relevantSha256 !== proof.after.relevantSha256) return 'journal-unproved';
  return null;
}

export function verifyCandidate(pin: MachinePin, proof: BuildPin): string | null {
  const want = pin.build;
  const stamp = /^\/\/ SPIDER_BUILD_ID=([a-f0-9]{8,40})@\S+ v\S+$/.exec(want.marker);
  if (!gitSha.test(want.head) || !stamp || !want.head.startsWith(stamp[1]) ||
      want.head !== proof.head || want.marker !== proof.marker ||
      !(['archiveSha256', 'bundleSha256', 'filesSha256', 'cliSha256'] as const)
        .every(field => sha256.test(want[field]) && want[field] === proof[field])) return 'candidate-unproved';
  return null;
}

export function verifyConfig(pin: MachinePin, proof: ConfigEvidence): string | null {
  if (!nonnegative(pin.uid) || proof.uid !== pin.uid || proof.reloadAuto !== false || proof.privatePathsProved !== true ||
      !sha256.test(pin.configSha256) || proof.configSha256 !== pin.configSha256 ||
      !sha256.test(pin.policySha256) || proof.policySha256 !== pin.policySha256) return 'config-unproved';
  return null;
}

export function verifyInstalled(pin: MachinePin, proof: InstalledBuild): string | null {
  const build = verifyCandidate(pin, proof);
  if (build) return build;
  if (!absolute(pin.releaseRoot) || proof.activeRoot !== pin.releaseRoot ||
      proof.selectedCli !== posix.join(pin.releaseRoot, 'dist', 'roam', 'cli.mjs')) return 'installed-build-unproved';
  const { archiveSha256: sha, marker, bundleSha256, filesSha256 } = pin.build;
  const publication: Publication | null = pin.role === 'box' ? { version: 1, sha256: sha, marker, bundleSha256, filesSha256 } : null;
  return isDeepStrictEqual(proof.publication, publication) ? null : 'publication-unproved';
}

export function verifyEndpointBaseline(pin: MachinePin, view: PaneObservation | null): string | null {
  if (view === null) return null; // Proved absence, not an error reading the registry.
  const { snapshot, endpoint, previousDigest, previousPackage, artifacts } = view;
  const packages = `${pin.globalRoot}/herdr/packages`;
  const inPushedStore = snapshot.root === packages || snapshot.root.startsWith(`${packages}/`);
  const pushedDigest = inPushedStore ? snapshot.root.slice(packages.length + 1) : null;
  if (!absolute(pin.globalRoot) || !absolute(snapshot.root) || snapshot.verifiedPushedRoot !== inPushedStore ||
      (pushedDigest !== null && !sha256.test(pushedDigest))) return 'registry-root-unproved';
  if (![snapshot.registrySha256, snapshot.endpointEntriesSha256, snapshot.artifactsSha256].every(digest => sha256.test(digest))) {
    return 'registry-receipt-unproved';
  }

  // An exact set, not a digest of whatever files happened to be reported.
  const expected = new Map<string, string | null>();
  function keepPackage(pkg: PushedPackage, endpointDigest: string | null): boolean {
    if (!sha256.test(pkg.digest) || pkg.root !== `${packages}/${pkg.digest}`) return false;
    for (const file of panePackageFiles) {
      expected.set(`packages/${pkg.digest}/${file}`, file === paneEndpoint ? endpointDigest : null);
    }
    return true;
  }
  if (pushedDigest !== null) keepPackage({ root: snapshot.root, digest: pushedDigest }, null);
  const staged = (digest: string) => `endpoints/pane-endpoint-${digest}.mjs`;
  if (endpoint) {
    if (!sha256.test(endpoint.digest) || endpoint.file !== staged(endpoint.digest) || endpoint.protocol !== 1 ||
        (endpoint.package !== undefined && !keepPackage(endpoint.package, endpoint.digest))) return 'endpoint-unproved';
    expected.set(endpoint.file, endpoint.digest);
  } else if (previousDigest !== null || previousPackage !== null) return 'endpoint-unproved';
  if (previousDigest !== null) {
    if (!sha256.test(previousDigest) || previousDigest === endpoint?.digest ||
        (previousPackage !== null && (previousPackage.digest === endpoint?.package?.digest || !keepPackage(previousPackage, previousDigest)))) {
      return 'endpoint-unproved';
    }
    expected.set(staged(previousDigest), previousDigest);
  } else if (previousPackage !== null) return 'endpoint-unproved';

  if (artifacts.length !== expected.size || !sameSet([...expected.keys()], artifacts.map(([path]) => path)) ||
      !artifacts.every(([path, digest, mode]) => mode === 0o600 && sha256.test(digest) &&
        (expected.get(path) === null || expected.get(path) === digest))) return 'endpoint-unproved';
  const ordered = [...artifacts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const digest = createHash('sha256').update(JSON.stringify(ordered)).digest('hex');
  return digest === snapshot.artifactsSha256 ? null : 'endpoint-unproved';
}

export function verifyEndpoint(pin: MachinePin, proof: EndpointEvidence): string | null {
  const { receipt, before, after } = proof;
  if (!isDeepStrictEqual(receipt.before, before?.snapshot ?? null) ||
      !isDeepStrictEqual(receipt.after, after?.snapshot ?? null)) return 'registry-receipt-unproved';
  if (!before || !after) return before === null && after === null && receipt.disposition === 'absent' ? null : 'endpoint-unproved';
  const baseline = verifyEndpointBaseline(pin, before) ?? verifyEndpointBaseline(pin, after);
  if (baseline) return baseline;
  if (before.snapshot.endpointEntriesSha256 !== after.snapshot.endpointEntriesSha256 ||
      before.snapshot.artifactsSha256 !== after.snapshot.artifactsSha256 ||
      !isDeepStrictEqual(before.endpoint, after.endpoint) || before.previousDigest !== after.previousDigest ||
      !isDeepStrictEqual(before.previousPackage, after.previousPackage)) return 'endpoint-unproved';

  const prior = before.snapshot, current = after.snapshot, sameRoot = prior.root === current.root;
  if (sameRoot !== (prior.registrySha256 === current.registrySha256)) return 'registry-receipt-unproved';
  if (current.verifiedPushedRoot) {
    return prior.verifiedPushedRoot && sameRoot && receipt.disposition === 'verified-pushed-root' ? null : 'registry-root-unproved';
  }
  return !prior.verifiedPushedRoot && current.root === pin.releaseRoot && receipt.disposition === (sameRoot ? 'unchanged' : 'advanced')
    ? null : 'registry-root-unproved';
}

export function verifyLoadedConsumers(pin: MachinePin, proof: LoadedEvidence): string | null {
  const service = pin.role === 'hub' ? 'hub' : 'supervisor';
  const roles = new Set(['hub', 'supervisor', 'pi', 'usage', 'writer']);
  const key = (row: Consumer) => JSON.stringify([row.pid, row.start, row.role]);
  if (proof.census.filter(row => row.role === service).length !== 1 ||
      new Set(proof.census.map(row => row.pid)).size !== proof.census.length ||
      !proof.census.every(row => validProcess(row) && roles.has(row.role)) ||
      !sameSet(proof.census.map(key), proof.loaded.map(key)) ||
      !proof.loaded.every(row => row.marker === pin.build.marker)) return 'loaded-consumers-unproved';
  return null;
}

export const pChecks: KitChecks = {
  install: (pin, proof) => verifyAdmission(pin, proof.admission, 'install') ??
    verifyLocks(pin, proof.locks, proof.admission.operationId) ?? verifyJournal(pin, proof.journal) ??
    verifyCandidate(pin, proof.build) ?? verifyConfig(pin, proof.config) ?? verifyEndpointBaseline(pin, proof.endpoint),
  postInstall: (pin, proof) => verifyInstalled(pin, proof.build) ?? verifyEndpoint(pin, proof.endpoint),
  fleet: (pin, receipts) => {
    if (pin.machines.length !== 8 || pin.machines.filter(machine => machine.role === 'hub').length !== 1 ||
        !pin.machines.every(machine => uuid.test(machine.machineId) && machine.build.head === pin.head &&
          (machine.role === 'hub' || machine.role === 'box')) ||
        !sameSet(pin.machines.map(machine => machine.machineId), receipts.map(receipt => receipt.machineId))) return 'fleet-roster-unproved';
    if (!opaque(pin.round) || !receipts.every(receipt => receipt.online === true && receipt.round === pin.round)) return 'fleet-round-unproved';
    for (const machine of pin.machines) {
      const receipt = receipts.find(row => row.machineId === machine.machineId)!;
      const hold = pChecks.postInstall(machine, receipt.install) ?? verifyLoadedConsumers(machine, receipt.consumers);
      if (hold) return hold;
    }
    return null;
  },
  tar: (members) => {
    if (members.some(({ name }) => /(?:\.(?:db|sqlite|sqlite3)|-(?:wal|shm|journal))(?:\/|$)/i.test(name))) return 'tar-database-member';
    const allow = ['global/roam/active-release.json', 'global/roam/move-policy.sha256'];
    return members.every(member => member.type === 'file') && sameSet(allow, members.map(member => member.name)) ? null : 'tar-member-unproved';
  },
};
