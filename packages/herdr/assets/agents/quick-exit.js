// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
// Herdr already batches filesystem events. Only read the feed itself, not
// heartbeat sidecars, directory invalidations, or the writer's temporary files.
export function watchAgentExits(root, readTextFile, parseFeed, observe) {
  const prefix = `${root}/sessions/`, pending = new Set(), reading = new Set();
  let closed = false;
  function drain() {
    for (const id of pending) {
      if (closed || reading.size >= 4) return;
      if (reading.has(id)) continue;
      pending.delete(id); reading.add(id);
      void read(id);
    }
  }
  async function read(id) {
    try {
      let feed;
      try { feed = parseFeed(await readTextFile(`${prefix}${id}/session.json`)); }
      catch { return; } // The regular refresh remains the fallback for a failed read.
      // A newer change arrived during the read. Read again rather than apply
      // a close that may already have been replaced by a resume.
      if (!closed && !pending.has(id) && feed?.sessionId === id) observe(feed);
    } finally { reading.delete(id); drain(); }
  }
  return {
    changed(paths) {
      if (closed) return;
      for (const path of paths) {
        if (typeof path !== 'string' || !path.startsWith(prefix)) continue;
        const match = /^([A-Za-z0-9_-]{1,160})\/session\.json$/.exec(path.slice(prefix.length));
        if (match) pending.add(match[1]);
      }
      drain();
    },
    close() { closed = true; pending.clear(); },
  };
}

const terminalIsLocal = (terminal, coreId) => Boolean(coreId && terminal?.coreId === coreId && typeof terminal.terminalId === 'string'
  && terminal.terminalId && !terminal.terminalId.includes('/') && [terminal.terminalId, `${coreId}/${terminal.terminalId}`].includes(terminal.address));
const keyOf = (sessionId, generation, terminal, coreId) => sessionId && generation && terminalIsLocal(terminal, coreId)
  ? JSON.stringify([coreId, sessionId, generation, terminal.terminalId]) : null;
const ownerKey = (owner, coreId) => owner ? keyOf(owner.sessionId, owner.generation, owner.terminal, coreId) : null;
const targetKey = (target, coreId) => target?.alias === null ? keyOf(target.sessionId, target.generation, target, coreId) : null;
const rowKey = (row, coreId) => {
  const key = row.target?.sessionId === row.sessionId && row.target?.generation === row.generation ? targetKey(row.target, coreId) : null;
  return key && key === ownerKey(row.owner, coreId) ? key : null;
};
const presentationKey = (p, coreId) => p.role === 'agent' && p.mode === 'native' && p.visibility !== 'ended' ? targetKey(p.target, coreId) : null;
const isMoving = (sessionId, snapshot, moves) => {
  const state = moves && Object.hasOwn(moves, sessionId) ? moves[sessionId]?.state : null;
  return state === 'queued' || state === 'active' || state === 'interrupted'
    || snapshot?.presentations.some(p => p.target.sessionId === sessionId && p.visibility !== 'ended' && p.conversion);
};
const hasKey = (snapshot, coreId, key) => snapshot?.rows.some(row => rowKey(row, coreId) === key)
  || snapshot?.presentations.some(p => presentationKey(p, coreId) === key);

/** A quit is positive evidence only for the same local owner incarnation. */
export function closedAgentKeys(feed, snapshot, coreId, moves) {
  if (feed.lifecycle !== 'closed' || feed.closeReason !== 'quit' || feed.owner.sessionId !== feed.sessionId || feed.owner.generation !== feed.generation
    || isMoving(feed.sessionId, snapshot, moves)) return [];
  const key = ownerKey(feed.owner, coreId);
  return key && hasKey(snapshot, coreId, key) ? [key] : [];
}

const nativeProgram = agent => agent.program?.key || agent.program?.name;
function nativeMatches(agent, terminal, proof, labels) {
  if (!agent || !Number.isSafeInteger(proof.seq) || agent.seq !== proof.seq || nativeProgram(agent) !== proof.program) return false;
  const values = terminal?.labels ?? {};
  return !['roam-proxy', 'pane-proxy'].includes(values[labels.kind])
    && (!values[labels.session] || values[labels.session] === proof.sessionId)
    && (!values[labels.ownerGeneration] || values[labels.ownerGeneration] === proof.generation)
    && (!values[labels.ownerCore] || values[labels.ownerCore] === proof.coreId);
}
const replacement = (snapshot, proof) => {
  const differs = target => {
    if (target?.terminalId !== proof.terminalId) return false;
    const key = targetKey(target, proof.coreId);
    return key !== null && key !== proof.key;
  };
  return snapshot?.rows.some(row => differs(row.target)) || snapshot?.presentations.some(p => p.role === 'agent'
    && p.mode === 'native' && p.visibility !== 'ended' && differs(p.target));
};

export function createAgentExitVisibility() {
  const hidden = new Map(), native = new Map();
  return {
    observe(feed, snapshot, coreId, moves, nativeState, labels) {
      if (feed.lifecycle === 'live' && Object.hasOwn(feed, 'closeReason')) return false;
      const { terminal, sessionId, generation } = feed.owner;
      const { terminalId } = terminal;
      const key = ownerKey(feed.owner, coreId);
      if (!key) return false;
      if (feed.lifecycle === 'live') {
        const proof = native.get(terminalId);
        return Boolean(proof && proof.key !== key && native.delete(terminalId));
      }
      let changed = false;
      for (const key of closedAgentKeys(feed, snapshot, coreId, moves)) {
        if (hidden.has(key)) continue;
        hidden.set(key, { sessionId, coreId }); changed = true;
        // Native agents have no generation. Remember only the native status
        // that was actually present when we verified the exact service owner.
        const { agents, terminals } = nativeState();
        const agent = agents.find(a => a.address === terminalId);
        const proof = { key, sessionId, generation, coreId, terminalId, seq: agent?.seq, program: agent && nativeProgram(agent) };
        if (nativeMatches(agent, terminals.find(t => t.address === terminalId), proof, labels) && !replacement(snapshot, proof)) native.set(terminalId, proof);
      }
      return changed;
    },
    reconcile(snapshot, coreId, moves) {
      let changed = false;
      for (const [key, owner] of hidden) if (owner.coreId !== coreId || isMoving(owner.sessionId, snapshot, moves)
        || snapshot && !hasKey(snapshot, coreId, key)) { hidden.delete(key); changed = true; }
      for (const [id, proof] of native) if (proof.coreId !== coreId || isMoving(proof.sessionId, snapshot, moves)
        || replacement(snapshot, proof)) { native.delete(id); changed = true; }
      return changed;
    },
    project(snapshot, coreId, agents, terminals, labels) {
      for (const [id, proof] of native) if (proof.coreId !== coreId
        || !nativeMatches(agents.find(a => a.address === id), terminals.find(t => t.address === id), proof, labels)) native.delete(id);
      return {
        agents: native.size ? agents.filter(a => !native.has(a.address)) : agents,
        paneSnapshot: hidden.size && snapshot ? { ...snapshot,
          rows: snapshot.rows.filter(row => !hidden.has(rowKey(row, coreId))),
          presentations: snapshot.presentations.filter(p => !hidden.has(presentationKey(p, coreId))),
        } : snapshot,
      };
    },
  };
}
