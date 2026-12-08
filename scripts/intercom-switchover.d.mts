export interface PaneRegistrySnapshot {
  root: string;
  registrySha256: string;
  endpointEntriesSha256: string;
  artifactsSha256: string;
  verifiedPushedRoot: boolean;
}
export interface PaneRegistryProof {
  before: PaneRegistrySnapshot | null;
  after: PaneRegistrySnapshot | null;
}
export interface PaneRegistryPort {
  /** Null means proved absence, not an unreadable registry. */
  readTopLevelRoot(): Promise<PaneRegistrySnapshot | null>;
  /** Under the shared publisher lock, compare the full snapshot and atomically replace only the root value. */
  switchTopLevelRoot(input: { expected: PaneRegistrySnapshot | null; nextRoot: string | null }): Promise<PaneRegistryProof>;
}
export interface PaneRegistrySwitchReceipt extends PaneRegistryProof {
  disposition: 'absent' | 'unchanged' | 'advanced' | 'verified-pushed-root';
}
export interface SwitchoverInput {
  operationId: string; settingsFiles: string[]; legacyRoots: string[]; release: string; journalFile: string;
  paneRegistryRoot?: string;
  activation?: { shimFile: string; shim: string; activeFile: string };
}
export interface SwitchoverResult {
  status: 'migration-pending'; reason: 'legacy-broker-quiescence-unproved'; release: string; settingsFiles: string[]; retainedLegacyRoots: string[];
  registry?: PaneRegistrySwitchReceipt;
}
export interface SwitchoverPorts {
  paneRegistry?: PaneRegistryPort;
  read(file: string): Promise<string | null>;
  writeAtomic(file: string, text: string): Promise<void>;
  compareAndSwap(file: string, expected: string | null, next: string | null): Promise<boolean>;
  backup(file: string, text: string): Promise<void>;
  validateRelease(release: string): Promise<void>;
  activeRelease(): Promise<string | null>;
  activate(release: string | null): Promise<void>;
}
export function requirePaneRegistry(globalRoot: string): Promise<PaneRegistryPort>;
export function parsePaneRegistrySwitchReceipt(value: unknown, globalRoot: string, release: string): PaneRegistrySwitchReceipt | null;
export function migrateIntercomSettings(text: string, legacyRoots: string[], directory?: string): string;
export function applyIntercomSwitchover(input: SwitchoverInput, ports: SwitchoverPorts): Promise<SwitchoverResult>;
export function applyIntercomSwitchover(input: SwitchoverInput, ports: SwitchoverPorts, mode: { rollback: true }): Promise<{ status: 'rolled-back' }>;
export function filesystemSwitchoverPorts(activeFile: string, read?: SwitchoverPorts['read']): SwitchoverPorts;
