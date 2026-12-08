// Remove pi-intercom declarations from settings before publishing the new bundle.
// Reload sessions with running subagents first. Until reloaded, their owners can
// steer existing children, but cross-session steering may be unavailable.
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from 'node:fs/promises';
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

function backupPaths(change, operationId) {
  const base = change.file + `.intercom-${operationId}`;
  return [base + '.bak', base + '.' + createHash('sha256').update(change.before).digest('hex').slice(0, 16) + '.bak'];
}

function activationChanges(input) {
  if (!input.activation) return new Map();
  const { shimFile, shim, activeFile } = input.activation;
  if (typeof shim !== 'string' || !isAbsolute(shimFile) || !isAbsolute(activeFile) || shimFile === activeFile ||
      [shimFile, activeFile].some(file => file === input.journalFile || input.settingsFiles.includes(file))) {
    throw registryError('invalid-switchover-journal');
  }
  return new Map([[shimFile, shim], [activeFile, JSON.stringify(input.release)]]);
}

function readCheckpoint(text, digest, version) {
  let journal;
  try { journal = JSON.parse(text); } catch { throw registryError('invalid-switchover-journal'); }
  if (journal?.version !== version || !['prepared', 'done', 'rolled-back', 'reverting', 'reverted'].includes(journal.state) ||
      !Array.isArray(journal.changes)) throw registryError('invalid-switchover-journal');
  if (journal.digest !== digest) {
    if (version === 1) throw new Error('Operation ID was reused with different inputs');
    throw registryError('invalid-switchover-journal');
  }
  return journal;
}

async function checkBackups(input, ports, journal, activation) {
  const seen = new Set();
  for (const change of journal.changes) {
    const file = change?.file, after = activation.get(file);
    if (typeof file !== 'string' || seen.has(file) || !(after !== undefined || input.settingsFiles.includes(file)) ||
        (after !== undefined ? change.after !== after || !(change.before === null || typeof change.before === 'string')
          : typeof change.before !== 'string' || change.after !== migrateIntercomSettings(change.before, input.legacyRoots, dirname(file)))) {
      throw registryError('invalid-switchover-journal');
    }
    seen.add(file);
    if (change.before === null) {
      if (change.backup !== undefined) throw registryError('invalid-switchover-journal');
      continue;
    }
    const permitted = backupPaths(change, input.operationId), backup = change.backup ?? permitted[0];
    if (!permitted.includes(backup)) throw registryError('invalid-switchover-journal');
    if (await ports.read(backup) !== change.before) {
      throw Object.assign(new Error('Backup does not match original settings or activation metadata'), { code: 'missing-switchover-backup' });
    }
  }
  if ([...activation.keys()].some(file => !seen.has(file))) throw registryError('invalid-switchover-journal');
}

function savedPaneSwitch(input, journal) {
  const plan = registryPlan(journal.panePlan?.expected, input.paneRegistryRoot, input.release);
  if (journal.panePlan.disposition !== plan.disposition || journal.panePlan.nextRoot !== plan.nextRoot) throw registryError('invalid-switchover-journal');
  const receipt = journal.paneReceipt === undefined ? null : parsePaneRegistrySwitchReceipt(journal.paneReceipt, input.paneRegistryRoot, input.release);
  if (journal.paneReceipt !== undefined && (!receipt || !sameRegistry(receipt.before, plan.expected)) ||
      journal.state === 'done' && (!receipt || JSON.stringify(journal.result?.registry) !== JSON.stringify(receipt))) {
    throw registryError('invalid-switchover-journal');
  }
  return { plan, receipt };
}

async function validatePaneRollback(input, registry, { plan, receipt }, settled) {
  const live = registryPlan(await registry.readTopLevelRoot(), input.paneRegistryRoot, input.release).expected;
  const originalRoot = plan.expected?.root ?? null;
  const atOriginal = (live?.root ?? null) === originalRoot;
  if (!atOriginal) {
    if ((live?.root ?? null) !== plan.nextRoot) throw registryError('pane-registry-changed');
    if (!receipt || settled) throw registryError('pane-registry-pending');
  }
  const recorded = atOriginal ? plan.expected : receipt.after;
  if (live && live.endpointEntriesSha256 === recorded.endpointEntriesSha256 && live.artifactsSha256 !== recorded.artifactsSha256) {
    throw registryError('pane-registry-unproved');
  }
  return registryPlan(live, input.paneRegistryRoot, originalRoot ?? input.release);
}

/** Recovery uses the original operation inputs and the verified target's helper.
 * An explicit rollback is local maintenance, not a provision reply or a request
 * to install the former release. The caller owns the switchover writer fence. */
export async function applyIntercomSwitchover(input, ports, { rollback: explicitRollback = false } = {}) {
  if (!/^[a-zA-Z0-9._-]+$/.test(input.operationId)) throw new Error('Invalid operation ID');
  if (!isAbsolute(input.release) || !isAbsolute(input.journalFile) || input.settingsFiles.some(file => !isAbsolute(file))) throw new Error('Switchover paths must be absolute');
  if (new Set(input.settingsFiles).size !== input.settingsFiles.length) throw new Error('Duplicate settings scope');
  const registry = input.paneRegistryRoot === undefined ? undefined : ports.paneRegistry;
  if (input.paneRegistryRoot !== undefined && (!isAbsolute(input.paneRegistryRoot) || !registry)) throw registryError('registry-transaction-unavailable');
  const activation = activationChanges(input), version = registry ? 2 : 1;
  if (!!registry !== !!activation.size) throw registryError('invalid-switchover-journal');
  const intent = registry ? [input.operationId, input.release, input.journalFile, input.settingsFiles, input.legacyRoots,
    input.paneRegistryRoot, [...activation]] : input;
  const digest = createHash('sha256').update(JSON.stringify(intent)).digest('hex');
  const pending = await ports.read(input.journalFile);
  let journal = pending === null ? null : readCheckpoint(pending, digest, version);
  const pane = registry && journal && savedPaneSwitch(input, journal);
  const save = () => ports.writeAtomic(input.journalFile, JSON.stringify(journal));
  if (explicitRollback && (!pane || journal.state === 'rolled-back')) throw registryError('invalid-switchover-journal');
  if (!explicitRollback && ['reverting', 'reverted'].includes(journal?.state)) throw registryError('pane-registry-pending');
  if (!explicitRollback && journal?.state === 'done') {
    if (pane && !sameRegistry(await registry.readTopLevelRoot(), pane.receipt.after)) throw registryError('pane-registry-changed');
    return journal.result;
  }
  if (journal) await checkBackups(input, ports, journal, activation);

  const restore = async (attempted, reversePane = null, final = 'rolled-back') => {
    const settled = journal.state === 'reverted', changes = [];
    for (const change of [...attempted].reverse()) {
      const current = await ports.read(change.file);
      if (current === change.before) continue;
      if (current !== change.after || settled || activation.has(change.file) && !reversePane?.receipt) {
        if (registry) throw registryError('pane-registry-pending');
        throw new Error(`Settings changed after switchover; rollback refused: ${change.file}`);
      }
      changes.push(change);
    }
    const active = registry ? undefined : await ports.activeRelease();
    if (!registry && active !== journal.previousRelease && active !== input.release) throw new Error('Active release changed; rollback refused');
    const plan = reversePane && await validatePaneRollback(input, registry, reversePane, settled);
    if (final === 'reverted' && !settled && journal.state !== 'reverting') {
      journal.state = 'reverting'; await save();
    }
    if (plan) registryReceipt(plan, await registry.switchTopLevelRoot({ expected: plan.expected, nextRoot: plan.nextRoot }));
    if (settled) return;
    for (const change of changes) {
      if (!await ports.compareAndSwap(change.file, change.after, change.before)) {
        if (registry) throw registryError('pane-registry-pending');
        throw new Error(`Settings changed during rollback; retry: ${change.file}`);
      }
    }
    if (!registry && active !== journal.previousRelease) await ports.activate(journal.previousRelease);
    journal.state = final;
    await save();
  };
  if (explicitRollback) {
    await restore(journal.changes, pane, 'reverted');
    return { status: 'rolled-back' };
  }
  if (journal?.state === 'prepared') await restore(journal.changes, pane);
  const retrying = journal?.state === 'rolled-back';
  await ports.validateRelease(input.release);
  const panePlan = registry && registryPlan(await registry.readTopLevelRoot(), input.paneRegistryRoot, input.release);
  const settings = [];
  for (const file of input.settingsFiles) {
    const before = await ports.read(file);
    if (before === null) continue;
    const after = migrateIntercomSettings(before, input.legacyRoots, dirname(file));
    if (JSON.stringify(JSON.parse(before)) !== JSON.stringify(JSON.parse(after))) settings.push({ file, before, after });
  }
  const metadata = [];
  for (const [file, after] of activation) metadata.push({ file, before: await ports.read(file), after });
  const changes = [...settings, ...metadata];
  journal = { version, digest, state: 'prepared', previousRelease: registry ? undefined : await ports.activeRelease(), changes, panePlan };
  // Exclusive backup writes never replace the original bytes on retry.
  for (const change of changes) {
    if (change.before === null) continue;
    const [original, alternate] = backupPaths(change, input.operationId);
    const existing = retrying ? await ports.read(original) : null;
    const backup = existing !== null && existing !== change.before ? alternate : original;
    await ports.backup(backup, change.before);
    change.backup = backup;
  }
  await save();
  const attempted = [];
  const publish = async change => {
    // Add before attempting CAS: a write can have landed even if a sync fails.
    attempted.push(change);
    if (!await ports.compareAndSwap(change.file, change.before, change.after)) {
      attempted.pop();
      throw new Error(`Settings changed since read; retry switchover: ${change.file}`);
    }
  };
  let registryUncertain = false;
  try {
    for (const change of settings) await publish(change);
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
      await save();
      for (const change of metadata) await publish(change);
    } else await ports.activate(input.release);
    const result = { status: 'migration-pending', reason: 'legacy-broker-quiescence-unproved', release: input.release,
      settingsFiles: settings.map(change => change.file), retainedLegacyRoots: [...input.legacyRoots], ...(paneReceipt && { registry: paneReceipt }) };
    journal.state = 'done'; journal.result = result;
    await save();
    return result;
  } catch (error) {
    if (registryUncertain) throw registryError('pane-registry-pending');
    try { await restore(attempted); }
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
  await syncParent(file);
}
async function syncParent(file) {
  const directory = await open(dirname(file), 'r');
  try { await directory.sync(); } finally { await directory.close(); }
}

/** File effects for switchover. The installed worker binds its private file reader. */
export function filesystemSwitchoverPorts(activeFile, read = async file => await regularOwned(file) ? readFile(file, 'utf8') : null) {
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
        if (next === expected) return true;
        if (next === null) { await unlink(file); await syncParent(file); }
        else await writeAtomic(file, next);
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
