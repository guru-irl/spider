// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { encodePaneServiceReply, encodeRemotePaneReply, paneId, parsePaneServiceRequest, parseRemotePaneRequest, PANE_REPLY_LIMIT } from '../panes/codec.js';
import type { PaneServiceRequest, PaneServiceReply, RemotePaneRequest, RemotePaneReply } from '../panes/types.js';
import type { PaneProxyInput } from '../panes/proxy.js';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { isCoreAvailable } from '../client/liveness.js';
import { LEGACY_SPIDER_LAYOUT, layoutSelectionPath, legacySpiderLayoutPath } from '../look/names.js';
import { setupHerdr, rollbackHerdr, undoHerdrUpgrade, assertPlainShell, CoreOnlySetupError, type SetupParts, type SetupRequest } from './installer.js';
import { readJournal } from './backup.js';
import { doctorHerdr, type DoctorParts, type DoctorFailure } from './doctor.js';
import type { HerdrConfig, IpcDescriptor, SessionIpcRequest, SessionIpcReply } from '../contracts.js';
import { parsePanelIpcArgv } from '../../assets/shared/feed.js';
import { HerdrError } from '../client/parse.js';
import { changedSetupFilesNotice, VIEW_ON_MAC_MESSAGE } from '../notices.js';
import { ipcFailureReply } from '../feed/ipc-client.js';
import { runAdminCli, ADMIN_USAGE } from '../ssh/admin-cli.js';
import { collectMachineStatus, SshUnavailableError, type MachineStatusPorts } from '../machines/status.js';
import { checkProcessIdentity } from '../../../subagents/src/process-identity.js';
type ReadCommand = (file: string, args: readonly string[], timeout: number) => Promise<string>;

/** Real adapters only read local data; ssh resolves configuration without connecting. */
export function createMachineStatusPorts(root: string, options: { env?: Readonly<NodeJS.ProcessEnv>; runFile?: ReadCommand; coreAvailable?: () => Promise<boolean>; hcBinary?: string | (() => Promise<string>) } = {}): MachineStatusPorts {
  const env = options.env ?? process.env;
  const children = new Map<ChildProcess, () => void>();
  let disposed = false;
  const stop = (child: ChildProcess) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL');
      else child.kill?.('SIGKILL');
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  const execute: ReadCommand = options.runFile ?? ((file, args, timeout) => new Promise((resolve, reject) => {
    const child = spawn(file, [...args], { env: { ...env }, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    child.unref();
    const output: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true; clearTimeout(timer); children.delete(child); stop(child);
      child.stdout?.destroy(); child.stderr?.destroy();
      if (error) reject(error); else resolve(Buffer.concat(output).toString('utf8'));
    };
    const timer = setTimeout(() => finish(new Error('deadline')), timeout);
    children.set(child, () => finish(new Error('Machine status disposed')));
    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > 1024 * 1024) finish(new Error('Command output too large')); else output.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > 1024 * 1024) finish(new Error('Command output too large'));
    });
    child.once('error', error => finish(error));
    child.once('close', (code, signal) => finish(code === 0 && signal === null ? undefined : new Error('Command failed')));
  }));
  const runFile: ReadCommand = (file, args, timeout) => disposed ? Promise.reject(new Error('Machine status disposed')) : execute(file, args, timeout);
  const available = options.coreAvailable ?? (() => isCoreAvailable(env));
  let sshPath: Promise<string> | undefined;
  const findSsh = () => sshPath ??= (async () => {
    const guard = resolve(root, 'herdr', 'ssh');
    const realGuard = await realpath(guard).catch(() => guard);
    const within = (base: string, dir: string) => { const part = relative(base, dir); return part === '' || (!part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part)); };
    for (const entry of (env.PATH ?? '').split(delimiter)) {
      const dir = resolve(entry || '.');
      if (within(guard, dir)) continue;
      try {
        const realDir = await realpath(dir);
        if (within(realGuard, realDir)) continue;
        const candidate = join(dir, 'ssh');
        if (!(await stat(candidate)).isFile()) continue;
        await access(candidate, constants.X_OK);
        return candidate;
      } catch { /* Continue searching PATH. */ }
    }
    throw new SshUnavailableError('SSH executable unavailable');
  })();
  const json = async (path: string): Promise<unknown> => {
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > 1024 * 1024) throw new Error('Invalid local status file');
      return JSON.parse(await readFile(path, 'utf8'));
    } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  };
  let binary: Promise<string> | undefined;
  const hcBinary = () => binary ??= Promise.resolve(typeof options.hcBinary === 'function' ? options.hcBinary() : options.hcBinary ?? 'hc');
  return {
    async runHc(ms) {
      const started = Date.now();
      if (!await available()) throw new Error('Herdr core is not running');
      const executable = await hcBinary();
      const left = ms - (Date.now() - started);
      if (left <= 0) throw new Error('deadline');
      return runFile(executable, ['machine', 'ls', '--json'], left);
    },
    sshConfig: async (target, ms) => runFile(await findSsh(), ['-G', '--', target], ms),
    async localHerdrVersion(ms) {
      const started = Date.now();
      if (!await available()) throw new Error('Herdr core is not running');
      const executable = await hcBinary();
      const left = ms - (Date.now() - started);
      if (left <= 0) throw new Error('deadline');
      const value: unknown = JSON.parse(await runFile(executable, ['server', 'status', '--json'], left));
      return value && typeof value === 'object' && 'version' in value && typeof value.version === 'string' ? value.version : null;
    },
    async listeners(ms) {
      const output = await runFile('netstat', ['-an', '-p', 'tcp'], Math.min(ms, 1000));
      if (!/^Proto/m.test(output) && !/^\s*tcp\S*(?:\s|$)/im.test(output)) return null;
      const listeners = new Set<string>();
      for (const line of output.split('\n')) {
        const fields = line.trim().split(/\s+/);
        if (!/^tcp/i.test(fields[0] ?? '') || !fields.includes('LISTEN')) continue;
        const match = /^(127\.0\.0\.1|::1|\*|0\.0\.0\.0|::)[.:](\d+)$/.exec(fields[3] ?? '');
        if (match) {
          const address = match[1] === '*' ? (fields[0]?.toLowerCase() === 'tcp6' ? '::' : '0.0.0.0') : match[1];
          listeners.add(`${address}:${Number(match[2])}`);
        }
      }
      return (host: string, port: number, family: 'inet' | 'inet6' | 'any') => {
        if (!['localhost', '127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535) return false;
        const v4 = family !== 'inet6' && host !== '::1' && (listeners.has(`127.0.0.1:${port}`) || listeners.has(`0.0.0.0:${port}`));
        const v6 = family !== 'inet' && host !== '127.0.0.1' && (listeners.has(`::1:${port}`) || listeners.has(`:::${port}`));
        return v4 || v6;
      };
    },
    readRoamConfig: () => json(join(root, 'roam', 'config.json')),
    async readRecordedReleases() {
      const value = await json(join(root, 'roam', 'releases.json'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
      const data = value as { version?: unknown; releases?: unknown };
      if (data.version !== 1 || !data.releases || typeof data.releases !== 'object' || Array.isArray(data.releases)) return null;
      const map: Record<string, { commit: string; builtAt: string }> = {};
      for (const [digest, record] of Object.entries(data.releases)) {
        if (!/^[a-f0-9]{64}$/i.test(digest) || !record || typeof record !== 'object' || Array.isArray(record)) continue;
        const entry = record as { commit?: unknown; builtAt?: unknown; recordedAt?: unknown };
        if (typeof entry.commit === 'string' && /^[a-f0-9]{7,40}$/i.test(entry.commit) && typeof entry.builtAt === 'string' && Number.isFinite(Date.parse(entry.builtAt)) && typeof entry.recordedAt === 'string' && Number.isFinite(Date.parse(entry.recordedAt))) map[digest.toLowerCase()] = { commit: entry.commit.toLowerCase(), builtAt: entry.builtAt };
      }
      return map;
    },
    async macBuild() {
      const directory = join(root, 'herdr', 'processes');
      let names: string[];
      try { names = await readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
      let best: { sha: string; mtime: number } | null = null;
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const file = join(directory, name);
        try {
          const info = await stat(file);
          if (!info.isFile() || info.size > 1024 * 1024 || (best && info.mtimeMs <= best.mtime)) continue;
          const value = await json(file);
          if (!value || typeof value !== 'object' || !('pid' in value) || !Number.isSafeInteger(value.pid) || (value.pid as number) <= 0 || !('build' in value) || !value.build || typeof value.build !== 'object' || !('sha' in value.build) || typeof value.build.sha !== 'string' || !/^[a-f0-9]{7,40}$/i.test(value.build.sha)) continue;
          const pid = value.pid as number;
          try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') continue; }
          if ('startIdentity' in value && (typeof value.startIdentity !== 'string' || !value.startIdentity || !checkProcessIdentity(pid, value.startIdentity).matches)) continue;
          best = { sha: value.build.sha, mtime: info.mtimeMs };
        } catch (error) { if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      return best ? { sha: best.sha } : null;
    },
    localName: () => hostname().replace(/\.local$/i, ''), now: () => Date.now(),
    dispose() {
      disposed = true;
      for (const cancel of children.values()) cancel();
    },
  };
}
export interface MemoryReviewTarget { scope: 'global' | 'repo'; repoKey: string | null; uuid: string }
export type MemoryReviewReply = { ok: true; [key: string]: unknown } | { ok: false; code: string; message: string };
export interface ReportSummary {
  id: string;
  title: string;
  agent: string;
  spaceId: string | null;
  createdAt: number;
  unread: boolean;
  app: 'Zed' | 'Firefox';
}

export interface HerdrCliPorts {
  reports?: {
    list(): Promise<ReportSummary[]>;
    open(id: string): Promise<'opened' | 'preview-unavailable'>;
  };
  machines?: MachineStatusPorts;
  panes?(request: PaneServiceRequest): Promise<PaneServiceReply>;
  servePanes?(): Promise<void>;
  proxyPane?(input: PaneProxyInput): Promise<number>;
  remotePane?(request: RemotePaneRequest): Promise<RemotePaneReply>;
  request(configPath?: string): Promise<SetupRequest>;
  assertAgentDirectory?(request: SetupRequest): Promise<void>;
  setupParts(request: SetupRequest): Promise<SetupParts>;
  doctorParts(request: SetupRequest): Promise<DoctorParts>;
  ipc?(descriptor: IpcDescriptor, request: SessionIpcRequest): Promise<SessionIpcReply>;
  /** Memory review with no pi session: the panel's Memories view. */
  memoryReview?: {
    list(repoKeys: readonly string[]): MemoryReviewReply;
    decide(op: 'approve' | 'reject', target: MemoryReviewTarget): MemoryReviewReply;
  };
  resumeOffer?(request: SetupRequest<HerdrConfig>): Promise<string>;
  resume?(request: SetupRequest<HerdrConfig>, selection: { file: string; sessionId: string; cwd: string; cutover?: boolean }): Promise<void>;
  sshShim?(argv: readonly string[]): Promise<number>;
  remoteObserver?(argv: readonly string[]): Promise<number>;
  stdout(text: string): void;
  stderr(text: string): void;
}
async function readCoreRequest(ports: HerdrCliPorts, path?: string): Promise<SetupRequest<HerdrConfig>> {
  try { return await ports.request(path); }
  catch (error) { if (error instanceof CoreOnlySetupError) return error.request; throw error; }
}
const USAGE = 'usage: node <installed-package>/dist/herdr/cli.mjs <command>\nCommands:\n  reports list\n  reports open <id>\n  machines --json\n  panes request|remote --json <request>\n  panes serve\n  panes proxy --id <id> --binding-root <absolute-path> --hc <absolute-path>\n  setup [--dry-run] [--replace-changed] [--config <absolute-user-file>] [--overwrite-unowned-keys] [--merge-native-keys | --decline-native-keys] [--allow-staging-app] [--adopt-existing-space <name>]\n  doctor [--config <absolute-user-file>]\n  rollback [--undo-upgrade [--replace-changed]] [--config <absolute-user-file>]\n  resume-offer --config <absolute-user-file>\n  resume --config <absolute-user-file> --file <absolute-session-file> --session-id <id> --cwd <absolute-directory>\n  ipc --descriptor <json> --request <json>\n  memory pending [--repo <absolute-repo-key>]...\n  memory approve|reject --scope global|repo [--repo <absolute-repo-key>] --uuid <uuid>\n  --ssh-shim <ssh-arguments>\n  --remote-observer --observe <address> --hc <absolute-binary> --nonce <nonce> --exit-file <absolute-file>\n  --help, -h' + `\n  ${ADMIN_USAGE}\n    Approve {path, sha256} in admin.wrappers. Reason: nonblank, at most 2048 characters, no controls.\n    Wrapper argv: destination first, then argv after --. Stdio and exit code pass through.\n    Audit: <globalRoot>/herdr/admin/audit.jsonl before launch. Children may use PI_SPIDER_SESSION_ID.\nSetup/doctor/rollback exit codes: 0 success; 1 failure; 2 usage error; 3 incomplete rollback.`;
function verificationFailures(details: unknown): readonly DoctorFailure[] {
  if (!details || typeof details !== 'object' || !('failures' in details) || !Array.isArray(details.failures)) return [];
  return details.failures.filter((issue): issue is DoctorFailure => issue !== null && typeof issue === 'object'
    && ['item', 'code', 'message', 'repair'].every(key => typeof issue[key] === 'string'));
}
const MEMORY_USAGE = 'usage: memory pending [--repo <absolute-repo-key>]... | memory approve|reject --scope global|repo [--repo <absolute-repo-key>] --uuid <uuid>';
/** Parse `memory ...`; every reply, including a usage error, is one JSON line. */
function parseMemoryCommand(argv: readonly string[]): { op: 'pending'; repoKeys: string[] } | { op: 'approve' | 'reject'; target: MemoryReviewTarget } {
  const usage = () => new HerdrError('cli-usage', MEMORY_USAGE);
  const op = argv[1];
  const repoKeys: string[] = []; let scope: string | undefined, uuid: string | undefined;
  for (let i = 2; i < argv.length; i += 2) {
    const flag = argv[i], value = argv[i + 1];
    if (!value || value.startsWith('--')) throw usage();
    if (flag === '--repo' && isAbsolute(value)) repoKeys.push(value);
    else if (flag === '--scope' && scope === undefined && op !== 'pending') scope = value;
    else if (flag === '--uuid' && uuid === undefined && op !== 'pending') uuid = value;
    else throw usage();
  }
  if (op === 'pending') return { op, repoKeys };
  if (op !== 'approve' && op !== 'reject' || !uuid) throw usage();
  if (scope === 'global' && repoKeys.length === 0) return { op, target: { scope, repoKey: null, uuid } };
  if (scope === 'repo' && repoKeys.length === 1) return { op, target: { scope, repoKey: repoKeys[0]!, uuid } };
  throw usage();
}
export async function runHerdrCli(argv: readonly string[], ports?: HerdrCliPorts): Promise<number> {
  const stdout = ports?.stdout ?? (text => process.stdout.write(text));
  const stderr = ports?.stderr ?? (text => process.stderr.write(text));
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) { stdout(USAGE + '\n'); return 0; }
  try {
    if (argv[0] === 'reports') {
      const list = argv[1] === 'list' && argv.length === 2;
      if (!list && !(argv[1] === 'open' && argv.length === 3 && argv[2])) {
        throw new HerdrError('cli-usage', 'Expected reports list or reports open <id>');
      }
      if (!ports?.reports) throw new HerdrError('setup-composition-unavailable', 'Reports are unavailable.');
      try {
        if (list) stdout(JSON.stringify(await ports.reports.list()) + '\n');
        else if (await ports.reports.open(argv[2]) !== 'opened') {
          stderr('Preview unavailable or expired. Confirm a fresh preview and try again.\n');
          return 1;
        }
      } catch {
        // Filesystem and launcher errors can include private paths or addresses.
        stderr(list ? 'Could not read reports.\n' : 'Could not open report. Refresh the list and try again.\n');
        return 1;
      }
      return 0;
    }
    if (argv[0] === 'machines') {
      if (argv.length !== 2 || argv[1] !== '--json') throw new HerdrError('cli-usage', 'usage: machines --json');
      if (!ports?.machines) throw new HerdrError('setup-composition-unavailable', 'Machine status composition is required');
      try { stdout(JSON.stringify(await collectMachineStatus(ports.machines)) + '\n'); }
      finally { ports.machines.dispose?.(); }
      return 0;
    }
    if (argv[0] === 'panes') {
      const unavailable = () => new HerdrError('setup-composition-unavailable', 'Pane composition is required');
      const usage = () => new HerdrError('cli-usage', 'Expected panes request|remote --json <request>, panes serve, or panes proxy --id <id> --binding-root <absolute-path> --hc <absolute-path>');
      if (argv[1] === 'serve' && argv.length === 2) { if (!ports?.servePanes) throw unavailable(); await ports.servePanes(); return 0; }
      if (argv[1] === 'proxy') {
        if (![8, 12].includes(argv.length) || argv[2] !== '--id' || argv[4] !== '--binding-root' || argv[6] !== '--hc' || !isAbsolute(argv[5]) || !isAbsolute(argv[7])) throw usage();
        let id: string, waitingClaim: PaneProxyInput['waitingClaim'];
        try {
          id = paneId(argv[3]);
          if (argv.length === 12) {
            if (argv[8] !== '--waiting-operation' || argv[10] !== '--waiting-generation') throw usage();
            waitingClaim = { operationId: paneId(argv[9]), generation: paneId(argv[11]) };
          }
        } catch { throw usage(); }
        if (!ports?.proxyPane) throw unavailable();
        return await ports.proxyPane({ id, bindingRoot: argv[5], hcBinary: argv[7], ...(waitingClaim ? { waitingClaim } : {}) });
      }
      if (!['request', 'remote'].includes(argv[1]) || argv.length !== 4 || argv[2] !== '--json' || Buffer.byteLength(argv[3]) > PANE_REPLY_LIMIT) throw usage();
      let value: unknown; try { value = JSON.parse(argv[3]); } catch { throw usage(); }
      if (argv[1] === 'request') {
        let request: PaneServiceRequest; try { request = parsePaneServiceRequest(value); } catch { throw usage(); }
        if (!ports?.panes) throw unavailable(); stdout(encodePaneServiceReply(await ports.panes(request)) + '\n');
      } else {
        let request: RemotePaneRequest; try { request = parseRemotePaneRequest(value); } catch { throw usage(); }
        if (!ports?.remotePane) throw unavailable(); stdout(encodeRemotePaneReply(await ports.remotePane(request)) + '\n');
      }
      return 0;
    }
    if (argv[0] === 'admin') return await runAdminCli(argv.slice(1), process.env, async () => {
      if (!ports) throw new HerdrError('setup-composition-unavailable', 'Administration requires the host-resolved user policy');
      return (await readCoreRequest(ports)).config;
    });
    if (argv[0] === '--ssh-shim') {
      if (!ports?.sshShim) throw new HerdrError('setup-composition-unavailable', 'SSH shim composition is required');
      return await ports.sshShim(argv.slice(1));
    }
    if (argv[0] === '--remote-observer') {
      if (!ports?.remoteObserver) throw new HerdrError('setup-composition-unavailable', 'Observer composition is required');
      return await ports.remoteObserver(argv.slice(1));
    }
    if (argv[0] === 'memory') {
      const command = parseMemoryCommand(argv);
      if (!ports?.memoryReview) throw new HerdrError('setup-composition-unavailable', 'Memory review composition is required');
      const reply = command.op === 'pending' ? ports.memoryReview.list(command.repoKeys) : ports.memoryReview.decide(command.op, command.target);
      stdout(JSON.stringify(reply) + '\n');
      return reply.ok ? 0 : 1;
    }
    if (argv[2] === 'ipc') {
      const parsed = parsePanelIpcArgv(argv);
      if (!parsed)
        throw new HerdrError('cli-usage', 'usage: <node> <cli> ipc --descriptor <json> --request <json>');
      if (!ports?.ipc)
        throw new HerdrError('setup-composition-unavailable', 'The authenticated IPC client port is not assembled');
      const reply = await ports.ipc(parsed.descriptor, parsed.request);
      stdout(JSON.stringify(reply) + '\n');
      return reply.ok ? 0 : 1;
    }
    const command = argv[0];
    let configPath: string | undefined;
    let overwrite = false;
    let nativeKeys: SetupRequest['nativeKeys'];
    let dryRun = false, replaceChanged = false, undoUpgrade = false;
    let allowStaging = false;
    let cutover = false;
    const adoptExistingSpaces: string[] = [];
    let sessionFile: string | undefined, sessionId: string | undefined, cwd: string | undefined;
    if (!['setup', 'doctor', 'rollback', 'resume-offer', 'resume'].includes(command))
      throw new HerdrError('cli-usage', USAGE);
    const seen = new Set<string>();
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i];
      if (flag === '--adopt-existing-space' && command === 'setup') {
        const name = argv[++i];
        if (!name || name.startsWith('--') || adoptExistingSpaces.includes(name))
          throw new HerdrError('cli-usage', USAGE);
        adoptExistingSpaces.push(name);
        continue;
      }
      if (seen.has(flag))
        throw new HerdrError('cli-usage', USAGE);
      seen.add(flag);
      if (flag === '--config') {
        configPath = argv[++i];
        if (!configPath || !isAbsolute(configPath))
          throw new HerdrError('cli-usage', USAGE);
      }
      else if (command === 'resume' && ['--file', '--session-id', '--cwd'].includes(flag)) {
        const value = argv[++i];
        if (!value || (flag !== '--session-id' && !isAbsolute(value))) throw new HerdrError('cli-usage', USAGE);
        if (flag === '--file') sessionFile = value;
        else if (flag === '--session-id') sessionId = value;
        else cwd = value;
      }
      else if (command === 'resume' && flag === '--cutover')
        cutover = true;
      else if (command === 'setup' && flag === '--dry-run') dryRun = true;
      else if (command === 'rollback' && flag === '--undo-upgrade') undoUpgrade = true;
      else if ((command === 'setup' || command === 'rollback') && flag === '--replace-changed') replaceChanged = true;
      else if (command === 'setup' && flag === '--overwrite-unowned-keys')
        overwrite = true;
      else if (command === 'setup' && (flag === '--merge-native-keys' || flag === '--decline-native-keys')) {
        if (nativeKeys !== undefined) throw new HerdrError('cli-usage', USAGE);
        nativeKeys = flag === '--merge-native-keys' ? 'accept' : 'decline';
      }
      else if (command === 'setup' && flag === '--allow-staging-app')
        allowStaging = true;
      else
        throw new HerdrError('cli-usage', USAGE);
    }
    if (command === 'rollback' && replaceChanged && !undoUpgrade) throw new HerdrError('cli-usage', USAGE);
    if (command !== 'doctor')
      assertPlainShell();
    if (command === 'resume' && (!sessionFile || !sessionId || !cwd)) throw new HerdrError('cli-usage', USAGE);
    // Require explicit runtime composition rather than implicit live configuration defaults.
    if (!ports)
      throw new HerdrError('setup-composition-unavailable', 'Installer composition is required; refusing implicit live configuration defaults');
    const loaded = command === 'resume-offer' || command === 'resume' ? await readCoreRequest(ports, configPath) : await ports.request(configPath);
    const request = { ...loaded, dryRun, replaceChanged, overwriteUnownedKeys: overwrite, nativeKeys, allowStagingApp: allowStaging, adoptExistingSpaces };
    if (command === 'resume-offer') {
      if (!ports.resumeOffer) throw new HerdrError('setup-composition-unavailable', 'Resume offer composition is required');
      stdout(await ports.resumeOffer(request)); return 0;
    }
    if (command === 'resume') {
      if (!ports.resume) throw new HerdrError('setup-composition-unavailable', 'Leased resume composition is required');
      await ports.resume(request, { file: sessionFile!, sessionId: sessionId!, cwd: cwd!, ...(cutover ? { cutover: true } : {}) }); return 0;
    }
    if (request.config.mode === 'core-only') throw new HerdrError('view-on-mac', VIEW_ON_MAC_MESSAGE);
    const fullRequest: SetupRequest = { ...request, config: request.config };
    if (command === 'setup' || command === 'rollback') await ports.assertAgentDirectory?.(fullRequest);
    if (command === 'doctor') {
      const report = await doctorHerdr(fullRequest, await ports.doctorParts(fullRequest));
      for (const note of report.information ?? []) stdout(`${note.code}: ${note.message}\n`);
      for (const issue of [...report.failures, ...report.warnings])
        stdout(`${issue.code}: ${issue.message}\nRepair: ${issue.repair}\n`);
      if (report.warnings.length) {
        const unavailable = new Set(report.warnings.filter(issue => issue.code.includes('unavailable')).map(issue => issue.item)).size;
        stdout(`${report.passed ?? 0} passed, ${unavailable} unavailable, ${report.failures.length} failed\n`);
      } else if (!report.failures.length) stdout('Doctor checks passed\n');
      return report.failures.length ? 1 : 0;
    }
    const parts = await ports.setupParts(fullRequest);
    if (command === 'rollback') {
      const undo = undoUpgrade ? await undoHerdrUpgrade(fullRequest, parts) : null;
      const restored = undo?.restored ?? await rollbackHerdr(fullRequest, parts);
      stdout(`${undoUpgrade ? 'Upgrade undo' : 'Rollback'} restored ${restored.length} matching files\n`);
      if (undo?.restored.includes(layoutSelectionPath(fullRequest.config.app.home))) {
        const name = restored.includes(legacySpiderLayoutPath(fullRequest.config.app.home)) ? LEGACY_SPIDER_LAYOUT : 'the restored layout';
        stderr(`If Herdr is open, select ${name} in the layout picker.\n`);
      }
      for (const file of undo?.remoteNotRestored ?? []) stdout(`Remote file not restored: ${file.machine} ${file.path}\n`);
      // Only owned parts that could not be restored remain in the journal.
      return !undoUpgrade && (await readJournal(request.journalRoot)).entries.length ? 3 : 0;
    }
    if (nativeKeys === undefined) {
      const pending = await parts.pendingNativeKeys?.(fullRequest) ?? {};
      const labels = Object.values(pending).flatMap(bindings => Object.entries(bindings).flatMap(([key, binding]) => binding === null ? [] : [`${key.startsWith('cmd-') ? `Cmd-${key.slice(4).toUpperCase()}` : key} (${typeof binding === 'string' ? binding : binding.command})`]));
      if (labels.length) stdout(`Offer: merge ${labels.join(', ')} with --merge-native-keys, or refuse with --decline-native-keys. Existing user bindings are preserved. No optional keys are changed by default.\n`);
    }
    const result = await setupHerdr(fullRequest, parts);
    if (result.plan) {
      for (const file of result.plan.files) stdout(`${file.action} ${file.path}${file.refusal ? ' (needs --replace-changed)' : ''}\n`);
      for (const action of result.plan.cutover) stdout(`cutover ${action}\n`);
      if (!result.plan.cutover.length) stdout('cutover none\n');
      for (const machine of result.plan.skippedRuntimes) stdout(`skip runtime on ${machine} (missing or disconnected from the local Herdr core)\n`);
      const refused = result.plan.files.filter(file => file.refusal);
      if (refused.length) { stderr(changedSetupFilesNotice(refused) + '\n'); return 1; }
      stdout('Plan only. No files or sessions changed.\n'); return 0;
    }
    stdout(`Setup verified: ${result.writes.length} file writes, ${result.probes.length} visible probes${result.journalChanged ? ', setup journal updated' : ''}\n`);
    for (const issue of result.doctor.warnings) stdout(`[${issue.item}] ${issue.code}: ${issue.message}\nRepair: ${issue.repair}\n`);
    return 0;
  }
  catch (e) {
    if (argv[2] === 'ipc') { stdout(JSON.stringify(ipcFailureReply(e)) + '\n'); return e instanceof HerdrError && e.code === 'cli-usage' ? 2 : 1; }
    if (argv[0] === 'memory') {
      const code = e instanceof HerdrError ? e.code : 'unavailable';
      stdout(JSON.stringify({ ok: false, code, message: e instanceof Error ? e.message : String(e) }) + '\n');
      return code === 'cli-usage' || code === 'setup-composition-unavailable' ? 2 : 1;
    }
    const error = e instanceof HerdrError ? e : new HerdrError('setup-failed', e instanceof Error ? e.message : String(e));
    stderr(`${error.code}: ${error.message}\n`);
    if (error.code === 'cli-exit' && error.details && typeof error.details === 'object' && 'stderr' in error.details && typeof error.details.stderr === 'string' && error.details.stderr.trim()) {
      const safe = error.details.stderr.trimEnd().replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '\uFFFD');
      const bytes = Buffer.from(safe), truncated = bytes.length > 4096;
      let start = Math.max(0, bytes.length - 4096);
      while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
      stderr((truncated ? '…(truncated)\n' : '') + bytes.subarray(start).toString('utf8') + '\n');
    }
    for (const issue of verificationFailures(error.details))
      stderr(`[${issue.item}] ${issue.code}: ${issue.message}\nRepair: ${issue.repair}\n`);
    return error.code === 'cli-usage' || error.code === 'setup-composition-unavailable' ? 2 : 1;
  }
}
