// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function createPaneReleaseFixture(prefix: string, options: { layout?: 'hoisted' | 'nested'; label?: string; failNative?: boolean } = {}): Promise<{ packageRoot: string; nativeModules: string; globalPiRoot: string | null; releasePeerPiRoot: string; smokeLog: string }> {
  const label = options.label ?? 'a'.repeat(64);
  if (label.length !== 64 || !/^([a-f0-9])\1{63}$/.test(label)) throw new Error('fixture label must repeat one lowercase hex digit 64 times');
  const release = join(prefix, 'spider-releases', label);
  const hoisted = options.layout !== 'nested';
  const nativeModules = hoisted ? join(release, 'node_modules') : join(release, 'package/node_modules');
  const packageRoot = hoisted ? join(nativeModules, '@guru-irl/spider') : join(release, 'package');
  const releasePeerPiRoot = join(nativeModules, '@earendil-works/pi-coding-agent');
  const globalPiRoot = hoisted ? join(prefix, 'lib/node_modules/@earendil-works/pi-coding-agent') : null;
  const smokeLog = join(prefix, 'native-smoke');
  const platformName = `sqlite-vec-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
  const extensionName = `vec0.${process.platform === 'win32' ? 'dll' : process.platform === 'darwin' ? 'dylib' : 'so'}`;
  const extension = join(nativeModules, platformName, extensionName);
  async function pkg(root: string, name: string, source: string): Promise<void> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'package.json'), JSON.stringify({ name, version: '1.6.0', main: './index.js' }));
    await writeFile(join(root, 'index.js'), source);
  }
  await pkg(packageRoot, '@guru-irl/spider', 'module.exports = {};');
  await pkg(join(nativeModules, 'better-sqlite3'), 'better-sqlite3', String.raw`const mark = s => require('node:fs').appendFileSync(${JSON.stringify(smokeLog)}, s + '\n');
module.exports = class {
 constructor(db) { if (db !== ':memory:') throw Error('expected memory'); mark('open'); }
 loadExtension(path) { if (path !== ${JSON.stringify(extension)}) throw Error('expected extension'); mark('load'); ${options.failNative ? "throw Error('load failed');" : ''} }
 close() { mark('close'); }
};`);
  await pkg(join(nativeModules, 'sqlite-vec'), 'sqlite-vec', `exports.getLoadablePath = () => require.resolve(${JSON.stringify(`${platformName}/${extensionName}`)});`);
  await pkg(join(nativeModules, platformName), platformName, 'module.exports = {};');
  await writeFile(extension, 'fixture extension');
  await pkg(releasePeerPiRoot, '@earendil-works/pi-coding-agent', "module.exports = 'release-peer';");
  await pkg(join(nativeModules, '@earendil-works/pi-tui'), '@earendil-works/pi-tui', "module.exports = 'release-tui';");
  if (globalPiRoot) {
    await pkg(globalPiRoot, '@earendil-works/pi-coding-agent', "module.exports = 'global-pi';");
    await pkg(join(globalPiRoot, 'node_modules/@earendil-works/pi-tui'), '@earendil-works/pi-tui', "module.exports = 'global-tui';");
    await pkg(join(globalPiRoot, 'node_modules/typebox'), 'typebox', "module.exports = 'global-typebox';");
  }
  return { packageRoot, nativeModules, globalPiRoot, releasePeerPiRoot, smokeLog };
}
