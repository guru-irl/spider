export type TestBundleOptions = {
  root: string;
  paths: string[];
  cacheRoot: string;
  run: string;
  extra: string;
  kind: string;
  variant: string;
  stamp: string;
};
export function testBundleOptions(kind: string, variant?: string): Promise<TestBundleOptions>;
export function primeTestBundleFingerprint(): Promise<void>;
export function stampFixture(options: TestBundleOptions & { prebuilt: string }): Promise<void>;
export function cacheFixture(options: TestBundleOptions & { prebuilt?: string; build(out: string): Promise<void> }): Promise<string>;
export function cleanupLocalTestBundles(): Promise<void>;
export function buildRoamFixture(outDir: string): Promise<void>;
export function buildIntercomFixture(outDir: string): Promise<void>;
