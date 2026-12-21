import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqliteRaw } from '@spider/db-core';
import { expect, it, onTestFinished } from 'vitest';
import type { SessionId, TerminalAddress } from '@spider/herdr/contracts';
import { deployFakes } from './deploy-fakes';
import type { ProcessSnapshot, RosterProcess } from '../deploy-processes';
import type { Session } from '../deploy-wire';
import { darwinDescriptors, darwinListeners, linuxDescriptors, linuxListeners } from '../deploy-ledger-descriptors';
import { formerWriters, requireWriterCoverage, observeLedgerWriters, readLedgerEvidence, type LedgerEvidence, type WriterIO } from '../deploy-ledger-writers';
import { bindLedgerWriterExclusion } from '../deploy-ledger-prepare';

const digest = 'a'.repeat(64), db = '/synthetic/spider.db', endpoint = '/synthetic/agent/intercom/broker.sock';
function fixture() {
  const { site, clock } = deployFakes(), uid = 501, boot = clock.boot;
  const inventory = { sources: { version: 1 as const, machine: site.machine, globalRoot: site.root, projects: [], repos: [], transcriptRoots: ['/sessions'], additional: [] }, stores: [db], state: ['/synthetic/config', '/synthetic/roam/journal.db'], replyBytes: 40, digest };
  const saved: Session[] = [], rows: RosterProcess[] = [];
  const snap: ProcessSnapshot = { boot, uid, rows, unknown: 0, jobs: [], busy: [], details: [], auxiliaries: [], holders: [], absent: [] };
  const evidence: LedgerEvidence = { claims: [], panes: [], groups: [], openSessions: [], files: [{ path: db, dev: 1n, ino: 2n }, { path: '/synthetic/config', dev: 1n, ino: 3n }, { path: '/synthetic/roam/journal.db', dev: 1n, ino: 4n }], runs: [], homes: [], bindings: [], feeds: [], sockets: [], pins: [], residents: [] };
  const table: string[] = [], handles = new Map<number, Awaited<ReturnType<WriterIO['descriptors']>>>();
  const io: WriterIO = {
    async former() { return { machine: site.machine, stores: [db], state: ['/synthetic/roam/journal.db'], transcripts: [] }; }, async table() { return table.join('\n'); }, async descriptors(pid) { return handles.get(pid) ?? []; },
    async probe(pid) { return table.some(line => line.startsWith(`${pid} `)) ? { uid, boot, birth: `p${pid}`, executable: digest } : null; },
    async snapshot() { return snap; }, async evidence() { return evidence; }
  };
  function processRow(pid: number, role: 'broker' | 'owner' | 'excluded', group = pid, parent = 1) {
    table.push(`${pid} ${parent} ${group} ${uid} ${role === 'owner' ? 'pi' : role === 'broker' ? 'node /old/intercom/broker.mjs' : 'other'}`);
    evidence.pins.push({ pid, birth: `p${pid}`, boot, uid, executable: digest, role });
  }
  processRow(2, 'excluded');
  function owner(pid: number) {
    processRow(pid, 'owner');
    const sessionId = `s${pid}` as SessionId, birth = `p${pid}`, identity = { pid, startIdentity: birth };
    const home = { sessionId, owner: { pid, birth }, machine: site.machine, role: 'ordinary' as const, epoch: 1, build: 'build' };
    const session: Session = { home, uid, boot, core: 'core', terminal: `t${pid}`, cwd: '/work', file: `/sessions/${sessionId}`, kind: 'managed', launcher: 'herdr-pane', createdAt: 1, provider: 'p', model: 'm', thinking: 'off' };
    saved.push(session);
    inventory.state.push(session.file);
    evidence.files.push({ path: session.file, dev: 1n, ino: BigInt(pid) });
    rows.push({
      home, process: { kind: 'live', pi: true, pid, birth, uid, executable: '/node' },
      presence: { ...identity, sessionId, version: 1, sessionFile: session.file, sessionName: null, kind: 'top-level', mode: 'interactive', hcAddress: 'address' as TerminalAddress, extensionArguments: [] },
      lock: { identity, bootId: boot, pendingOperationId: null, pendingFile: null, pendingCoreId: null, operationId: null },
      terminal: { id: session.terminal, address: 'address', core: 'core', createdAt: 1, pid, birth, cwd: '/work', members: [] }
    });
    evidence.panes.push({ session: sessionId, terminal: session.terminal, core: session.core, cwd: session.cwd, file: session.file });
    evidence.claims.push({ session: sessionId, pid, birth, boot });
    evidence.homes.push({ session: sessionId, machine: site.machine, epoch: 1 });
    evidence.bindings.push({ session: sessionId, root: '/work' });
    return session;
  }
  function broker(...clients: number[]) {
    processRow(30, 'broker');
    snap.auxiliaries = [{ pid: 30, birth: 'p30', kind: 'broker', uid }];
    evidence.sockets.push({ pid: 30, path: endpoint, clients });
  }
  return { site, evidence, io, owner, broker, processRow, handles, snap, inventory, scan: () => observeLedgerWriters(site, saved, inventory, io) };
}

it("another live Pi is not this broker's owner", async () => {
  const f = fixture(); f.owner(10); f.broker(11);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('binds settlement exclusion to the complete stopped writer census',async()=>{
  const f=fixture(), exclude=bindLedgerWriterExclusion({saved:async()=>[],io:async()=>f.io});
  await expect(exclude(f.site,f.inventory)).resolves.toBeUndefined();
  f.handles.set(2,[{path:'/elsewhere',dev:1n,ino:2n,deleted:false}]);
  await expect(exclude(f.site,f.inventory)).rejects.toThrow('preparation-held');
});
it('hidden alias or orphan group prevents quiet', async () => {
  const f = fixture(); f.handles.set(2, [{ path: '/elsewhere', dev: 1n, ino: 2n, deleted: false }]);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.handles.clear(); f.processRow(12, 'excluded', 13);
  f.evidence.runs.push({ session: 'other', status: 'done', pid: 13, birth: 'p13', host: null });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('empty home row is not residence', async () => {
  const f = fixture(), session = f.owner(10); session.home.epoch = null; session.kind = 'resident'; f.evidence.homes = [];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('a complete stopped scan resolves only the inventory gap', async () => {
  const f = fixture(); f.snap.unknown = 1; f.snap.unknownWriters = [{ kind: 'inventory-incomplete' }];
  const result = await f.scan();
  expect(result).toMatchObject({ unknown: 0, holders: [], brokers: [], unknownWriters: [] });
  expect(result.coverage).toMatch(/^[a-f0-9]{64}$/);
  f.snap.unknown = 2;
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('attributes a shared listener to exactly its connected owners', async () => {
  const f = fixture(); f.owner(10); f.owner(11); f.owner(12); f.broker(12, 10);
  f.snap.unknown = 2; f.snap.unknownWriters = [{ kind: 'inventory-incomplete' }, { kind: 'broker', pid: 30, birth: 'p30' }];
  expect(await f.scan()).toMatchObject({ unknown: 0, brokers: [{ pid: 30, birth: 'p30', clients: ['s10', 's12'] }] });
});

it('requires a matching authoritative resident and local binding', async () => {
  const f = fixture(), session = f.owner(10); session.kind = 'resident'; session.home.epoch = null; f.evidence.homes = [];
  f.evidence.residents.push({ session: 's10', machine: f.site.machine, root: '/work', file: '/sessions/s10' });
  expect((await f.scan()).unknown).toBe(0);
  f.evidence.bindings = [];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('distinguishes an exited owner and run from a PID-less terminal record', async () => {
  const f = fixture(); f.owner(10); f.snap.rows = []; f.snap.absent = [{ pid: 10, birth: 'p10' }];
  f.evidence.pins.pop(); f.io.table = async () => '2 1 2 501 other';
  const probe = f.io.probe; f.io.probe = async pid => pid === 10 ? null : probe(pid);
  f.evidence.runs.push({ session: 'other', status: 'failed', pid: 21, host: 22, birth: 'p21' });
  expect((await f.scan()).unknown).toBe(0);
  f.evidence.runs[0].pid = null;
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('retains only holders with the enrolled identity and a verified owner', async () => {
  const f = fixture(); f.owner(10);
  f.handles.set(10, [{ path: db, dev: 1n, ino: 2n, deleted: false }]);
  expect(await f.scan()).toMatchObject({ unknown: 0, holders: [{ pid: 10, birth: 'p10', path: db }] });
  f.handles.set(10, [{ path: db, dev: 1n, ino: 999n, deleted: false }]);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('does not treat a stale feed or an extra pending launch as stopped', async () => {
  const f = fixture(); f.evidence.feeds.push({ session: 'gone', pid: 18, birth: 'old', generation: 'g' });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.evidence.feeds = []; f.snap.unknown = 2; f.snap.unknownWriters = [{ kind: 'inventory-incomplete' }, { kind: 'pending', session: 'gone' }];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('rejects non-roster activity, unknown jobs and a reparented child', async () => {
  const f = fixture(); f.evidence.runs.push({ session: 'other', status: 'running', pid: 18, host: 19, birth: 'p18' });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.evidence.runs = []; f.snap.busy = [{ session: 'other', kind: 'write', ageMs: 1 }];
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.snap.busy = []; f.evidence.groups.push(18); f.processRow(20, 'excluded', 18, 1);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  f.evidence.groups = []; f.evidence.pins.pop();
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('requires every enrolled file plus independent observations', async () => {
  const f = fixture(); f.evidence.files.pop();
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  const g = fixture(); delete g.io.evidence;
  expect((await g.scan()).unknown).toBeGreaterThan(0);
  const h = fixture(); h.inventory.stores = [];
  expect((await h.scan()).unknown).toBeGreaterThan(0);
});
it('rejects denied access, disappearing descriptors and process table drift', async () => {
  const f = fixture(); f.io.descriptors = async () => { throw Error('EACCES'); };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  let open = true;
  f.io.descriptors = async () => { if (!open) return []; open = false; return [{ path: '/other', dev: 2n, ino: 9n, deleted: false }]; };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  let first = true; f.io.table = async () => { if (!first) return ''; first = false; return '2 1 2 501 other'; };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it.each(['uid', 'boot', 'birth', 'executable'] as const)('checks %s again after enumeration', async field => {
  const f = fixture(), read = f.io.probe;
  let changed = false;
  f.io.descriptors = async () => { changed = true; return []; };
  f.io.probe = async pid => {
    const identity = await read(pid);
    return !identity || !changed ? identity : { ...identity, [field]: field === 'uid' ? 502 : 'different' };
  };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
function temporary() {
  const root = mkdtempSync(join(tmpdir(), 'ledger-writers-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
it('reads non-roster runs from a disposable v14 diagnostic copy', async () => {
  const f = fixture(), root = temporary(), file = join(root, 'spider.db'), config = join(root, 'config');
  const store = openSqliteRaw(file);
  try {
    store.exec(`CREATE TABLE session_bindings(session_id TEXT,worktree_root TEXT);
      CREATE TABLE session_homes(session_id TEXT,machine_id TEXT,epoch INTEGER,state TEXT,destination TEXT);
      CREATE TABLE runs(id TEXT,session_id TEXT,status TEXT,started_at INTEGER,pid INTEGER,host_pid INTEGER,pid_start_time TEXT);
      INSERT INTO runs VALUES('r','other','queued',1,NULL,11,NULL);`);
  } finally { store.close(); }
  chmodSync(file, 0o600); writeFileSync(config, '{}', { mode: 0o600 });
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  const journal = join(root, 'roam', 'journal.db'), history = openSqliteRaw(journal);
  try {
    history.exec(`CREATE TABLE roam_operations(operation_id TEXT, result_json TEXT);
      CREATE TABLE roam_operation_actions(operation_id TEXT,result_json TEXT);
      CREATE TABLE freeze_journal(state TEXT)`);
  } finally { history.close(); }
  chmodSync(journal, 0o600);
  const site = { ...f.site, root }, inventory = { ...f.inventory, stores: [file], state: [config, journal], sources: { ...f.inventory.sources, globalRoot: root, transcriptRoots: [root] } };
  const data = await readLedgerEvidence(site, inventory, async () => ({ pins: f.evidence.pins, residents: [] }), async () => []);
  expect(data.runs).toMatchObject([{ session: 'other', status: 'queued', pid: null, host: 11 }]);
  const io = { ...f.io, former: async () => ({ machine: site.machine, stores: [file], state: [journal], transcripts: [] }), evidence: async () => data };
  expect((await observeLedgerWriters(site, [], inventory, io)).unknown).toBeGreaterThan(0);
  data.runs = [];
  expect((await observeLedgerWriters(site, [], inventory, io)).unknown).toBe(0);
  const pending = openSqliteRaw(journal);
  try { pending.exec("INSERT INTO roam_operations VALUES('move',NULL)"); } finally { pending.close(); }
  await expect(readLedgerEvidence(site, inventory, async () => ({ pins: f.evidence.pins, residents: [] }), async () => [])).rejects.toThrow('ledger-writer-incomplete');
});
it('reads Linux proc links and closed mappings, and refuses a disappearing fd', async () => {
  const f = fixture(), root = temporary(), maps = join(root, 'maps'), fd = join(root, 'fd'), file = join(root, 'data');
  mkdirSync(fd); writeFileSync(file, 'content'); symlinkSync(file, join(fd, '3'));
  writeFileSync(maps, '1000-2000 r-xp 00000000 08:01 9 /other\n');
  const info = statSync(file, { bigint: true });
  expect(await linuxDescriptors(root)).toEqual([{ path: file, dev: info.dev, ino: info.ino, deleted: false }, { path: '/other', dev: 2049n, ino: 9n, deleted: false }]);
  f.io.descriptors = async () => linuxDescriptors(root);
  expect((await f.scan()).unknown).toBe(0);
  writeFileSync(maps, `1000-2000 rw-s 00000000 08:01 9 ${db}-wal (deleted)\n`);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  symlinkSync(join(root, 'missing'), join(fd, '4'));
  await expect(linuxDescriptors(root)).rejects.toThrow();
});
const record = (...fields: string[]) => fields.join('\0') + '\0\n';
it('requires complete Darwin file identities and preserves deleted WALs', async () => {
  const f = fixture(), base = record('p2') + record('ftxt', 'tREG', 'D0x1', 'i19', 'n/usr/bin/other');
  let output = base;
  f.io.descriptors = async pid => darwinDescriptors(output, pid);
  expect((await f.scan()).unknown).toBe(0);
  output += record('f4', 'tREG', 'D0x1', 'i55', `n${db}-wal (deleted)`);
  expect(darwinDescriptors(output, 2)[1]).toEqual({ path: `${db}-wal`, dev: 1n, ino: 55n, deleted: true });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
  expect(() => darwinDescriptors(base + record('f5', 'tREG', 'n/unknown'), 2)).toThrow();
  expect(() => darwinDescriptors(base.slice(0, -1), 2)).toThrow();
});
it('joins Linux listeners to both socket ends, not a nearby process', () => {
  const server = `u_str LISTEN 0 128 ${endpoint} 50 * 0 users:(("node",pid=30,fd=1))\nu_str ESTAB 0 0 ${endpoint} 51 * 52 users:(("node",pid=30,fd=2))\n`;
  const capture = server + `u_str ESTAB 0 0 * 52 ${endpoint} 51 users:(("pi",pid=10,fd=4))\n`;
  expect(linuxListeners(capture, endpoint)).toEqual([{ pid: 30, path: endpoint, clients: [10] }]);
  expect(linuxListeners(capture, '/absent')).toEqual([]);
  expect(() => linuxListeners(server, endpoint)).toThrow();
});
it('joins Darwin socket addresses to lsof owners and rejects invisible peers', () => {
  const files = record('p30') + record('f4', 'tunix', 'D0x50') + record('f5', 'tunix', 'D0x51');
  const capture = `50 stream 0 0 1 0 0 0 ${endpoint}\n51 stream 0 0 1 52 0 0 ${endpoint}\n52 stream 0 0 0 51 0 0\n`;
  const complete = files + record('p10') + record('f7', 'tunix', 'D0x52');
  expect(darwinListeners(capture, complete, endpoint)).toEqual([{ pid: 30, path: endpoint, clients: [10] }]);
  expect(darwinListeners(capture, complete, '/absent')).toEqual([]);
  expect(() => darwinListeners(capture, files, endpoint)).toThrow();
});
it('does not accept incomplete endpoint captures as proof of absence', () => {
  expect(() => linuxListeners('', endpoint)).toThrow();
  expect(() => darwinListeners('truncated', record('p2') + record('f3', 'tunix', 'D0x10'), endpoint)).toThrow();
});
it('holds when independent pane records disappear during a scan', async () => {
  const f = fixture(); f.owner(10);
  f.io.descriptors = async () => { f.evidence.panes = []; return []; };
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('requires a stopped resident to retain authoritative evidence', async () => {
  const f = fixture(), session = f.owner(10); session.home.epoch = null; session.kind = 'resident'; f.evidence.homes = [];
  f.snap.rows = []; f.snap.absent = [{ pid: 10, birth: 'p10' }]; f.evidence.pins.pop();
  f.io.table = async () => '2 1 2 501 other'; const probe = f.io.probe; f.io.probe = async pid => pid === 10 ? null : probe(pid);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('discovers a former writer without a roster or source inventory and rejects incomplete coverage', async () => {
  const root = temporary(), site = { ...deployFakes().site, root, agentDir: root };
  const catalog = join(root, 'spider.db'), journal = join(root, 'roam', 'journal.db'), project = join(root, 'old.db');
  const session = join(root, 'old.jsonl'), child = join(root, 'child.jsonl'), launch = join(root, 'launch.jsonl');
  const processFile = join(root, 'process.jsonl'), presence = join(root, 'herdr', 'processes', 'former.json');
  mkdirSync(join(root, 'herdr', 'processes'), { recursive: true, mode: 0o700 });
  writeFileSync(presence, JSON.stringify({ version: 1, pid: 31, startIdentity: 'old', sessionFile: processFile, sessionId: 'former', sessionName: null, kind: 'child', mode: 'print', hcAddress: null, extensionArguments: [] }), { mode: 0o600 });
  mkdirSync(join(root, 'roam'), { mode: 0o700 });
  for (const path of [session, child, launch, processFile]) writeFileSync(path, '{}\n', { mode: 0o600 });
  const write = (path: string, sql: string, args: string[]) => {
    const db = openSqliteRaw(path);
    try {
      const [schema, insert] = sql.split('|'); db.exec(schema); db.prepare(insert).run(...args);
    } finally { db.close(); }
    chmodSync(path, 0o600);
  };
  write(catalog, `CREATE TABLE run_routes(run_id TEXT,session_id TEXT,db_path TEXT);
    CREATE TABLE roam_locations(session_id TEXT,file TEXT);
    |INSERT INTO run_routes VALUES('ended','parent',?)`, [project]);
  const location = openSqliteRaw(catalog);
  try { location.prepare('INSERT INTO roam_locations VALUES(?,?)').run('parent', session); } finally { location.close(); }
  write(project, `CREATE TABLE runs(id TEXT,session_id TEXT); CREATE TABLE sessions(id TEXT,imported_from TEXT);
    INSERT INTO runs VALUES('ended','parent');|INSERT INTO sessions VALUES('child',?)`, [child]);
  write(journal, `CREATE TABLE roam_operations(result_json TEXT);CREATE TABLE roam_operation_actions(result_json TEXT);
    |INSERT INTO roam_operation_actions VALUES(?)`, [JSON.stringify({ launch: { sessionFile: launch } })]);
  const paths = await formerWriters(site, [root]);
  expect(paths.stores).toEqual([project, catalog].sort());
  expect(paths.transcripts).toEqual([child, launch, session, processFile].sort());
  const inventory = { ...fixture().inventory, sources: { ...fixture().inventory.sources, globalRoot: root, transcriptRoots: [root] }, stores: [catalog, project], state: [journal, session, child, launch, presence, processFile] };
  expect(() => requireWriterCoverage(site, inventory, paths)).not.toThrow();
  for (const missing of [project, session, launch, child, presence, processFile]) expect(() => requireWriterCoverage(site, {
    ...inventory, stores: inventory.stores.filter(p => p !== missing), state: inventory.state.filter(p => p !== missing),
  }, paths)).toThrow();
});
it('holds a stopped census when a former writer is missing from discovery', async () => {
  const f = fixture();
  f.io.former = async () => ({ machine: f.site.machine, stores: [db, '/retired.db'], state: ['/synthetic/roam/journal.db'], transcripts: [] });
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
it('rejects an owner holding a previously unseen store outside the enrolled roots', async () => {
  const f = fixture(); f.owner(10);
  f.handles.set(10, [{ path: '/retired/project.db-wal', dev: 7n, ino: 50n, deleted: false }]);
  expect((await f.scan()).unknown).toBeGreaterThan(0);
});
