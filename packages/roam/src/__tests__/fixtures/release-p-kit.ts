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
