#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, appendFileSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import roamEntries from './roam-entries.json' with { type: 'json' };

export const storyIds = Array.from({ length: 56 }, (_, i) => `S${String(i + 1).padStart(2, '0')}`);
export const roamStoryIds = ['R04', 'R10', 'R11', 'R12', 'R13', 'R14', 'R14local', 'R18', 'R18-return', 'R19'];
export const paneStoryIds = ['B01', 'B02', 'B03', 'B04', 'B05', 'B06', 'B07', 'B08'];
const intercomLinkStoryIds = ['R24', 'R24-homed', 'R24-policy', 'R24-old-box', 'R24-old-hub', 'R24-fence', 'R24-origin', 'R24-route', 'R24-latency'];
const allStoryIds = [...storyIds, ...roamStoryIds, ...paneStoryIds, 'R20', 'R22', 'R23', 'R26-hold', 'R26-box', ...intercomLinkStoryIds];
const validStoryId = id => typeof id === 'string' && (allStoryIds.includes(id) || id === 'B00' || /^H-[a-z0-9-]+$/.test(id));
export const profileIds = {
  headless: [...storyIds.filter(id => id !== 'S53'), ...roamStoryIds.filter(id => id !== 'R14local' && id !== 'R19'), ...paneStoryIds],
  ci: ['S03', 'S04', 'S14', 'S27', 'S45', 'S46', 'S47', 'S48', 'S49', 'S51', 'S55', 'S56'],
  remote: ['H-tier2-smoke', 'S05', 'S07', ...storyIds.slice(14, 26), 'S28', 'S36', 'S45', 'S48'],
  app: [...storyIds.slice(0, 3), ...storyIds.slice(4, 13), ...storyIds.slice(14, 23), 'S25', ...storyIds.slice(25, 44).filter(id => id !== 'S27'), 'S50', 'S51', ...storyIds.slice(51, 54), ...paneStoryIds],
};
const taskIds = {
  setup: ['S04', ...storyIds.slice(4, 12), 'S14'],
  remote: storyIds.slice(14, 25), subagents: storyIds.slice(25, 33),
  status: storyIds.slice(0, 3), lifecycle: [...storyIds.slice(0, 3), 'S13', ...storyIds.slice(48, 51)],
  panels: storyIds.slice(33, 44), ssh: storyIds.slice(44, 48), runner: storyIds.slice(51), look: ['S52', 'S53'], shortcuts: ['S54'], roam: roamStoryIds, panes: paneStoryIds,
};
export function parseOptions(argv, env = process.env) {
  const options = { tier: 'headless', ids: [], shuffle: false, seed: 'fixture', build: true, harness: false };
  const groups = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--shuffle') options.shuffle = true;
    else if (arg === '--built') options.build = false;
    else if (arg === '--harness') options.harness = true;
    else if (arg === '--help') options.help = true;
    else if (['--tier', '--story', '--task', '--seed', '--cleanup-control'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`missing value for ${arg}`);
      if (arg === '--story') options.ids.push(...value.split(','));
      else if (arg === '--task') {
        if (!taskIds[value]) throw new Error(`unknown task: ${value}`);
        groups.push(value);
      } else if (arg === '--cleanup-control') options.cleanupControl = value;
      else options[arg.slice(2)] = value;
    } else throw new Error(`unknown option: ${arg}`);
  }
  if (!['headless', 'ci', 'remote', 'app'].includes(options.tier)) throw new Error('unknown tier');
  for (const group of groups) {
    const ids = taskIds[group].filter(id => profileIds[options.tier].includes(id));
    if (!ids.length) throw new Error(`no stories in task ${group} for tier ${options.tier}`);
    options.ids.push(...ids);
  }
  for (const id of options.ids) if (!validStoryId(id)) throw new Error(`unknown story: ${id}`);
  options.ids = [...new Set(options.ids)];
  if (options.tier === 'remote') {
    if (!env.SPIDER_HERDR_REAL_MACHINE?.trim()) throw new Error('prerequisite: explicit remote machine required');
    options.machine = env.SPIDER_HERDR_REAL_MACHINE;
  }
  const proxyPrerequisite = options.tier === 'app' && options.ids.length === 1 && options.ids[0] === 'B00';
  if (proxyPrerequisite) {
    options.displayUuid = env.SPIDER_HERDR_TEST_DISPLAY_UUID || 'isolated-proxy-no-capture';
    options.consent = true;
  }
  if (options.tier === 'app' && !proxyPrerequisite) {
    if (env.SPIDER_HERDR_APP_TESTS !== '1') throw new Error('prerequisite: native app consent required');
    if (!env.SPIDER_HERDR_TEST_DISPLAY_UUID?.trim()) throw new Error('prerequisite: owned built-in display UUID required');
    options.displayUuid = env.SPIDER_HERDR_TEST_DISPLAY_UUID;
    options.consent = true;
  }
  if (options.cleanupControl && (!['daemon', 'destination'].includes(options.cleanupControl) || options.ids.join(',') !== 'S55' || !['ci', 'headless'].includes(options.tier))) throw new Error('cleanup control requires only S55 in ci/headless and a known control phase');
  return options;
}
export function cleanupEntry(checkout) {
  return { module: path.join(checkout, 'packages/herdr/e2e/harness/resources.ts'), ledgers: path.join(checkout, '.spider/scratch/e2/_ledgers') };
}
export function scenarioExports(module, filename) {
  if ('default' in module || 'scenario' in module || !Array.isArray(module.scenarios)) throw new Error(`${filename}: expected named scenarios array, no scenario or default export`);
  for (const definition of module.scenarios) if (typeof definition?.run !== 'function') throw new Error(`${filename}: scenario run must be a function`);
  return module.scenarios;
}
export async function discoverScenarios(loaders) {
  const reserved = new Set(['runner-contract.test.ts', 'runner-stories.test.ts']);
  const files = Object.entries(loaders).filter(([filename]) => !reserved.has(path.basename(filename))).sort(([a], [b]) => a.localeCompare(b));
  const definitions = [];
  for (const [filename, load] of files) definitions.push(...scenarioExports(await load(), filename));
  return definitions;
}
export function selectScenarios(definitions, options) {
  const seen = new Set();
  for (const def of definitions) {
    if (!validStoryId(def.id) || !def.title || !Array.isArray(def.tiers)) throw new Error('malformed scenario definition');
    if (seen.has(def.id)) throw new Error(`duplicate scenario: ${def.id}`);
    seen.add(def.id);
  }
  if (options.ids.length) for (const id of options.ids) {
    const def = definitions.find(x => x.id === id);
    if (!def) throw new Error(`missing selected story: ${id}`);
    if (!def.tiers.includes(options.tier)) throw new Error(`selected story ${id} unavailable in tier ${options.tier}`);
  }
  let selected = definitions.filter(x => x.tiers.includes(options.tier) && (!options.ids.length || options.ids.includes(x.id)));
  selected = selected.sort((a, b) => a.id.localeCompare(b.id));
  if (options.shuffle) selected.sort((a, b) => createHash('sha256').update(`${options.seed}:${a.id}`).digest('hex').localeCompare(createHash('sha256').update(`${options.seed}:${b.id}`).digest('hex')));
  return selected;
}
export function buildMatrix(tier, selected, reports) {
  const seen = new Set();
  for (const report of reports) {
    if (!validStoryId(report.id)) throw new Error('invalid report story');
    if (seen.has(report.id)) throw new Error(`duplicate report: ${report.id}`);
    if (report.tier !== tier) throw new Error('wrong report tier');
    if (!['passed', 'failed', 'blocked', 'not exercised'].includes(report.result)) throw new Error('invalid report result');
    if (typeof report.evidence !== 'string' || !report.evidence) throw new Error('missing report evidence');
    seen.add(report.id);
  }
  const harnessIds = [...new Set([...selected, ...reports.map(x => x.id)].filter(id => id.startsWith('H-') || id === 'B00'))].sort();
  return [...allStoryIds, ...harnessIds].map(id => {
    const report = reports.find(x => x.id === id) ?? {
      id, tier, result: selected.includes(id) ? 'failed' : 'not exercised', evidence: 'invocation.json',
      reason: selected.includes(id) ? 'selected story produced no result (worker failed or interrupted)' : 'outside selected profile or no discovered implementation',
    };
    if (paneStoryIds.includes(id) && tier === 'headless' && report.result === 'passed') {
      const limit = 'Independent local cores with synthetic transport and app placement; native input, SSH and continuous pixels not exercised';
      return { ...report, reason: [report.reason, limit].filter(Boolean).join('; ') };
    }
    return report;
  });
}
export function complete(matrix, selected) {
  return selected.length > 0 && selected.every(id => {
    const report = matrix.find(x => x.id === id);
    return report?.result === 'passed' || (id === 'R14local' && report?.result === 'not exercised' && report.reason === 'Set both R14 fixture environment variables');
  });
}
export function renderMatrix(matrix) {
  const cell = value => String(value ?? '').replaceAll('|', '\\|').replace(/[\r\n]/g, ' ');
  const table = rows => ['| Story | Tier | Result | Evidence | Reason / coverage limit |', '| --- | --- | --- | --- | --- |', ...rows.map(x => `| ${x.id} | ${x.tier} | ${x.result} | ${cell(x.evidence)} | ${cell(x.reason)} |`)].join('\n') + '\n';
  const harness = matrix.filter(row => row.id.startsWith('H-'));
  return table(matrix.filter(row => !row.id.startsWith('H-'))) + (harness.length ? '\n## Harness stories\n\n' + table(harness) : '');
}
export function runnerEnvironment(host, root) {
  const env = {};
  for (const key of ['PATH', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT']) if (host[key]) env[key] = host[key];
  return Object.assign(env, { HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), TMPDIR: path.join(root, 'tmp'), XDG_CONFIG_HOME: path.join(root, 'xdg-config'), XDG_STATE_HOME: path.join(root, 'xdg-state'), npm_config_cache: path.join(root, 'npm-cache'), npm_config_logs_dir: path.join(root, 'npm-logs') });
}
function ownedDirectory(checkout, candidate) {
  const scratch = path.join(checkout, '.spider', 'scratch');
  for (const part of ['.spider', '.spider/scratch']) {
    const p = path.join(checkout, part);
    if (existsSync(p) && lstatSync(p).isSymbolicLink()) throw new Error(`symlink scratch: ${part}`);
    mkdirSync(p, { recursive: true, mode: 0o700 });
  }
  if (!candidate.startsWith(scratch + path.sep)) throw new Error('runner root outside scratch');
  const parent = path.dirname(candidate);
  if (existsSync(parent) && (lstatSync(parent).isSymbolicLink() || realpathSync(parent) !== parent)) throw new Error('symlink runner parent');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  mkdirSync(candidate, { mode: 0o700 });
  if (realpathSync(candidate) !== candidate || lstatSync(candidate).uid !== process.getuid?.()) throw new Error('unowned runner root');
}
export function storyWorkerEnvironment(fenced, caller, tier) {
  const base = caller.SPIDER_HERDR_E2E_R14_BASE, upstream = caller.SPIDER_HERDR_E2E_R14_UPSTREAM;
  const pin = caller.SPIDER_HERDR_E2E_BOX_INPUTS_SHA256;
  return { ...fenced,
    ...(tier === 'headless' && caller.GITHUB_ACTIONS === 'true' && /^[0-9a-f]{64}$/.test(pin) ? { SPIDER_HERDR_E2E_BOX_INPUTS_SHA256: pin } : {}),
    ...(tier === 'remote' && caller.SSH_AUTH_SOCK ? { SSH_AUTH_SOCK: caller.SSH_AUTH_SOCK } : {}),
    ...(caller.SPIDER_HERDR_E2E_HC ? { SPIDER_HERDR_E2E_HC: caller.SPIDER_HERDR_E2E_HC } : {}),
    ...(tier === 'app' && caller.SPIDER_HERDR_E2E_APP ? { SPIDER_HERDR_E2E_APP: caller.SPIDER_HERDR_E2E_APP } : {}),
    ...(tier === 'app' && caller.SPIDER_SPACES_A_SCREENSHOTS_013 === '1' ? { SPIDER_SPACES_A_SCREENSHOTS_013: '1' } : {}),
    ...(tier === 'app' && caller.SPIDER_HERDR_PROXY_APP_SOURCE ? { SPIDER_HERDR_PROXY_APP_SOURCE: caller.SPIDER_HERDR_PROXY_APP_SOURCE } : {}),
    ...(tier === 'headless' && base && upstream ? { SPIDER_HERDR_E2E_R14_BASE: base, SPIDER_HERDR_E2E_R14_UPSTREAM: upstream } : {}) };
}
export function storyWorkers(options) {
  if (options.ids?.some(id => paneStoryIds.includes(id))) return 1;
  if (options.ids?.some(id => ['R04', 'R10', 'R11', 'R12', 'R13', 'R18', 'R18-return', 'R19', 'R20', 'R22', 'R23', 'R26-hold', 'R26-box', ...intercomLinkStoryIds, 'H-relay-poll'].includes(id))) return 1;
  if (options.ids?.length === 1 && ['R14', 'R14local'].includes(options.ids[0])) return 1;
  return options.tier === 'app' ? 1 : 2;
}
export function storyTimeoutMs(id) {
  // S08 compares two fresh thirteen-session installations, not one cutover.
  return id === 'S08' ? 600_000 : 300_000;
}
export function storyRunBudgetMs(options) {
  return 60_000 + options.ids.reduce((total, id) => total + storyTimeoutMs(id), 0) + (options.harness ? 10 * 60_000 : 0);
}
const cleanupReserveMs = 10_000;
export function runnerCleanupDeadline(overall, now = Date.now()) {
  return Math.min(now, overall?.at ?? Infinity) + cleanupReserveMs;
}
export function markStoryWorkComplete(root, id) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) throw new Error('invalid story id');
  const directory = path.join(root, 'work-complete');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, `${id}.json`);
  writeFileSync(`${file}.new`, JSON.stringify({ id, finishedAt: Date.now() }));
  renameSync(`${file}.new`, file);
}
export async function runStoryWork(root, id, work) {
  try { return await work(); } finally { markStoryWorkComplete(root, id); }
}
export function storyExecutionDeadline(overall, root, options) {
  // Harness files can still be doing work after the selected stories finish.
  if (!overall || options.harness || !options.ids.length) return overall;
  return { ...overall, cleanupAt: overall.at + cleanupReserveMs / 2, cleanupReady() {
    return options.ids.every(id => {
      if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)) return false;
      try {
        const file = path.join(root, 'work-complete', `${id}.json`);
        const info = lstatSync(file), evidence = JSON.parse(readFileSync(file, 'utf8'));
        return info.isFile() && info.mtimeMs <= overall.at && evidence.id === id && Number.isSafeInteger(evidence.finishedAt) && evidence.finishedAt <= overall.at;
      } catch { return false; }
    });
  } };
}
export function command(executable, argv, cwd, env, log, quiet = false, supervisor, timeoutMs = 10 * 60_000, deadline) {
  return new Promise((resolve, reject) => {
    if (deadline && (!Number.isSafeInteger(deadline.at) || deadline.at - Date.now() > 2 ** 31 - 1)) { reject(new Error('invalid runner deadline')); return; }
    if (deadline && Date.now() >= deadline.at) { deadline.expire(); reject(new Error('runner-deadline')); return; }
    writeFileSync(log, '');
    const child = spawn(executable, argv, { cwd, env, detached: Boolean(supervisor || deadline), timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
    if (child.pid && supervisor) {
      try { supervisor.ledger.update(l => l.processes.push({ ...supervisor.identityOf(child.pid), label: path.basename(executable), group: true })); }
      catch (error) { child.kill('SIGKILL'); reject(error); }
    }
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; appendFileSync(log, data); if (!quiet) process.stdout.write(data); });
    let expired = false, timer;
    const expire = () => {
      expired = true;
      deadline.expire();
      try { if ((supervisor || deadline) && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') reject(error); }
    };
    if (deadline) timer = setTimeout(() => {
      if (deadline.cleanupReady?.() && deadline.cleanupAt > Date.now()) {
        timer = setTimeout(expire, deadline.cleanupAt - Date.now());
      } else expire();
    }, Math.max(0, deadline.at - Date.now()));
    const clear = () => { if (timer) clearTimeout(timer); };
    child.on('error', error => { clear(); reject(error); });
    child.on('close', (code, signal) => { clear(); if (expired) reject(new Error('runner-deadline')); else resolve({ code, signal, output }); });
  });
}
export async function finishCleanup(entry, ledgerPath, checkout, env, root, deadline) {
  const evidence = path.join(root, 'cleanup-deadline.json');
  const expired = JSON.stringify({ reason: 'cleanup-deadline', deadlineAt: deadline.at });
  const program = `
    import { writeFileSync } from 'node:fs';
    const [module, ledger, directory, at, evidence, expired] = process.argv.slice(1);
    // The parent enforces at; this fallback also stops cleanup if the parent dies.
    const timer = setTimeout(() => { writeFileSync(evidence, expired); process.kill(-process.pid, 'SIGKILL'); }, Math.max(0, Number(at) - Date.now()) + 1000);
    try {
      const resources = await import(module);
      const proof = await resources.cleanupLedger(ledger, 'runner-close');
      const reconciled = await resources.reconcileLedgers(directory);
      process.stdout.write(JSON.stringify({ proof, reconciled }));
      process.exitCode = proof.clean && reconciled.every(row => row.clean) ? 0 : 1;
    } finally { clearTimeout(timer); }
  `;
  const result = await command(process.execPath, ['--input-type=module', '-e', program, pathToFileURL(entry.module).href,
    ledgerPath, entry.ledgers, String(deadline.at), evidence, expired], checkout, env, path.join(root, 'final-reconciliation.json'), true, undefined, undefined,
    { at: deadline.at, expire() { writeFileSync(evidence, expired); deadline.expire(); } });
  if (existsSync(evidence)) throw new Error('runner-deadline');
  return result.code === 0;
}
export async function packEntryDigests(checkout, root, pack) {
  const result = await pack();
  if (result.code !== 0) throw new Error('pack failed');
  // npm 10 may rebuild dist during pack even with --ignore-scripts. Snapshot
  // the checkout as packed, including the new build id, not its pre-pack state.
  const entries = ['extension.js', 'herdr/cli.mjs', 'herdr/viewer.mjs', 'herdr/feed-reader.mjs', 'herdr/pane-endpoint.mjs', 'herdr/remote-runtime.mjs', 'herdr/viewer-pi.mjs', 'herdr/subagent-supervisor.mjs',
    ...Object.keys(roamEntries).map(mode => `roam/${mode}.mjs`), 'intercom/broker.mjs'];
  const digests = Object.fromEntries(entries.map(entry => [entry, createHash('sha256').update(readFileSync(path.join(checkout, 'dist', entry))).digest('hex')]));
  writeFileSync(path.join(root, 'entries.json'), JSON.stringify(digests, null, 2));
  return { entries, digests };
}
export async function main(argv = process.argv.slice(2)) {
  const options = parseOptions(argv);
  if (options.help) { console.log('herdr-e2e --tier headless|ci|remote|app [--story S52,R10] [--task setup|remote|subagents|lifecycle|panels|ssh|runner|roam|panes] [--shuffle --seed value] [--built] [--harness]'); return 0; }
  if (!options.ids.length) options.ids = profileIds[options.tier];
  const checkout = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const root = path.join(checkout, '.spider/scratch/e2', randomBytes(3).toString('hex'));
  ownedDirectory(checkout, root);
  for (const directory of ['tmp', 'home', 'xdg-config', 'xdg-state']) mkdirSync(path.join(root, directory), { mode: 0o700 });
  mkdirSync(path.join(root, 'stories'), { mode: 0o700 });
  const started = Date.now();
  const deadlineAt = process.env.SPIDER_HERDR_E2E_DEADLINE;
  if (deadlineAt !== undefined && (!/^\d+$/.test(deadlineAt) || !Number.isSafeInteger(Number(deadlineAt)))) throw new Error('invalid runner deadline');
  let deadlineExpired = false;
  const overall = deadlineAt === undefined ? undefined : { at: Number(deadlineAt), expire() {
    if (deadlineExpired) return;
    deadlineExpired = true;
    const evidence = { reason: 'runner-deadline', deadlineAt: Number(deadlineAt), expiredAt: Date.now(), selected: options.ids };
    writeFileSync(path.join(root, 'deadline.json'), JSON.stringify(evidence, null, 2));
    console.error(JSON.stringify(evidence));
  } };
  const work = (executable, argv, cwd, env, log, quiet = false, supervisor, timeoutMs) => command(executable, argv, cwd, env, log, quiet, supervisor, timeoutMs, overall);
  // Tool credentials and HC ownership are not inherited by fixture processes.
  const env = runnerEnvironment(process.env, root);
  Object.assign(env, { TMPDIR: path.join(root, 'tmp'), SPIDER_HERDR_E2E_RUN_ROOT: root, SPIDER_HERDR_E2E_OPTIONS: JSON.stringify(options), SPIDER_TEST_FIXTURE_CHECKOUT: checkout, npm_config_cache: path.join(root, 'npm-cache'), npm_config_logs_dir: path.join(root, 'npm-logs') });
  if (options.tier === 'app') Object.assign(env, { SPIDER_HERDR_APP_TESTS: '1', SPIDER_HERDR_TEST_DISPLAY_UUID: options.displayUuid });
  if (options.tier === 'remote') env.SPIDER_HERDR_REAL_MACHINE = options.machine;
  if (process.env.SPIDER_HERDR_E2E_HC) env.SPIDER_HERDR_E2E_HC = process.env.SPIDER_HERDR_E2E_HC;
  writeFileSync(path.join(root, 'invocation.json'), JSON.stringify({ version: 1, options, startedAt: started }, null, 2));
  let selected = options.ids;
  let exit = 1;
  let runSucceeded = false;
  let runnerFailure;
  let cleanupFailed = false;
  // A SIGKILL cannot write a final report. Persist the selected failures first.
  const interrupted = buildMatrix(options.tier, selected, []);
  writeFileSync(path.join(root, 'matrix.json'), JSON.stringify(interrupted, null, 2));
  writeFileSync(path.join(root, 'matrix.md'), renderMatrix(interrupted));
  const entry = cleanupEntry(checkout);
  const resources = await import(pathToFileURL(entry.module).href);
  const recovery = await work(process.execPath, [entry.module, 'reconcile', entry.ledgers], checkout, env, path.join(root, 'startup-reconciliation.json'), true);
  if (recovery.code !== 0) throw new Error('startup cleanup reconciliation failed');
  const ledger = resources.openLedger(entry.ledgers, root);
  const watchdog = resources.startWatchdog(ledger, Date.now() + storyRunBudgetMs(options) + 20 * 60_000, path.join(entry.ledgers, `${ledger.id}.watchdog.log`));
  const supervisor = { ledger, identityOf: resources.identityOf };
  writeFileSync(path.join(root, 'runner-ledger.json'), JSON.stringify({ ledgerPath: ledger.path, cleanupProofPath: ledger.path.replace(/\.json$/, '.cleanup.json'), watchdog: watchdog.identity }, null, 2));
  try {
    if (options.build) {
      const build = await work('npm', ['run', 'build'], checkout, env, path.join(root, 'build.log'), false, supervisor);
      if (build.code !== 0) throw new Error('build failed');
    }
    Object.assign(env, { npm_config_cache: path.join(root, 'npm-cache'), npm_config_logs_dir: path.join(root, 'npm-logs') });
    const { entries, digests } = await packEntryDigests(checkout, root, () => work('npm', ['pack', '--json', '--ignore-scripts', '--foreground-scripts=false', '--pack-destination', root], checkout, env, path.join(root, 'pack.log'), false, supervisor));
    // npm output may include prepare diagnostics; use the actual owned tarball,
    // not an untrusted filename obtained from mixed stdout and stderr.
    const tarballs = readdirSync(root).filter(name => name.endsWith('.tgz'));
    if (tarballs.length !== 1) throw new Error('pack must produce exactly one tarball');
    const tarball = path.join(root, tarballs[0]);
    const listing = await work('tar', ['-tzf', tarball], checkout, env, path.join(root, 'tar-list.log'), true, supervisor);
    if (listing.code !== 0 || listing.output.trim().split('\n').some(name => !name.startsWith('package/') || name.split('/').includes('..'))) throw new Error('unsafe package paths');
    const metadata = await work('tar', ['-tvzf', tarball], checkout, env, path.join(root, 'tar-metadata.log'), true, supervisor);
    if (metadata.code !== 0 || metadata.output.trim().split('\n').some(line => !['-', 'd'].includes(line[0]))) throw new Error('package links or unsupported entries');
    const unpack = path.join(root, 'packed');
    mkdirSync(unpack, { mode: 0o700 });
    const extract = await work('tar', ['-xzf', tarball, '-C', unpack], checkout, env, path.join(root, 'extract.log'), false, supervisor);
    if (extract.code !== 0) throw new Error('package extraction failed');
    const packedRoot = path.join(unpack, 'package');
    for (const entry of entries) {
      const file = path.join(packedRoot, 'dist', entry);
      if (realpathSync(file) !== file || !lstatSync(file).isFile() || createHash('sha256').update(readFileSync(file)).digest('hex') !== digests[entry]) throw new Error(`packed entry mismatch: ${entry}`);
    }
    env.SPIDER_HERDR_E2E_PACKED_ROOT = packedRoot;
    env.SPIDER_HERDR_E2E_TIER = options.tier;
    env.SPIDER_HERDR_E2E_STORIES = options.ids.join(',');
    const run = await command(process.execPath, [path.join(checkout, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'packages/herdr/e2e/vitest.config.ts', '--maxWorkers', String(storyWorkers(options))], checkout, storyWorkerEnvironment(env, process.env, options.tier), path.join(root, 'vitest.log'), false, supervisor, storyRunBudgetMs(options), storyExecutionDeadline(overall, root, options));
    const selectionPath = path.join(root, 'selection.json');
    if (existsSync(selectionPath)) selected = JSON.parse(readFileSync(selectionPath, 'utf8'));
    runSucceeded = run.code === 0;
  } catch (error) {
    writeFileSync(path.join(root, 'runner-error.txt'), String(error.stack ?? error));
    runnerFailure = String(error.message ?? error);
    console.error(error.message);
  } finally {
    try {
      // Leave half the existing twenty-second reserve for archive and upload.
      const at = runnerCleanupDeadline(overall);
      cleanupFailed = !await finishCleanup(entry, ledger.path, checkout, env, root, { at, expire() {} });
    } catch (error) { cleanupFailed = true; writeFileSync(path.join(root, 'cleanup-error.txt'), String(error.stack ?? error)); }
    watchdog.release();
  }
  const reports = readdirSync(path.join(root, 'stories')).filter(x => x.endsWith('.json')).map(x => JSON.parse(readFileSync(path.join(root, 'stories', x), 'utf8')));
  const matrix = buildMatrix(options.tier, selected, reports);
  if (deadlineExpired) for (const row of matrix) if (selected.includes(row.id)) { row.result = 'failed'; row.reason = 'runner-deadline; see deadline.json'; }
  if (cleanupFailed) for (const row of matrix) if (selected.includes(row.id)) { row.result = 'failed'; row.reason = 'runner cleanup unproved; see runner-ledger.json and final-reconciliation.json'; }
  exit = runSucceeded && !runnerFailure && !cleanupFailed && complete(matrix, selected) ? 0 : 1;
  writeFileSync(path.join(root, 'matrix.json'), JSON.stringify(matrix, null, 2));
  const duration = exit === 0 ? `Complete successful ${options.tier} run: ${((Date.now() - started) / 1000).toFixed(1)} seconds.\n\n` : '';
  writeFileSync(path.join(root, 'matrix.md'), duration + renderMatrix(matrix));
  console.log(`Herdr e2e report: ${path.relative(checkout, root)}/matrix.md`);
  return exit;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exitCode = await main();
