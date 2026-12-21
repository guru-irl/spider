import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const readJson = path => JSON.parse(readFileSync(path, 'utf8'));

// Both npm's lockfile keys and its installed packages use node_modules paths.
// A dependency can be nested or hoisted to any ancestor in the install root.
function resolveDependency(from, name, readPackage) {
  for (;;) {
    const path = `${from ? `${from}/` : ''}node_modules/${name}`;
    const pkg = readPackage(path);
    if (pkg) return { path, pkg };
    if (!from) return;
    const parent = from.lastIndexOf('/node_modules/');
    from = parent < 0 ? '' : from.slice(0, parent);
  }
}

function runtimeEdges(pkg) {
  const optional = pkg.optionalDependencies ?? {};
  return Object.keys({ ...pkg.dependencies, ...optional }).map(name => ({ name, optional: Object.hasOwn(optional, name) }));
}

function lockedDependency(packages, from, name) {
  const dependency = resolveDependency(from, name, path => packages[path]);
  if (!dependency || dependency.pkg.link) throw new Error(`No locked runtime package for ${from || 'root'} -> ${name}`);
  return dependency;
}

export function releaseShrinkwrap(manifest, lock) {
  const { name, version, dependencies, optionalDependencies } = manifest;
  const root = { name, version, dependencies, ...(optionalDependencies && { optionalDependencies }) };
  const packages = { '': root };
  function walk(from, pkg) {
    for (const { name } of runtimeEdges(pkg)) {
      const dep = lockedDependency(lock.packages, from, name);
      if (Object.hasOwn(packages, dep.path)) continue;
      packages[dep.path] = dep.pkg;
      walk(dep.path, dep.pkg);
    }
  }
  walk('', root);
  return { name, version, lockfileVersion: lock.lockfileVersion, requires: true, packages };
}

export function assertSameReleaseResolution(seed, result) {
  const identities = ({ packages }) => Object.fromEntries(Object.entries(packages).map(
    ([path, { version, resolved, integrity }]) => [path, { version, resolved, integrity }],
  ));
  assert.deepEqual(identities(result), identities(seed), 'Release dependency resolution differs from CI');
}

export function assertInstalledRuntime(installRoot, manifest, { packages }) {
  const root = `node_modules/${manifest.name}`;
  const installed = new Map();
  const readInstalled = path => {
    if (!installed.has(path)) {
      try {
        installed.set(path, readJson(join(installRoot, path, 'package.json')));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        installed.set(path, undefined);
      }
    }
    return installed.get(path);
  };
  const actualRoot = readInstalled(root);
  if (!actualRoot) throw new Error(`${manifest.name} is missing from Pi's install`);
  const failures = [];
  const pins = new Set();
  const seen = new Set();
  const peers = Object.keys(manifest.peerDependencies ?? {});

  function walk(expectedPath, actualPath, pkg) {
    const key = `${expectedPath}:${actualPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    for (const name of peers) {
      const peer = resolveDependency(actualPath, name, readInstalled);
      if (peer) failures.push(`Pi peer ${name} was installed at ${peer.path}`);
    }
    for (const { name, optional } of runtimeEdges(pkg)) {
      const expected = lockedDependency(packages, expectedPath, name);
      const actual = resolveDependency(actualPath, name, readInstalled);
      if (!actual && optional) continue; // Platform-specific optional packages need not be present.
      if (actual?.pkg.version !== expected.pkg.version) {
        failures.push(`${actualPath} -> ${name}: installed ${actual?.pkg.version ?? 'nothing'}, CI tested ${expected.pkg.version}`);
      } else if (typeof manifest.overrides?.[name] === 'string') {
        pins.add(`${name}@${actual.pkg.version}`);
      }
      if (actual) walk(expected.path, actual.path, expected.pkg);
    }
  }

  walk('', root, manifest);
  if (failures.length) throw new Error(`Pi installed a different dependency tree:\n${[...new Set(failures)].join('\n')}`);
  return [...pins].sort();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [installRoot] = process.argv.slice(2);
  if (!installRoot) throw new Error('Usage: runtime-lock.mjs <Pi npm directory>');
  const manifest = readJson(new URL('../../package.json', import.meta.url));
  const lock = readJson(new URL('../../package-lock.json', import.meta.url));
  const pins = assertInstalledRuntime(installRoot, manifest, lock);
  console.log(`Pi installed the tested runtime dependency versions without Pi peers. Overrides in this tree: ${pins.join(', ')}`);
}
