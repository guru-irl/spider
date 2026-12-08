// Remove pi-intercom declarations from settings before publishing the new bundle.
// Reload sessions with running subagents first. Until reloaded, their owners can
// steer existing children, but cross-session steering may be unavailable.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rmdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

function legacyDeclaration(value, roots, directory) {
  const source = typeof value === 'string' ? value : value?.source;
  if (typeof source !== 'string') return false;
  const path = source.replace(/^!/, '');
  const normalized = isAbsolute(path) || directory ? resolve(directory ?? '', path) : path;
  const gitSource = path.replace(/^git:/, '').replace(/^git\+/, '');
  return /^(?:npm:)?pi-intercom(?:@[^/]+)?$/.test(path)
    || /^(?:(?:https?|ssh):\/\/(?:git@)?github\.com\/|git@github\.com:|github\.com\/)nicobailon\/pi-intercom(?:\.git)?(?:[\/?#@]|$)/i.test(gitSource)
    || roots.some(root => normalized === resolve(root) || normalized.startsWith(resolve(root) + '/') || normalized.startsWith(resolve(root) + '\\'));
}

export function migrateIntercomSettings(text, legacyRoots, directory) {
  const settings = JSON.parse(text, (_key, value, context) =>
    typeof value === 'number' && context.source !== undefined && JSON.stringify(value) !== context.source ? JSON.rawJSON(context.source) : value);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) || JSON.isRawJSON(settings)) throw new Error('Settings must be an object');
  const next = { ...settings };
  for (const key of ['packages', 'extensions', 'skills']) {
    if (settings[key] === undefined) continue;
    if (!Array.isArray(settings[key])) throw new Error(`${key} must be an array`);
    next[key] = settings[key].filter(value => !legacyDeclaration(value, legacyRoots, directory));
  }
  return JSON.stringify(next, null, 2) + '\n';
}

const registryError = code => Object.assign(new Error(code), { code });
const isSha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const registryFields = ['root', 'registrySha256', 'endpointEntriesSha256', 'artifactsSha256', 'verifiedPushedRoot'];
const sameRegistry = (a, b) => a === null || b === null ? a === b : !!a && !!b && registryFields.every(key => a[key] === b[key]);

// This is the only production wiring point. Do not fall back to a local writer.
export async function requirePaneRegistry(_globalRoot) {
  throw registryError('registry-transaction-unavailable');
}

function registryPlan(observation, globalRoot, release) {
  if (observation === null) return { expected: null, nextRoot: null, disposition: 'absent' };
  if (!observation || typeof observation !== 'object' || Array.isArray(observation)) throw registryError('pane-registry-unproved');
  const { root, registrySha256, endpointEntriesSha256, artifactsSha256, verifiedPushedRoot } = observation;
  if (typeof root !== 'string' || !isAbsolute(root) || resolve(root) !== root || root.length > 4096 || /[\x00-\x1f\x7f]/.test(root) ||
      ![registrySha256, endpointEntriesSha256, artifactsSha256].every(isSha256) || typeof verifiedPushedRoot !== 'boolean') throw registryError('pane-registry-unproved');
  const expected = { root, registrySha256, endpointEntriesSha256, artifactsSha256, verifiedPushedRoot };
  const packages = join(globalRoot, 'herdr', 'packages');
  if (root === packages || root.startsWith(packages + sep) || verifiedPushedRoot) {
    if (!verifiedPushedRoot || dirname(root) !== packages || !isSha256(root.slice(packages.length + 1))) throw registryError('pane-registry-unproved');
    return { expected, nextRoot: root, disposition: 'verified-pushed-root' };
  }
  return { expected, nextRoot: release, disposition: root === release ? 'unchanged' : 'advanced' };
}

function registryReceipt(plan, proof) {
  const { expected, nextRoot, disposition } = plan;
  if (!proof || !sameRegistry(proof.before, expected)) throw registryError('pane-registry-pending');
  const { after } = proof;
  if (disposition === 'advanced') {
    if (after?.root !== nextRoot || !isSha256(after.registrySha256) || after.registrySha256 === expected.registrySha256 ||
        after.endpointEntriesSha256 !== expected.endpointEntriesSha256 || after.artifactsSha256 !== expected.artifactsSha256 ||
        after.verifiedPushedRoot !== false) throw registryError('pane-registry-pending');
  } else if (!sameRegistry(after, expected)) throw registryError('pane-registry-pending');
  return { disposition, before: expected, after: after === null ? null : Object.fromEntries(registryFields.map(key => [key, after[key]])) };
}

/** Normalize a receipt from the destination before treating it as success. */
export function parsePaneRegistrySwitchReceipt(value, globalRoot, release) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return null;
  try {
    const plan = registryPlan(value.before, globalRoot, release);
    return value.disposition === plan.disposition ? registryReceipt(plan, value) : null;
  } catch { return null; }
}

/** All effects are injected. Activation and settings form one recoverable operation.
 * A prepared journal is rolled back before a retry, including after process death.
 * Legacy files and sockets are deliberately outside this operation's authority. */
export async function applyIntercomSwitchover(input, ports) {
  if (!/^[a-zA-Z0-9._-]+$/.test(input.operationId)) throw new Error('Invalid operation ID');
  if (!isAbsolute(input.release) || !isAbsolute(input.journalFile) || input.settingsFiles.some(file => !isAbsolute(file))) throw new Error('Switchover paths must be absolute');
  if (new Set(input.settingsFiles).size !== input.settingsFiles.length) throw new Error('Duplicate settings scope');
  const registry = input.paneRegistryRoot === undefined ? undefined : ports.paneRegistry;
  if (input.paneRegistryRoot !== undefined && (!isAbsolute(input.paneRegistryRoot) || !registry)) throw registryError('registry-transaction-unavailable');
  const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const pending = await ports.read(input.journalFile);
  let journal = pending === null ? null : JSON.parse(pending);
  if (journal && journal.digest !== digest) throw new Error('Operation ID was reused with different inputs');
  if (journal?.state === 'done') {
    if (registry) {
      const receipt = parsePaneRegistrySwitchReceipt(journal.result?.registry, input.paneRegistryRoot, input.release);
      if (!receipt || !sameRegistry(await registry.readTopLevelRoot(), receipt.after)) throw registryError('pane-registry-changed');
    }
    return journal.result;
  }
  // A crash can leave the registry effect uncertain. The settings-only
  // rollback cannot prove or undo a registry write.
  if (registry && journal?.state === 'prepared') throw registryError('pane-registry-pending');
  if (journal) {
    for (const change of journal.changes) {
      const backup = change.backup ?? change.file + `.intercom-${input.operationId}.bak`;
      if (await ports.read(backup) !== change.before) throw new Error('Backup does not match original settings');
    }
  }
  const rollback = async (attempted = journal.changes, checkActive = true) => {
    const restore = [];
    for (const change of attempted) {
      const current = await ports.read(change.file);
      if (current === change.before) continue;
      if (current !== change.after) throw new Error(`Settings changed after switchover; rollback refused: ${change.file}`);
      restore.push(change);
    }
    const active = checkActive ? await ports.activeRelease() : journal.previousRelease;
    if (checkActive && active !== journal.previousRelease && active !== input.release) throw new Error('Active release changed; rollback refused');
    for (const change of restore) {
      if (!await ports.compareAndSwap(change.file, change.after, change.before)) throw new Error(`Settings changed during rollback; retry: ${change.file}`);
    }
    if (active !== journal.previousRelease) await ports.activate(journal.previousRelease);
    journal.state = 'rolled-back';
    await ports.writeAtomic(input.journalFile, JSON.stringify(journal));
  };
  if (journal?.state === 'prepared') await rollback();
  const retrying = journal?.state === 'rolled-back';
  await ports.validateRelease(input.release);
  const panePlan = registry && registryPlan(await registry.readTopLevelRoot(), input.paneRegistryRoot, input.release);
  const changes = [];
  for (const file of input.settingsFiles) {
    const before = await ports.read(file);
    if (before === null) continue;
    const after = migrateIntercomSettings(before, input.legacyRoots, dirname(file));
    if (JSON.stringify(JSON.parse(before)) !== JSON.stringify(JSON.parse(after))) changes.push({ file, before, after });
  }
  journal = { version: 1, digest, state: 'prepared', previousRelease: await ports.activeRelease(), changes, panePlan };
  // Exclusive backup writes never replace the original bytes on retry.
  for (const change of changes) {
    const original = change.file + `.intercom-${input.operationId}.bak`;
    const existing = retrying ? await ports.read(original) : null;
    const backup = existing !== null && existing !== change.before
      ? change.file + `.intercom-${input.operationId}.${createHash('sha256').update(change.before).digest('hex').slice(0, 16)}.bak` : original;
    await ports.backup(backup, change.before);
    change.backup = backup;
  }
  await ports.writeAtomic(input.journalFile, JSON.stringify(journal));
  const attempted = [];
  let registryUncertain = false;
  try {
    for (const change of changes) {
      attempted.push(change);
      if (!await ports.compareAndSwap(change.file, change.before, change.after)) {
        attempted.pop();
        throw new Error(`Settings changed since read; retry switchover: ${change.file}`);
      }
    }
    let paneReceipt;
    if (panePlan) {
      registryUncertain = true;
      let proof;
      try { proof = await registry.switchTopLevelRoot({ expected: panePlan.expected, nextRoot: panePlan.nextRoot }); }
      catch (error) {
        // The port guarantees these refusals happen before publication.
        if (['pane-registry-changed', 'pane-registry-unsafe', 'pane-registry-unproved', 'pane-registry-busy'].includes(error?.code)) registryUncertain = false;
        throw error;
      }
      paneReceipt = registryReceipt(panePlan, proof);
      journal.paneReceipt = paneReceipt;
      await ports.writeAtomic(input.journalFile, JSON.stringify(journal));
    }
    await ports.activate(input.release);
    const result = { status: 'migration-pending', reason: 'legacy-broker-quiescence-unproved', release: input.release,
      settingsFiles: changes.map(change => change.file), retainedLegacyRoots: [...input.legacyRoots], ...(paneReceipt && { registry: paneReceipt }) };
    journal.state = 'done'; journal.result = result;
    await ports.writeAtomic(input.journalFile, JSON.stringify(journal));
    return result;
  } catch (error) {
    if (registryUncertain) throw registryError('pane-registry-pending');
    try { await rollback(attempted, !registry); }
    catch (rollbackError) { throw new AggregateError([error, rollbackError], `Switchover rollback pending: ${rollbackError.message}`); }
    throw error;
  }
}

async function regularOwned(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) throw new Error('Refusing unsafe switchover file');
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
async function writeAtomic(file, text) {
  await regularOwned(file);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = join(dirname(file), `.${randomUUID()}.stage`);
  const handle = await open(temporary, 'wx', 0o600);
  try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
  await rename(temporary, file);
  const directory = await open(dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** Fixture/file-pointer adapter. A maintainer supplies the actual release activator. */
export function filesystemSwitchoverPorts(activeFile) {
  const read = async file => await regularOwned(file) ? readFile(file, 'utf8') : null;
  return { read, writeAtomic,
    async compareAndSwap(file, expected, next) {
      // Pi's file settings storage uses proper-lockfile with realpath:false.
      // Its lock is the exclusive directory beside the settings file.
      const lock = file + '.lock';
      try { await mkdir(lock, { mode: 0o700 }); }
      catch (error) {
        if (error.code === 'EEXIST') throw new Error(`Settings lock held; retry switchover: ${file}`);
        throw error;
      }
      try {
        if (await read(file) !== expected) return false;
        await writeAtomic(file, next);
        return true;
      } finally { await rmdir(lock); }
    },
    async backup(file, text) {
      if (await regularOwned(file)) {
        if (await readFile(file, 'utf8') !== text) throw new Error('Backup does not match original settings');
        return;
      }
      const handle = await open(file, 'wx', 0o600);
      try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
    },
    async validateRelease(release) {
      for (const file of ['dist/extension.js', 'dist/intercom/broker.mjs']) if (!await regularOwned(join(resolve(release), file))) throw new Error('Incomplete spider release');
    },
    async activeRelease() { const value = await read(activeFile); return value === null ? null : JSON.parse(value); },
    async activate(release) { await writeAtomic(activeFile, JSON.stringify(release)); },
  };
}
