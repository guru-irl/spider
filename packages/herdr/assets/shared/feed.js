// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
export const FEED_DISCONNECT_MS = 20_000;
export const FEED_REFRESH_MS = 5_000;
const displayIgnorable = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u{e0000}-\u{e007f}]/u;
const displaySeparator = /[\t\n\v\f\r\p{Zl}\p{Zp}]/u;
const pictographic = /\p{Extended_Pictographic}/u;
// Generated from Unicode 16.0.0 with Python unicodedata.combining(ch) == 9 (Virama).
const virama = /[\u094d\u09cd\u0a4d\u0acd\u0b4d\u0bcd\u0c4d\u0ccd\u0d3b-\u0d3c\u0d4d\u0dca\u0e3a\u0eba\u0f84\u1039-\u103a\u1714-\u1715\u1734\u17d2\u1a60\u1b44\u1baa-\u1bab\u1bf2-\u1bf3\u2d7f\ua806\ua82c\ua8c4\ua953\ua9c0\uaaf6\uabed\u{10a3f}\u{11046}\u{11070}\u{1107f}\u{110b9}\u{11133}-\u{11134}\u{111c0}\u{11235}\u{112ea}\u{1134d}\u{113ce}-\u{113d0}\u{11442}\u{114c2}\u{115bf}\u{1163f}\u{116b6}\u{1172b}\u{11839}\u{1193d}-\u{1193e}\u{119e0}\u{11a34}\u{11a47}\u{11a99}\u{11c3f}\u{11d44}-\u{11d45}\u{11d97}\u{11f41}-\u{11f42}\u{1612f}]/u;
const nonAsciiLetterOrMark = /^(?![\x00-\x7f])[\p{L}\p{M}]$/u;
const variationSelector = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const emojiTag = /[\u{e0020}-\u{e007e}]/u;

export function cleanDisplayName(name) {
  if (!displayIgnorable.test(name) && !displaySeparator.test(name)) return name;
  const points = [...name], kept = [];
  let last = -2, separated = false;
  for (let i = 0; i < points.length; i++) {
    const point = points[i], prev = points[i - 1] ?? '', next = points[i + 1] ?? '';
    if (displaySeparator.test(point)) {
      // A run of line breaks, tabs or separators reads as one space, even with removed characters inside it.
      // The space is no base for a selector or joiner, so `last` stays put.
      if (!separated) kept.push(' ');
      separated = true;
      continue;
    }
    if (!displayIgnorable.test(point)) kept.push(point);
    else if (last !== i - 1) continue; // An exception needs an immediately preceding kept character.
    else if (variationSelector.test(point) && !variationSelector.test(prev)) kept.push(point);
    else if ((point === '\u200d' || point === '\u200c') && virama.test(prev)) kept.push(point);
    else if (point === '\u200d' && pictographic.test(next) && (pictographic.test(prev)
      || (prev === '\ufe0f' || /\p{Emoji_Modifier}/u.test(prev)) && pictographic.test(points[i - 2] ?? ''))) kept.push(point);
    else if (point === '\u200c' && nonAsciiLetterOrMark.test(prev) && nonAsciiLetterOrMark.test(next)
      && (!displayIgnorable.test(next) || variationSelector.test(next))) kept.push(point);
    else if (prev === '\u{1f3f4}' && emojiTag.test(point)) {
      let end = i + 1;
      while (end < points.length && emojiTag.test(points[end])) end++;
      if (points[end] !== '\u{e007f}') continue;
      kept.push(points.slice(i, end + 1).join(''));
      i = end;
    } else continue;
    last = i;
    separated = false;
  }
  return kept.join('');
}
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = v => typeof v === 'string' && v.length > 0 && !v.includes('\0');
const string = v => typeof v === 'string';
const num = v => typeof v === 'number' && Number.isFinite(v);
const count = v => Number.isSafeInteger(v) && v >= 0;
const nullable = check => v => v === null || check(v);
const one = values => v => values.includes(v);
const bool = v => typeof v === 'boolean';
const shape = (v, fields) => obj(v) && Object.entries(fields).every(([k, check]) => check(v[k]));
const array = check => v => Array.isArray(v) && v.every(check);
const state = nullable(one(['idle', 'working', 'blocked', 'done', 'error']));
const identity = v => shape(v, { coreId: str, terminalId: str, address: str, socket: str, sessionNamespace: str });
const owner = v => shape(v, { sessionId: str, generation: str, terminal: identity, cwd: str, sessionFile: nullable(str), name: nullable(string) });
const placement = v => shape(v, { spaceId: str, spaceName: nullable(string), spaceOrder: nullable(count), tabId: nullable(str) });
const rows = check => v => shape(v, { rows: array(check), total: count, truncated: bool }) && v.total >= v.rows.length;
const run = v => shape(v, { id: str, ownerSessionId: str, name: nullable(string), status: one(['queued', 'running', 'paused', 'waiting', 'done', 'failed', 'cancelled']), childMode: one(['rpc', 'print']), canSteer: bool, startedAt: nullable(count), finishedAt: nullable(count), viewer: nullable(str), result: nullable(string) });
const trigger = v => shape(v, { name: str, kind: one(['loop', 'schedule']), nextAt: nullable(count), tz: nullable(string), state: str, prompt: string });
const paceLabels = v => shape(v, { month: nullable(string), usedCompact: string, used: string, projected: string, budget: string, remaining: string, updatedAt: nullable(string) });
const pace = v => shape(v, { scope: one(['shared', 'session']), used: nullable(num), budget: nullable(num), projected: nullable(num), remaining: nullable(num), periodStart: nullable(count), periodEnd: nullable(count), updatedAt: nullable(count), unavailableReason: nullable(string) })
  && (v.labels === undefined || paceLabels(v.labels));
const monthCost = v => v === undefined || shape(v, { credits: nullable(num), label: string });
const approval = v => shape(v, { uuid: str, scope: one(['repo', 'global']), repoKey: nullable(str), ownerSessionId: nullable(str), category: str, preview: string }) && (v.scope !== 'global' || v.ownerSessionId === null);
const commandPreview = v => string(v) && v.length <= 180 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v);
const terminalFinish = v => shape(v, { exitCode: nullable(v => Number.isSafeInteger(v)), signal: nullable(count), reason: str, finishedAt: count }) && (v.exitCode === null || v.signal === null);
const exitEvidence = v => shape(v, { native: terminalFinish, receipt: terminalFinish });
const jobResult = v => shape(v, { id: str, runId: nullable(str), commandPreview, machine: str, exitCode: nullable(v => Number.isSafeInteger(v)), signal: nullable(count), finishedAt: count, address: str })
  && (v.outcome === undefined || one(['exited', 'signal', 'spawn-error', 'aborted', 'timeout', 'unknown'])(v.outcome))
  && (v.evidenceConflict === undefined || bool(v.evidenceConflict))
  && (v.exitEvidence === undefined || exitEvidence(v.exitEvidence))
  && (!v.evidenceConflict || v.exitCode === null && v.signal === null && v.outcome === 'unknown')
  && (v.exitEvidence === undefined || v.evidenceConflict === true);
const notification = v => {
  if (!shape(v, { id: str, createdAt: count, title: string, body: string })) return false;
  if (v.scope === 'shared') return v.kind === 'budget' && v.sessionId === null && v.ownerAddress === null
    && shape(v.action, { kind: one(['open-usage']), scope: one(['shared']) });
  if (v.kind === 'intentional') return v.scope === 'session' && str(v.sessionId) && str(v.ownerAddress)
    && one(['low', 'attention', 'urgent'])(v.urgency) && v.job === undefined
    && (v.source === undefined || (v.runId === null && one(['decision', 'status'])(v.source)))
    && (v.runId === null
      ? shape(v.action, { kind: one(['focus-owner']), sessionId: str, address: str }) && v.action.sessionId === v.sessionId && v.action.address === v.ownerAddress
      : str(v.runId) && shape(v.action, { kind: one(['open-run']), sessionId: str, runId: str }) && v.action.sessionId === v.sessionId && v.action.runId === v.runId);
  return (v.job === undefined || (v.kind === 'job-result' && jobResult(v.job)))
    && v.scope === 'session' && one(['subagent-result', 'escalation', 'job-result'])(v.kind)
    && str(v.sessionId) && str(v.ownerAddress)
    && shape(v.action, { kind: one(['focus-owner']), sessionId: str, address: str })
    && v.action.sessionId === v.sessionId && v.action.address === v.ownerAddress;
};
export function utf8Size(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) bytes++;
    else if (c < 2048) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const low = text.charCodeAt(++i); if (!(low >= 0xdc00 && low <= 0xdfff)) return Infinity; bytes += 4;
    } else if (c >= 0xdc00 && c <= 0xdfff) return Infinity;
    else bytes += 3;
    if (bytes > 1024 * 1024) return bytes;
  }
  return bytes;
}
const boundedLine = bytes => v => str(v) && utf8Size(v) <= bytes && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(v);
const exactShape = (v, fields) => shape(v, fields) && Object.keys(v).every(key => Object.hasOwn(fields, key));
const optional = check => v => v === undefined || check(v);
export const MOVE_PROGRESS_LIMIT = 64;
export const MOVE_ELAPSED_MS_LIMIT = 604_800_000;
const moveId = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/.test(v);
const moveLabel = v => boundedLine(160)(v) && !/[\p{Cf}]/u.test(v);
const moveCode = v => typeof v === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(v);
const movePhases = ['preparing', 'stopping', 'copying', 'starting'];
const moveSet = allowed => v => Array.isArray(v) && v.length <= allowed.length && v.every(one(allowed)) && new Set(v).size === v.length;
const moveDuration = v => num(v) && v >= 0;
export const isMoveProgress = v => exactShape(v, {
  sessionId: moveId, requestId: moveId, moveId: nullable(moveId),
  state: one(['queued', 'active', 'interrupted', 'settled']), revision: count, updatedAt: count,
  sourceLabel: moveLabel, destinationLabel: moveLabel, startedAt: nullable(count),
  phase: nullable(one([...movePhases, 'done'])), phaseStartedAt: nullable(count),
  step: optional(moveCode), stepStartedAt: optional(count), completedPhases: moveSet(movePhases), elapsedMs: nullable(v => count(v) && v <= MOVE_ELAPSED_MS_LIMIT),
  expectedDurationMs: optional(v => moveDuration(v) && v > 0), estimateSampleCount: optional(count),
  outcome: nullable(one(['relocated', 'undone', 'failed'])), finishedAt: optional(count), reasonCode: optional(moveCode),
  relayTarget: optional(v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v)),
  presentation: optional(v => exactShape(v, { state: one(['failed', 'pending']), reasonCode: one(['presentation-failed', 'destination-missing', 'not-live', 'overtaken', 'expired', 'refused', 'awaiting-app']), message: boundedLine(224) })),
  availability: v => exactShape(v, { state: one(['unknown']) }) || exactShape(v, { state: one(['running', 'stopped']), machineLabel: moveLabel, homeEpoch: count }),
  recoveryActions: optional(moveSet(['retry-same-route', 'undo-to-source'])),
}) && (v.relayTarget === undefined || v.state === 'interrupted' && v.reasonCode === 'relay-landed' && v.availability.state === 'stopped') &&
  (v.step === undefined) === (v.stepStartedAt === undefined) && (v.outcome === null) === (v.finishedAt === undefined) &&
  (v.state !== 'active' && v.state !== 'queued' || v.outcome === null) &&
  (v.state !== 'active' || v.phase !== 'done') &&
  (v.state !== 'queued' || v.phase === null && v.phaseStartedAt === null && v.step === undefined && v.stepStartedAt === undefined && v.elapsedMs === null) &&
  (v.presentation === undefined || v.state === 'settled' && v.outcome === 'relocated' && v.availability.state === 'running');
const moveCollection = value => {
  if (!obj(value)) return null;
  const rows = Object.entries(value);
  return rows.length <= MOVE_PROGRESS_LIMIT && rows.every(([id, row]) => isMoveProgress(row) && row.sessionId === id) ? value : null;
};
const needs = optional(v => shape(v, {
  openDecisions: n => count(n) && n <= 9999,
  waiting: bool,
  decision: optional(v => shape(v, { id: boundedLine(128), at: count, preview: boundedLine(320) })),
  status: optional(v => shape(v, { at: count, headline: boundedLine(240) })),
}));

// Older readers reject unknown statuses but ignore extra run fields.
export function runForFeedWire(run) {
  return run.status === 'waiting' ? { ...run, status: 'running', waiting: true } : run;
}
function runFromFeedWire(run) {
  if (run?.status !== 'running' || run.waiting !== true) return run;
  const { waiting, ...row } = run;
  return { ...row, status: 'waiting' };
}

export const LEDGER_ROWS = 5;
export const LEDGER_BYTES = 8192;
export const LEDGER_FIELD_BYTES = 320;
const previewLine = boundedLine(LEDGER_FIELD_BYTES + 3); // A trailing ellipsis takes three bytes.
const ledgerRow = v => shape(v, {
  sessionId: str, id: boundedLine(256), state: one(['Next', 'Ongoing', 'Blocked']),
  goal: previewLine, next: previewLine, latest: previewLine, skippedReview: optional(bool),
});
const pick = (value, names) => Object.fromEntries(names.filter(name => Object.hasOwn(value, name)).map(name => [name, value[name]]));
const ledgerRowFields = ['sessionId', 'id', 'state', 'goal', 'next', 'latest', 'skippedReview'];
const ledgerFields = ['ready', 'active', 'paused', 'ended', 'due', 'review', 'total', 'staleReport', 'truncated', 'rows'];
const cleanLedger = value => value.ready ? { ...pick(value, ledgerFields), rows: value.rows.map(row => pick(row, ledgerRowFields)) } : { ready: false };
const ledger = v => shape(v, { ready: value => value === false }) || (shape(v, {
  ready: value => value === true, active: count, paused: count, ended: count, due: count, review: count,
  total: count, staleReport: bool, truncated: bool, rows: value => Array.isArray(value) && value.length <= LEDGER_ROWS && value.every(ledgerRow),
}) && v.total === v.active + v.paused + v.ended && v.due <= v.paused && v.active >= v.rows.length
  && v.truncated === (v.active > v.rows.length) && new Set(v.rows.map(row => row.id)).size === v.rows.length
  && utf8Size(JSON.stringify(cleanLedger(v))) <= LEDGER_BYTES);

// Decode retained snapshots without converting their old checklists to Ledger data.
const retainedRows = rows(v => shape(v, { seq: count, sessionId: str, text: string, done: bool }));
function decodeFeed(feed, allowRetained = false) {
  const retained = allowRetained && feed?.version === 1;
  if (retained && Object.hasOwn(feed, 'ledger')) return null;
  const fields = { version: v => v === 2 || retained && v === 1, sessionId: str, generation: str, revision: count, updatedAt: count, owner,
    placement: nullable(placement), lifecycle: one(['live', 'closed']), closeReason: optional(one(['quit', 'handoff', 'replaced'])),
    status: v => shape(v, { native: state, effective: state, message: nullable(string) }),
    runs: rows(v => run(v) && (v.waiting === undefined || (v.waiting === true && v.status === 'running'))),
    ...(retained ? { todos: retainedRows } : { ledger }), triggers: array(trigger), pace, approvals: array(approval), notifications: array(notification),
    ipc: nullable(v => shape(v, { address: str, capabilityFile: str })), errors: array(v => shape(v, { source: str, message: string })), monthCost, needs };
  if (!shape(feed, fields)) return null;
  if (Object.hasOwn(feed, 'closeReason') && feed.lifecycle !== 'closed') return null;
  if (feed.owner.sessionId !== feed.sessionId || feed.owner.generation !== feed.generation) return null;
  if (feed.runs.rows.some(r => r.ownerSessionId !== feed.sessionId)) return null;
  if (retained ? feed.todos.rows.some(row => row.sessionId !== feed.sessionId) : feed.ledger.ready && feed.ledger.rows.some(row => row.sessionId !== feed.sessionId)) return null;
  if (feed.notifications.some(n => n.kind === 'intentional' && (n.sessionId !== feed.sessionId || n.ownerAddress !== feed.owner.terminal.address))) return null;
  feed = pick(feed, Object.keys(fields));
  if (retained) {
    delete feed.todos;
    feed.version = 2;
    feed.lifecycle = 'closed';
    feed.ledger = { ready: false };
  } else feed.ledger = cleanLedger(feed.ledger);
  if (feed.needs) {
    feed.needs = pick(feed.needs, ['openDecisions', 'waiting', 'decision', 'status']);
    if (feed.needs.decision) feed.needs.decision = pick(feed.needs.decision, ['id', 'at', 'preview']);
    if (feed.needs.status) feed.needs.status = pick(feed.needs.status, ['at', 'headline']);
  }
  if (feed.owner.name !== null) feed.owner.name = cleanDisplayName(feed.owner.name);
  feed.runs.rows = feed.runs.rows.map(row => {
    const run = runFromFeedWire(row);
    if (run.name !== null) run.name = cleanDisplayName(run.name);
    return run;
  });
  return feed;
}

function parseFeedText(text, allowRetained) {
  if (typeof text !== 'string' || utf8Size(text) > 1024 * 1024) return null;
  try { return decodeFeed(JSON.parse(text), allowRetained); } catch { return null; }
}
export function parseFeed(text) { return parseFeedText(text, true); }
export function parseCurrentFeed(text) { return parseFeedText(text, false); }

/** Older writers have no sidecar. Bad or stale-generation data cannot renew them. */
export function applyFeedHeartbeat(feed, text) {
  if (feed.lifecycle !== 'live' || typeof text !== 'string' || text.length > 1024 || utf8Size(text) > 1024) return feed;
  try {
    const value = JSON.parse(text);
    if (!obj(value) || value.version !== 1 || value.sessionId !== feed.sessionId || value.generation !== feed.generation || !count(value.updatedAt) || value.updatedAt <= feed.updatedAt) return feed;
    return { ...feed, updatedAt: value.updatedAt };
  } catch { return feed; }
}

// The app can lose both a promise and its timer. A read normally ends within one
// refresh, so after two the next poll replaces it, before live rows look stale.
const FEED_LOST_MS = 2 * FEED_REFRESH_MS;
export function createFeedLoad(discard = () => {}) {
  let active = null;
  const ready = () => !active || Date.now() - active.started > FEED_LOST_MS;
  return {
    ready,
    run(work) {
      if (!ready()) return active.promise;
      if (active) { active.lost(); discard(); }
      const load = active = { started: Date.now() };
      // Callers of a replaced load continue without a result.
      const lost = new Promise(resolve => { load.lost = resolve; });
      let result;
      try { result = work(() => active === load); } catch (error) { result = Promise.reject(error); }
      load.promise = Promise.race([result, lost]).finally(() => {
        if (active === load) active = null;
      });
      return load.promise;
    },
    cancel() { active = null; },
  };
}

// Two attempts fit in one refresh interval, even if both time out.
const FEED_ATTEMPT_MS = FEED_REFRESH_MS / 2;

/** Hold one lease per mod copy and transfer only changed, validated feeds. */
export function createFeedReader(config, ports) {
  let reader = createFeedLease(config, ports), closed = false;
  return {
    read(options) { return reader.read(options); },
    contentTimes() { return reader.contentTimes(); },
    stamps() { return reader.stamps(); },
    /** Leave everything a lost read still holds to the old lease. */
    reset() {
      if (closed) return;
      void reader.close().catch(() => {});
      reader = createFeedLease(config, ports);
    },
    close() { closed = true; return reader.close(); },
  };
}

function createFeedLease(config, ports) {
  let connection = null, starting = null, closing = null, cache = new Map();
  const bounded = async (work, deadline) => {
    const remaining = Math.min(FEED_ATTEMPT_MS, deadline - Date.now());
    if (remaining <= 0) throw new Error('Feed reader timed out');
    let timer;
    try {
      return await Promise.race([Promise.resolve().then(work), new Promise((_, reject) => {
        timer = ports.timer.every(remaining, () => reject(new Error('Feed reader timed out')));
      })]);
    } finally { timer?.cancel(); }
  };
  const request = (target, operation, value, deadline) => bounded(async () => {
    const response = await ports.fetch(`http://127.0.0.1:${target.port}/${operation}`, {
      method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' }, body: JSON.stringify(value),
    });
    if (!response.ok) throw new Error('Feed reader unavailable');
    return response.json();
  }, deadline);
  const release = target => request(target, 'close', {}, Date.now() + FEED_ATTEMPT_MS).catch(() => {});
  const connect = async deadline => {
    if (closing) throw new Error('Feed reader closed');
    if (connection) return connection;
    if (!starting) starting = (async () => {
      const launch = (async () => {
        const slash = Math.max(config.cliPath.lastIndexOf('/'), config.cliPath.lastIndexOf('\\'));
        const reader = config.cliPath.slice(0, slash + 1) + 'feed-reader.mjs';
        const reply = await ports.exec(config.nodePath, [reader, '--root', config.feedRoot]);
        if (reply.code !== 0) {
          let error; try { error = JSON.parse(reply.stdout)?.error; } catch {}
          throw new Error(error === 'unsafe-feed-path' ? error : 'Feed read failed');
        }
        const value = JSON.parse(reply.stdout);
        if (value?.version !== 1 || !Number.isSafeInteger(value.port) || value.port < 1 || value.port > 65535 || !Number.isSafeInteger(value.pid) || value.pid < 1 || typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token)) throw new Error('Invalid feed reader');
        return value;
      })();
      try {
        const value = await bounded(() => launch, deadline);
        if (closing) throw new Error('Feed reader closed');
        if (connection) { void release(value); return connection; }
        return connection = value;
      } catch (error) {
        // A slow launcher can still acknowledge. Use its lease next time, or release it.
        void launch.then(value => { if (closing || connection) void release(value); else connection = value; }, () => {});
        throw error;
      }
    })().finally(() => { starting = null; });
    return starting;
  };
  return {
    async read(options = {}) {
      // Repair a lost lease within this refresh. If the repair also fails, the
      // caller's normal refresh tick tries again; no independent backoff clock.
      for (let attempt = 0; ; attempt++) {
        let target;
        const deadline = Date.now() + FEED_ATTEMPT_MS;
        try {
          target = await connect(deadline);
          const known = Object.fromEntries([...cache].map(([source, value]) => [source, value.stamp]));
          const snapshot = await request(target, 'snapshot', { known, ...(options.ownerTerminals ? { ownerTerminals: options.ownerTerminals, ownerPids: options.ownerPids ?? {} } : {}) }, deadline);
          if (closing || connection !== target) throw new Error('Feed reader unavailable');
          const { next, result } = decodeSnapshot(snapshot, cache, options.ownerTerminals !== undefined);
          cache = next;
          return result;
        } catch (error) {
          if (target && connection === target) {
            connection = null;
            // Releasing this lease must not delay reconnection or stop other clients.
            void release(target);
          }
          if (closing || attempt === 1) throw error;
        }
      }
    },
    // Entries include sidecar heartbeats. Only the cached file dates the run content.
    contentTimes() { return new Map([...cache].map(([source, value]) => [source, value.feed.updatedAt])); },
    stamps() { return new Map([...cache].map(([source, value]) => [source, value.stamp])); },
    close() {
      if (closing) return closing;
      cache.clear();
      const target = connection; connection = null;
      return closing = target ? release(target) : Promise.resolve();
    },
  };
}

function decodeSnapshot(snapshot, cache, includeOwners) {
  if (snapshot?.version !== 1 || !Array.isArray(snapshot.entries) || snapshot.entries.length > 4096 || !Array.isArray(snapshot.changes) || snapshot.changes.length > 4096 || !Array.isArray(snapshot.errors) || snapshot.errors.length > 256 ||
    snapshot.errors.some(error => typeof error?.source !== 'string' || typeof error.message !== 'string')) throw new Error('Invalid feed snapshot');
  const values = new Map(cache), invalid = new Set(), entries = new Map();
  for (const change of snapshot.changes) {
    const feed = decodeFeed(change?.feed), source = change?.source;
    if (!feed || feed.sessionId !== source || typeof change.stamp !== 'string') invalid.add(str(source) ? source : 'sessions');
    else values.set(source, { stamp: change.stamp, feed });
  }
  for (const entry of snapshot.entries) {
    const source = entry?.source, value = values.get(source);
    if (!value || value.stamp !== entry.stamp || !count(entry.updatedAt) || entries.has(source) || entry.ownerLive !== undefined && !bool(entry.ownerLive)) invalid.add(str(source) ? source : 'sessions');
    else entries.set(source, entry);
  }
  const next = new Map(), feeds = [], liveOwners = new Set();
  for (const [source, entry] of entries) {
    if (invalid.has(source)) continue;
    const value = values.get(source);
    next.set(source, value); feeds.push({ ...value.feed, updatedAt: entry.updatedAt });
    if (entry.ownerLive === true) liveOwners.add(source);
  }
  const moves = moveCollection(snapshot.moves);
  const errors = [...snapshot.errors, ...[...invalid].map(source => ({ source, message: 'Unavailable: invalid feed' }))];
  return { next, result: { feeds, errors, ...(includeOwners ? { liveOwners } : {}), ...(moves ? { moves } : {}) } };
}

// Herdr runs mods in QuickJS, which has no TextEncoder: count bytes by hand.
const ipcUtf8Size = utf8Size;
const IPC_LINE_BYTES = 256 * 1024;
const IPC_PAGE_BYTES = 64 * 1024;
const IPC_STEER_BYTES = 16 * 1024;
const IPC_CURSOR_BYTES = 1024;
const ipcObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const ipcString = (value) => typeof value === 'string' && value.length > 0 && !value.includes('\0');
const ipcCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const ipcOne = (value, choices) => typeof value === 'string' && choices.includes(value);
const ipcRequestId = value => typeof value === 'string' && /^[a-z0-9]{16,64}$/.test(value);
function ipcCursor(value) {
  return ipcString(value) && ipcUtf8Size(value) <= IPC_CURSOR_BYTES;
}
function ipcRequest(value) {
  if (!ipcObject(value) || !ipcString(value.generation)) return false;
  switch (value.op) {
    case 'ping': return true;
    case 'openStatus':
    case 'openDecisions':
    case 'killSession': return Object.keys(value).every(key => key === 'op' || key === 'generation');
    case 'openView': return ipcOne(value.view, ['agents', 'ledger', 'usage', 'memory', 'triggers']);
    case 'cancelOpen': return Object.keys(value).every(key => ['op', 'generation', 'requestId'].includes(key)) && ipcRequestId(value.requestId);
    case 'openSession': return Object.keys(value).every(key => ['op', 'generation', 'destination', 'requestId', 'returnFocus', 'backgroundKeep'].includes(key))
      && (value.requestId === undefined || ipcRequestId(value.requestId))
      && (value.backgroundKeep === undefined || typeof value.backgroundKeep === 'boolean')
      && (value.returnFocus === undefined || ipcObject(value.returnFocus)
        && Object.keys(value.returnFocus).every(key => ['space', 'tab', 'pane'].includes(key))
        && ipcString(value.returnFocus.space) && ipcString(value.returnFocus.tab) && ipcString(value.returnFocus.pane))
      && (value.destination === null || ipcObject(value.destination)
        && Object.keys(value.destination).every(key => key === 'space' || key === 'tab')
        && ipcString(value.destination.space) && ipcString(value.destination.tab));
    case 'openRun': return ipcString(value.runId) && (value.requestId === undefined || ipcRequestId(value.requestId));
    case 'killRun': return ipcString(value.runId);
    case 'openJob': return ipcString(value.jobId) && (value.requestId === undefined || ipcRequestId(value.requestId));
    case 'killJob': return ipcString(value.jobId);
    case 'moveRun': return ipcString(value.runId) && ipcObject(value.destination)
      && (ipcOne(value.destination.kind, ['new', 'hide']) || value.destination.kind === 'tab' && ipcString(value.destination.tab));
    case 'moveSession': return ipcObject(value.destination)
      && (value.destination.kind === 'new' || value.destination.kind === 'tab' && ipcString(value.destination.tab));
    case 'moveJob': return ipcString(value.jobId) && ipcString(value.viewer) && ipcObject(value.destination)
      && (value.destination.kind === 'new' || value.destination.kind === 'tab' && ipcString(value.destination.tab));
    case 'steerRun': return ipcString(value.runId) && typeof value.text === 'string' && ipcUtf8Size(value.text) <= IPC_STEER_BYTES;
    case 'subscribeRun': return ipcString(value.runId) && (value.cursor === null || ipcCursor(value.cursor)) && (value.view === undefined || ipcCount(value.view));
    default: return false;
  }
}
function ipcEvent(value) {
  return ipcObject(value) && ipcString(value.runId) && ipcCount(value.id) && typeof value.type === 'string'
    && (value.text === undefined || typeof value.text === 'string')
    && (value.summary === undefined || typeof value.summary === 'string')
    && (value.tool === undefined || typeof value.tool === 'string');
}
function ipcPage(value, runId) {
  return ipcObject(value) && typeof value.text === 'string' && Array.isArray(value.events)
    && value.events.every(event => ipcEvent(event) && event.runId === runId)
    && ipcUtf8Size(JSON.stringify(value)) <= IPC_PAGE_BYTES;
}
function ipcView(value) {
  return ipcObject(value) && ipcCount(value.protocol)
    && ['sessionFile', 'model', 'modelName', 'thinking'].every(key => value[key] === undefined || value[key] === null || ipcString(value[key]))
    && (value.contextWindow === undefined || value.contextWindow === null || ipcCount(value.contextWindow) && value.contextWindow > 0)
    && (value.iconStyle === undefined || ipcString(value.iconStyle))
    && (value.inputBand === undefined || typeof value.inputBand === 'boolean')
    && (value.accent === undefined || ipcString(value.accent))
    && (value.working === undefined || typeof value.working === 'boolean')
    && (value.creditFactor === undefined || value.creditFactor === null || typeof value.creditFactor === 'number' && Number.isFinite(value.creditFactor) && value.creditFactor >= 0);
}
function ipcFrame(value) {
  if (!ipcObject(value) || !ipcString(value.runId) || !ipcCursor(value.cursor) || !ipcObject(value.data)) return false;
  switch (value.kind) {
    case 'snapshot': return run(value.data.run) && value.data.run.id === value.runId && (value.data.view === undefined || ipcView(value.data.view));
    case 'event': return ipcPage(value.data, value.runId);
    case 'live': return ipcObject(value.data.event) && typeof value.data.event.type === 'string';
    case 'gap': return typeof value.data.reason === 'string';
    case 'end': return ipcOne(value.data.reason, ['finished', 'disposed', 'wrong-generation', 'overflow', 'run-not-owned']);
    default: return false;
  }
}
function ipcSteerReply(value) {
  if (!ipcObject(value) || typeof value.queued !== 'boolean'
    || (value.transformed !== undefined && typeof value.transformed !== 'boolean')
    || (value.error !== undefined && typeof value.error !== 'string')) return false;
  switch (value.delivery) {
    case 'delivered': return value.accepted === true && value.delivered === true;
    case 'accepted but not confirmed':
    case 'broker-accepted':
    case 'consumed by an extension, not delivered': return value.accepted === true && value.delivered === false;
    case 'no reply yet, delivery unknown':
    case 'refused': return value.accepted === false && value.delivered === false;
    default: return false;
  }
}
function ipcReply(value) {
  if (!ipcObject(value)) return false;
  if (value.ok === false) {
    if (typeof value.message !== 'string') return false;
    if (value.code === 'refused') return value.reason === undefined || ipcOne(value.reason, ['queued', 'paused', 'print-mode', 'slash-prefixed', 'wrong-owner', 'dead-pipe']);
    return value.reason === undefined && ipcOne(value.code, ['wrong-generation', 'unauthorized', 'unknown-op', 'too-large', 'not-found', 'unavailable', 'status-instance-unavailable']);
  }
  if (value.ok !== true || value.reason !== undefined) return false;
  switch (value.op) {
    case 'ping': return ipcObject(value.status)
      && (value.status.native === null || ipcOne(value.status.native, ['idle', 'working', 'blocked', 'done', 'error']))
      && (value.status.effective === null || ipcOne(value.status.effective, ['idle', 'working', 'blocked', 'done', 'error']));
    case 'openStatus':
    case 'openDecisions': return Object.keys(value).every(key => key === 'ok' || key === 'op');
    case 'openView':
    case 'cancelOpen':
    case 'killRun':
    case 'killSession':
    case 'moveSession': return true;
    case 'openSession': return ipcString(value.terminal);
    case 'openRun':
    case 'openJob': return ipcString(value.viewer);
    case 'killJob': return ipcString(value.jobId);
    case 'moveRun':
    case 'moveJob': return value.viewer === null || ipcString(value.viewer);
    case 'steerRun': return ipcSteerReply(value.acknowledgement);
    default: return false;
  }
}
function ipcDecode(line, guard) {
  if (typeof line !== 'string' || ipcUtf8Size(line) > IPC_LINE_BYTES) return null;
  // A decoder accepts one NDJSON line, optionally including its final newline.
  if (/[\r\n]/.test(line.replace(/\r?\n$/, ''))) return null;
  try { const value = JSON.parse(line); return guard(value) ? value : null; } catch { return null; }
}
/** Decode a bounded request line before invoking any session action. */
export function parseSessionIpcRequest(line) { return ipcDecode(line, ipcRequest); }
/** Decode the authenticated first line without reading files or comparing the server's secret. */
export function parseSessionIpcEnvelope(line) {
  return ipcDecode(line, (value) => ipcObject(value) && value.v === 1
    && typeof value.capability === 'string' && /^[0-9a-fA-F]{64}$/.test(value.capability) && ipcRequest(value.request));
}
/** Decode a single bounded action reply, preserving typed refusal information. */
export function parseSessionIpcReply(line) { return ipcDecode(line, ipcReply); }
/** Decode a bounded stream frame and enforce the smaller serialized transcript-page limit. */
export function parseRunViewFrame(line) {
  const frame = ipcDecode(line, ipcFrame);
  if (frame?.kind === 'snapshot' && frame.data.view?.iconStyle !== undefined
    && !ipcOne(frame.data.view.iconStyle, ['text', 'nerd'])) delete frame.data.view.iconStyle;
  return frame;
}
/** Build the packaged CLI's argv using descriptor paths, never capability contents. */
export function panelIpcArgv(nodePath, cliPath, descriptor, request) {
  const publicDescriptor = { version: descriptor.version, sessionId: descriptor.sessionId,
    generation: descriptor.generation, address: descriptor.address, capabilityFile: descriptor.capabilityFile };
  return [nodePath, cliPath, 'ipc', '--descriptor', JSON.stringify(publicDescriptor), '--request', JSON.stringify(request)];
}
/** Parse exactly the panel CLI argv; the CLI separately reads the descriptor's capability file. */
export function parsePanelIpcArgv(argv) {
  if (argv.length !== 7 || !ipcString(argv[0]) || !ipcString(argv[1]) || argv[2] !== 'ipc'
    || argv[3] !== '--descriptor' || argv[5] !== '--request') return null;
  const descriptor = ipcDecode(argv[4], (value) => ipcObject(value) && value.version === 1
    && ipcString(value.sessionId) && ipcString(value.generation) && ipcString(value.address) && ipcString(value.capabilityFile));
  const request = parseSessionIpcRequest(argv[6]);
  return descriptor && request ? { nodePath: argv[0], cliPath: argv[1], descriptor, request } : null;
}

/** Pick an agent label without applying the local machine's path rules. */
export function agentDisplayName(name, terminalName, cwd) {
  const label = cleanDisplayName(name ?? '') || cleanDisplayName(terminalName ?? '');
  if (label) return label;
  if (!cwd) return 'Agent';
  // In a POSIX path, a backslash can be part of the folder name.
  const separator = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? /[\\/]+/ : /\/+/;
  return cleanDisplayName(cwd.split(separator).filter(Boolean).at(-1) || cwd[0]) || 'Agent';
}

// Shortens a path to at most `max` code points by cutting its middle, like Finder:
// "~/src/spi…/herdr-e2e-1". The last folder stays whole when it fits; otherwise
// the head and tail of the whole path are kept.
export function middlePath(path, max) {
  const points = [...path];
  if (points.length <= max) return path;
  if (max < 1) return '';
  const slash = points.lastIndexOf('/'), last = points.slice(slash + 1);
  if (slash >= 0 && last.length > 0 && last.length + 2 <= max) return points.slice(0, max - 2 - last.length).join('') + '\u2026/' + last.join('');
  const head = Math.ceil((max - 1) / 2), tail = Math.floor((max - 1) / 2);
  return points.slice(0, head).join('') + '\u2026' + (tail ? points.slice(-tail).join('') : '');
}

/** The CLI validates the bounded wire contract. Never treat pending placement as acknowledgement. */
export async function requestPaneService(config, exec, request, options) {
  if (!config?.nodePath || !config?.cliPath) throw new Error('Pane service is not configured');
  const operationId = request.operationId ?? Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
  const result = await exec(config.nodePath, [config.cliPath, 'panes', 'request', '--json', JSON.stringify({ ...request, version: 1, operationId })], { timeout: 65000 });
  let reply;
  try { if (typeof result.stdout !== 'string' || utf8Size(result.stdout) > 1024 * 1024) throw new Error(); reply = JSON.parse(result.stdout); } catch { throw new Error('Pane service is unavailable'); }
  if (result.code !== 0 || reply?.version !== 1) throw new Error('Pane service is unavailable');
  if (request.op === 'snapshot') {
    if (reply.kind !== 'snapshot' || !Array.isArray(reply.rows) || !Array.isArray(reply.presentations)) throw new Error('Pane service is unavailable');
    return reply;
  }
  if (options?.allowInProgress && request.op === 'open-auxiliary' && request.mode !== 'automatic' && request.view?.kind === 'subagent'
    && reply.kind === 'outcome' && reply.outcome?.status === 'pending' && reply.outcome.reason === 'operation-in-progress') return reply.outcome;
  if (reply.kind !== 'outcome' || reply.outcome?.status !== 'complete') throw new Error(reply.outcome?.reason || 'Pane placement is not acknowledged');
  return reply.outcome;
}
