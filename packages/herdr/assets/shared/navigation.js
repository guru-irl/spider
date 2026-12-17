// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { filterTopLevelAgents, projectAgentChildren } from '../agents/children.js';
import { agentDisplayName, FEED_DISCONNECT_MS } from './feed.js';
import { projectPanePresentations } from './presentations.js';

const machineOfAddress = address => address?.includes('/') ? address.slice(0, address.indexOf('/')) : null;
const statusOf = terminal => typeof terminal?.status === 'string' ? terminal.status : terminal?.status?.state ?? 'idle';
const isProxy = (terminal, labels) => Boolean(terminal && !terminal.address.includes('/') && ['roam-proxy', 'pane-proxy'].includes(terminal.labels?.[labels.kind]));

function proxyMatches(terminal, feed, labels) {
  const values = terminal.labels;
  return isProxy(terminal, labels) && values[labels.session] === feed.sessionId
    && values[labels.ownerCore] === feed.owner.terminal.coreId
    && values[labels.ownerTerminal] === feed.owner.terminal.address;
}

function terminalMatches(terminal, feed, coreId, labels) {
  if (!terminal || terminal.state !== 'live') return false;
  if (isProxy(terminal, labels)) return proxyMatches(terminal, feed, labels);
  const values = terminal.labels;
  return terminal.address === feed.owner.terminal.address
    && (terminal.address.includes('/') || feed.owner.terminal.coreId === coreId)
    && (!values[labels.session] || values[labels.session] === feed.sessionId)
    && (!values[labels.ownerCore] || values[labels.ownerCore] === feed.owner.terminal.coreId)
    && (!values[labels.ownerTerminal] || values[labels.ownerTerminal] === feed.owner.terminal.terminalId || values[labels.ownerTerminal] === feed.owner.terminal.address);
}

function verifiedFeed(feed, snapshot) {
  if (!snapshot.coreId || feed.lifecycle !== 'live' || feed.owner.sessionId !== feed.sessionId
    || feed.owner.generation !== feed.generation || snapshot.now - feed.updatedAt > FEED_DISCONNECT_MS) return null;
  const owner = feed.owner.terminal;
  const machine = machineOfAddress(owner.address);
  const terminalId = machine ? owner.address.slice(machine.length + 1) : owner.address;
  if (terminalId !== owner.terminalId) return null;
  if (!machine && owner.coreId === snapshot.coreId) return feed;
  const candidates = snapshot.machines.filter(item => item.name && item.coreId === owner.coreId
    && (!machine || item.name === machine));
  if (candidates.length !== 1) return null;
  const address = `${candidates[0].name}/${terminalId}`;
  return { ...feed, owner: { ...feed.owner, terminal: { ...owner, address } } };
}

/** Use owner details only from a feed associated with this terminal. */
function sessionOwner(terminal, feeds) {
  return (terminal && feeds.find(candidate => {
    if (candidate.owner.sessionId !== candidate.sessionId || candidate.owner.generation !== candidate.generation) return false;
    if (terminal.labels['spider.kind'] === 'roam-proxy') {
      return terminal.labels['spider.session'] === candidate.sessionId
        && terminal.labels['spider.owner-core'] === candidate.owner.terminal.coreId
        && terminal.labels['spider.owner-terminal'] === candidate.owner.terminal.address;
    }
    return candidate.owner.terminal.address === terminal.address
      && (!terminal.labels['spider.session'] || terminal.labels['spider.session'] === candidate.sessionId)
      && (!terminal.labels['spider.owner-core'] || terminal.labels['spider.owner-core'] === candidate.owner.terminal.coreId);
  }))?.owner;
}

const terminalDisplayName = (agent, terminal) => terminal?.labels?.['spider.display-name'] || agent.title || terminal?.name;
// pi titles its terminal "π - <session> - <cwd name>"; the pane header reads the session name the same way.
const piSessionName = title => /^\u03c0 - (.+) - [^/]*$/.exec(title ?? '')?.[1] ?? null;

export function sessionDisplayName(agent, terminal, feeds, cwd) {
  const owner = sessionOwner(terminal, feeds);
  return agentDisplayName(owner?.name, terminalDisplayName(agent, terminal), owner?.cwd || cwd);
}

/** Keep finished pane inventory as source records until a sidebar owner is expanded. */
export function indexPaneNavigation(snapshot) {
  const sources = new Map(), ambiguous = new Set();
  for (const row of snapshot.rows) {
    const prior = sources.get(row.sessionId);
    if (prior) ambiguous.add(row.sessionId);
    if (!prior || row.updatedAt > prior.updatedAt) sources.set(row.sessionId, row);
  }
  const rows = [], hidden = new Map(), hiddenConsoles = new Map();
  for (const row of sources.values()) {
    const seen = new Set(), children = [];
    let count = 0;
    for (const child of row.children) {
      if (seen.has(child.runId)) continue;
      seen.add(child.runId);
      if (['done', 'failed', 'cancelled'].includes(child.status)) count++;
      else children.push(child);
    }
    const consoles = new Map(row.consoles.map(console => [console.consoleId, console]));
    let saved = 0;
    for (const console of consoles.values()) if (!console.target) saved++;
    hiddenConsoles.set(row.sessionId, saved);
    rows.push({ ...row, children });
    hidden.set(row.sessionId, count + saved);
  }
  const content = [...sources.values()].map(({ updatedAt, ...row }) => row);
  return { snapshot: { ...snapshot, rows }, sources, hidden, hiddenConsoles, ambiguous, key: JSON.stringify([snapshot.presentations, content, snapshot.sessionHomes]) };
}

const localTerminal = (value, coreId, id) => value?.coreId === coreId && value.terminalId === id
  && (value.address === id || value.address === `${coreId}/${id}`);

function ownerLabelsMatch(values, labels, sessionId, generation, coreId, id) {
  return (values[labels.kind] === undefined || values[labels.kind] === 'session')
    && (values[labels.session] === undefined || values[labels.session] === sessionId)
    && (values[labels.ownerGeneration] === undefined || values[labels.ownerGeneration] === generation)
    && (values[labels.ownerCore] === undefined || values[labels.ownerCore] === coreId)
    && (values[labels.ownerTerminal] === undefined || [id, `${coreId}/${id}`].includes(values[labels.ownerTerminal]));
}

function freshLiveFeed(feed, now) {
  return feed?.lifecycle === 'live' && Number.isSafeInteger(feed.updatedAt)
    && feed.updatedAt <= now && now - feed.updatedAt <= FEED_DISCONNECT_MS;
}

/** Key only the winner, not heartbeat times. Never walk run history on a model cache hit. */
export function sidebarActivitySources(index, input, coreId, now, contentTimes, key, previous, paneAvailable, readErrors) {
  if (!coreId || !index?.snapshot) return null;
  // The model key covers terminal identity and feed expiry. The two reader
  // snapshots can change timestamp order without changing their content keys.
  if (key !== null && previous?.key === key && previous.index === index && previous.contentTimes === contentTimes
    && previous.paneAvailable === paneAvailable && previous.readErrors === readErrors
    && previous.coreId === coreId && previous.now <= now && now < previous.expires) return previous;
  const choices = new Map();
  let expires = Infinity;
  const feeds = new Map(), terminals = new Map(), claims = new Map();
  function claim(terminal, sessionId) {
    if (terminal?.coreId !== coreId) return;
    const id = terminal.terminalId;
    if (!claims.has(id)) claims.set(id, sessionId);
    else if (claims.get(id) !== sessionId) claims.set(id, null);
  }
  for (const row of index.snapshot.rows) claim(row.target, row.sessionId);
  for (const feed of input.feeds) if (feed?.sessionId) {
    feeds.set(feed.sessionId, feeds.has(feed.sessionId) ? null : feed);
    if (freshLiveFeed(feed, now)) claim(feed.owner?.terminal, feed.sessionId);
  }
  for (const terminal of input.terminals) {
    const address = terminal?.address;
    if (typeof address !== 'string') continue;
    const id = address.startsWith(`${coreId}/`) ? address.slice(coreId.length + 1) : address;
    terminals.set(id, terminals.has(id) ? null : terminal);
  }
  const labels = input.contract.labels;
  for (const row of index.snapshot.rows) {
    const { sessionId, generation, target, owner } = row, id = target?.terminalId;
    if (row.unavailableReason || !sessionId || !generation || !id || id.includes('/') || target.alias !== null
      || target.kind !== 'session' || target.sessionId !== sessionId || target.generation !== generation
      || !localTerminal(target, coreId, id) || owner?.sessionId !== sessionId || owner.generation !== generation
      || !localTerminal(owner.terminal, coreId, id) || !Number.isSafeInteger(row.updatedAt)) continue;
    const deadline = row.updatedAt + FEED_DISCONNECT_MS + 1;
    if (deadline > now) expires = Math.min(expires, deadline);
    const feed = feeds.get(sessionId), contentAt = contentTimes?.get(sessionId), terminal = terminals.get(id);
    const values = terminal?.labels ?? {}, source = feed?.owner;
    const sameOwner = feed?.generation === generation
      && source?.sessionId === sessionId && source.generation === generation && source.sessionFile === owner.sessionFile
      && localTerminal(source.terminal, coreId, id) && source.terminal.socket && source.terminal.socket === owner.terminal.socket
      && source.terminal.sessionNamespace && source.terminal.sessionNamespace === owner.terminal.sessionNamespace;
    const live = sameOwner && freshLiveFeed(feed, now);
    // Native sessions may carry only an accent. The pane target comes from hc get;
    // terminals() need not expose its creation time, but must agree if it does.
    const verified = live && !index.ambiguous.has(sessionId) && claims.get(id) === sessionId
      && row.machineKey === coreId && target.machineId === null
      && terminal?.state === 'live' && (values[labels.session] === sessionId || owner.sessionFile)
      && Number.isSafeInteger(target.createdMs) && target.createdMs > 0 && target.createdMs <= row.updatedAt
      && ownerLabelsMatch(values, labels, sessionId, generation, coreId, id)
      && ownerLabelsMatch(target.identityLabels, labels, sessionId, generation, coreId, id)
      && (terminal.created_ms == null || terminal.created_ms === target.createdMs)
      && Number.isSafeInteger(contentAt) && contentAt <= feed.updatedAt;
    if (verified && contentAt > row.updatedAt) {
      choices.set(sessionId, now >= deadline ? 'feed-or-disconnect' : 'feed');
      continue;
    }
    // The pane retains content time, not its last heartbeat check. A matching
    // heartbeat keeps it live even when labels prohibit replacing its rows.
    if (now < deadline || live) continue;
    // A failed read or lagging local snapshot cannot disprove a healthy pane.
    const unread = !readErrors || readErrors.has(sessionId) || (!feed && readErrors.has('sessions'));
    const behind = sameOwner && feed.lifecycle === 'live' && contentAt < row.updatedAt;
    if (!paneAvailable || !(unread || behind)) choices.set(sessionId, 'disconnected');
  }
  return { key, index, contentTimes, coreId, paneAvailable, readErrors, now, expires, choices, signature: JSON.stringify([...choices]) };
}

/** Display only. The original index and navigation targets remain the authority for actions. */
export function sidebarActivity(choices, feeds) {
  const activity = new Map();
  // A missing or inconsistent feed may fall back only to a fresh pane row.
  for (const [id, choice] of choices) if (choice !== 'feed') activity.set(id, { status: 'disconnected' });
  for (const feed of feeds) {
    const choice = choices.get(feed.sessionId);
    if (!choice || choice === 'disconnected' || !feed.status || (!feed.runs.truncated && feed.runs.total !== feed.runs.rows.length)) continue;
    const active = [], finished = [], seen = new Set();
    // The producer sends every active run before the bounded completed history.
    for (const run of feed.runs.rows) {
      if (run.ownerSessionId !== feed.sessionId || seen.has(run.id)) break;
      seen.add(run.id);
      (['done', 'failed', 'cancelled'].includes(run.status) ? finished : active).push(run);
    }
    if (seen.size === feed.runs.rows.length) activity.set(feed.sessionId, {
      status: feed.status.effective ?? feed.status.native ?? 'unknown', active, finished,
    });
  }
  return activity;
}

export function sidebarActivityChildren(targets, activity, shown) {
  if (!activity) return targets;
  if (!activity.active) return targets.map(row => row.kind === 'subagent' && !row.retained ? { ...row, status: 'disconnected' } : row);
  const known = new Map(targets.map(row => [row.id, row]));
  const rows = (shown ? [...activity.active, ...activity.finished] : activity.active).map(run => {
    const id = `run:${run.ownerSessionId}:${run.id}`, target = known.get(id);
    return { ...(target ?? { id, kind: 'subagent', sessionId: run.ownerSessionId, terminal: null, machine: null, action: null, displayOnly: true }),
      name: run.name || target?.name || 'Subagent', status: run.status, retained: ['done', 'failed', 'cancelled'].includes(run.status) };
  });
  return rows.concat(targets.filter(row => row.kind !== 'subagent'));
}

/** Use public snapshots and current feed capabilities to produce one row per identity. */
export function projectNavigation(snapshot) {
  if (snapshot.paneSnapshot) return presentedNavigation(snapshot);
  const { labels } = snapshot.contract;
  const localMachineName = snapshot.localMachineName ?? '(unknown machine)';
  const feeds = snapshot.feeds.map(feed => verifiedFeed(feed, snapshot)).filter(Boolean);
  const top = filterTopLevelAgents(snapshot.agents, snapshot.terminals, snapshot.contract);
  const agents = new Map(top.map(agent => [agent.address, agent]));
  const terminals = new Map(snapshot.terminals.map(terminal => [terminal.address, terminal]));
  const unavailable = new Set(snapshot.machines.filter(machine => machine.layout === 'unavailable').map(machine => machine.name));
  const targets = [], claimedSessions = new Set(), claimedAgents = new Set();
  const available = machine => !unavailable.has(machine);
  const paneFor = address => snapshot.panes.find(pane => pane.terminal === address) ?? null;
  const machineFor = terminal => isProxy(terminal, labels)
    ? terminal.labels[labels.machine] || machineOfAddress(terminal.labels[labels.ownerTerminal])
    : machineOfAddress(terminal?.address);

  function addSession(feed) {
    if (claimedSessions.has(feed.sessionId)) return;
    const matches = snapshot.terminals.filter(terminal => terminalMatches(terminal, feed, snapshot.coreId, labels));
    const ownerTerminal = matches.find(terminal => !isProxy(terminal, labels));
    const proxy = matches.find(terminal => isProxy(terminal, labels) && (agents.has(terminal.address) || paneFor(terminal.address)));
    const shown = proxy ?? ownerTerminal;
    if (!shown) return;
    const visibleAgent = agents.get(shown.address);
    const pane = paneFor(shown.address)?.pane ?? visibleAgent?.pane ?? null;
    const machine = machineFor(proxy ?? ownerTerminal ?? shown);
    const id = `session:${feed.sessionId}`;
    const fallback = visibleAgent ?? { address: shown.address, title: '', program: { name: '' } };
    const localPane = pane && !pane.includes('/') ? pane : null;
    const action = proxy && localPane ? { kind: 'focus', pane: localPane } : machine ? { kind: 'pane', request: { op: 'open-existing', sessionId: feed.sessionId, generation: feed.generation, slot: null } } : !available(machine) ? null : localPane ? { kind: 'focus', pane: localPane } : feed.ipc ? {
      kind: 'ipc', descriptor: { version: 1, sessionId: feed.sessionId, generation: feed.generation, ...feed.ipc },
      request: { op: 'openSession', generation: feed.generation, destination: snapshot.destination },
    } : null;
    const proxyPane = proxy && paneFor(proxy.address);
    const proxySpace = proxyPane && snapshot.spaces.find(item => item.tabs.some(tab => tab.id === proxyPane.tab));
    const space = visibleAgent?.space ?? proxySpace?.id ?? feed.placement?.spaceId ?? null;
    const tab = visibleAgent?.tab ?? proxyPane?.tab ?? feed.placement?.tabId ?? null;
    const target = { id, kind: 'agent', ownerId: null, sessionId: feed.sessionId, terminal: feed.owner.terminal.address,
      pane, space, tab, name: sessionDisplayName(fallback, shown, [feed]), path: feed.owner.cwd,
      status: feed.status.effective ?? visibleAgent?.status ?? statusOf(shown), machine, retained: false, action,
      ...(!action ? { disabledReason: !available(machine) ? `Owner on ${machine ?? localMachineName} is unreachable` : 'Owning session unavailable' } : {}) };
    claimedSessions.add(feed.sessionId);
    for (const match of matches) claimedAgents.add(match.address);
    targets.push(target);
    if (snapshot.includeChildren === false) return;

    const children = projectAgentChildren(snapshot.terminals, [feed], feed.owner.terminal.address, snapshot.contract,
      { now: snapshot.now, localMachineName, completedHours: snapshot.completedHours, completedRows: snapshot.completedRows, machines: snapshot.machines });
    const childIds = new Map();
    for (const child of children) {
      if (child.kind !== 'subagent' && child.kind !== 'console' && child.kind !== 'native') continue;
      const address = child.originalAddress ?? child.address;
      const nativeAgent = child.kind === 'native' ? agents.get(address) : null;
      if (child.kind === 'native' && (!nativeAgent || feeds.some(other => other.sessionId !== feed.sessionId
        && terminalMatches(child.terminal, other, snapshot.coreId, labels)))) continue;
      const runId = child.kind === 'subagent' ? child.key : child.terminal?.labels?.[labels.run] ?? null;
      const childId = child.kind === 'subagent' ? `run:${feed.sessionId}:${child.key}`
        : child.kind === 'native' ? `agent:${address}` : `console:${feed.sessionId}:${runId ?? ''}:${address}`;
      childIds.set(child.key, childId);
      if (nativeAgent) claimedAgents.add(address);
      const parentId = child.parentKey ? childIds.get(child.parentKey) ?? id : id;
      const parent = targets.find(item => item.id === parentId) ?? target;
      const childMachine = child.machine ?? machineOfAddress(address);
      const childPane = paneFor(address)?.pane ?? nativeAgent?.pane ?? null;
      const childAvailable = available(childMachine), ownerAvailable = available(machine);
      const savedRun = child.kind === 'subagent' && child.retained && child.action?.kind === 'ipc' && ownerAvailable;
      let childAction = null;
      if (ownerAvailable && childAvailable && !address?.includes('/') && childPane && !childPane.includes('/')) childAction = { kind: 'focus', pane: childPane };
      else if (ownerAvailable && machine && child.kind === 'subagent') childAction = { kind: 'pane', request: { op: 'open-auxiliary', sessionId: feed.sessionId, generation: feed.generation, view: { kind: 'subagent', runId: child.key } } };
      else if (!machine && ownerAvailable && (childAvailable || savedRun) && child.action?.kind === 'ipc') childAction = child.action;
      targets.push({ id: childId, kind: child.kind === 'native' ? 'agent' : child.kind, ownerId: parentId, sessionId: feed.sessionId,
        terminal: address, pane: childPane, space, tab,
        name: child.kind === 'console' ? `${parent.name} console` : nativeAgent ? sessionDisplayName(nativeAgent, child.terminal, [], paneFor(address)?.cwd) : child.name,
        path: feed.owner.cwd, status: child.status,
        machine: childMachine, retained: child.retained, action: childAction,
        ...(!childAction ? { disabledReason: !ownerAvailable ? `Owner on ${machine ?? localMachineName} is unreachable` : !childAvailable ? `Machine ${childMachine ?? localMachineName} is unreachable` : 'Owning session unavailable' } : {}) });
    }
  }

  for (const agent of top) {
    const terminal = terminals.get(agent.address);
    const feed = feeds.find(candidate => terminalMatches(terminal, candidate, snapshot.coreId, labels));
    if (feed) addSession(feed);
  }
  for (const feed of feeds) addSession(feed);
  for (const agent of top) {
    if (claimedAgents.has(agent.address)) continue;
    const terminal = terminals.get(agent.address);
    const machine = machineFor(terminal) ?? machineOfAddress(agent.address);
    const placement = paneFor(agent.address), pane = placement?.pane ?? agent.pane ?? null;
    targets.push({ id: `agent:${agent.address}`, kind: 'agent', ownerId: null, sessionId: null, terminal: agent.address,
      pane, space: agent.space ?? null, tab: agent.tab ?? null, name: sessionDisplayName(agent, terminal, [], placement?.cwd),
      path: placement?.cwd ?? null, status: agent.status, machine, retained: false,
      action: pane && !pane.includes('/') && (isProxy(terminal, labels) || !machine && available(machine)) ? { kind: 'focus', pane } : null });
    claimedAgents.add(agent.address);
  }
  for (const terminal of snapshot.terminals) {
    if (!isProxy(terminal, labels) || terminal.state !== 'live' || claimedAgents.has(terminal.address)) continue;
    const pane = paneFor(terminal.address);
    if (!pane || pane.pane.includes('/')) continue;
    const space = snapshot.spaces.find(item => item.tabs.some(tab => tab.id === pane.tab));
    const fallback = { address: terminal.address, title: '', program: { name: '' } };
    targets.push({ id: `agent:${terminal.address}`, kind: 'agent', ownerId: null, sessionId: null, terminal: terminal.address,
      pane: pane.pane, space: space?.id ?? null, tab: pane.tab, name: sessionDisplayName(fallback, terminal, [], pane.cwd),
      path: pane.cwd, status: statusOf(terminal), machine: machineFor(terminal), retained: false, action: { kind: 'focus', pane: pane.pane } });
  }
  return targets;
}

function leftoverHomeMachines(feeds, homes, localCoreId, terminals) {
  const machines = new Map();
  if (!homes || !localCoreId) return machines;
  const closed = new Map(), live = new Set(), ambiguous = new Set();
  for (const feed of feeds) {
    const { address, coreId } = feed.owner.terminal;
    if (coreId !== localCoreId || address.includes('/')) continue;
    // Any live feed on this address keeps the row local, even if its heartbeat is stale.
    if (feed.lifecycle === 'live') { live.add(address); continue; }
    const prior = closed.get(address);
    if (!prior || feed.updatedAt > prior.updatedAt) {
      closed.set(address, feed);
      ambiguous.delete(address);
    } else if (feed.updatedAt === prior.updatedAt && feed.sessionId !== prior.sessionId) {
      ambiguous.add(address);
    }
  }
  const terminalsByAddress = new Map(terminals.map(terminal => [terminal.address, terminal]));
  for (const [address, feed] of closed) {
    if (live.has(address) || ambiguous.has(address) || !Object.hasOwn(homes, feed.sessionId)) continue;
    const terminal = terminalsByAddress.get(address);
    // These checks cannot distinguish a different program started later in the same live terminal.
    if (terminal?.created_ms != null && terminal.created_ms > feed.updatedAt) continue;
    const sessionId = terminal?.labels?.['spider.session'];
    if (sessionId && sessionId !== feed.sessionId) continue;
    const home = homes[feed.sessionId];
    if (home.coreId !== localCoreId) machines.set(address, home.machine);
  }
  return machines;
}

function presentedNavigation(snapshot) {
  const service = snapshot.paneSnapshot;
  const leftoverMachines = leftoverHomeMachines(snapshot.feeds, service.sessionHomes, snapshot.coreId, snapshot.terminals);
  // Another machine's agent counts only from its own pane in that machine's space here.
  const facts = filterTopLevelAgents(snapshot.agents, snapshot.terminals, snapshot.contract).flatMap(agent => {
    const machine = machineOfAddress(agent.address);
    const terminal = snapshot.terminals.find(value => value.address === agent.address);
    const pane = snapshot.panes.find(value => value.terminal === agent.address);
    const space = snapshot.spaces.find(value => (value.machine ?? null) === machine && value.tabs.some(tab => tab.id === (pane?.tab ?? agent.tab)));
    if (machine !== null && (!pane || !space)) return [];
    const owner = sessionOwner(terminal, snapshot.feeds);
    const remoteName = machine === null || terminal?.labels?.['spider.display-name'] ? null : piSessionName(agent.title);
    // A session home groups only a local leftover row; another machine's agent keeps its own machine and pane.
    return [{ address: agent.address, sessionName: owner?.name ?? remoteName, name: terminalDisplayName(agent, terminal) || null, isAgent: true,
      cwd: pane?.cwd || owner?.cwd || null, labels: terminal?.labels ?? {}, space: space?.id ?? null, tab: pane?.tab ?? agent.tab ?? null,
      ...(machine === null ? { groupMachine: leftoverMachines.get(agent.address) } : { machine, pane: pane.pane, status: terminal?.status ? statusOf(terminal) : null }) }];
  });
  // Live local facts first: the first fact for a session wins, and a remote pane must never hide a local agent.
  // Then each moved session's pane on its home machine, then leftover rows grouped by that home, then other machines'
  // panes, so neither a leftover here nor a pane left on an earlier machine hides the session where it runs now.
  const homes = service.sessionHomes;
  const atHome = fact => {
    const sessionId = fact.labels['spider.session'];
    return typeof sessionId === 'string' && !!homes && Object.hasOwn(homes, sessionId) && homes[sessionId].machine === fact.machine;
  };
  const native = [...facts.filter(fact => !fact.machine && !fact.groupMachine), ...facts.filter(fact => fact.machine && atHome(fact)),
    ...facts.filter(fact => !fact.machine && fact.groupMachine), ...facts.filter(fact => fact.machine && !atHome(fact))];
  const projected = projectPanePresentations({ agents: service.rows, presentations: service.presentations, native, localCoreId: snapshot.coreId,
    localMachineName: snapshot.localMachineName ?? service.machines?.find(machine => machine.alias === null)?.label,
    includeChildren: snapshot.includeChildren, includeRetained: snapshot.includeRetained });
  const targets = [];
  function add(row, parent = null) {
    const source = service.rows.find(value => value.sessionId === row.sessionId);
    const p = row.presentationId && service.presentations.find(value => value.id === row.presentationId);
    const display = row.displayTerminal?.startsWith(snapshot.coreId + '/') ? row.displayTerminal.slice(snapshot.coreId.length + 1) : row.displayTerminal;
    const remotePane = row.nativeRemotePane ?? null;
    const pane = display && !display.includes('/') ? snapshot.panes.find(value => value.terminal === display) : null;
    const fallback = display && !display.includes('/') ? snapshot.agents.find(value => value.address === display) : null;
    const paneId = pane?.pane ?? fallback?.pane ?? remotePane;
    const generation = row.generation ?? parent?.generation ?? source?.generation;
    const id = row.kind === 'subagent' ? `run:${row.sessionId}:${row.runId}` : row.kind === 'console' ? `console:${row.sessionId}:${row.consoleId}`
      : row.sessionId ? `session:${row.sessionId}` : p ? `presentation:${p.id}` : `agent:${row.displayTerminal}`;
    let action = null;
    if (!row.unavailableReason) {
      if (paneId && (!paneId.includes('/') || paneId === remotePane)) action = { kind: 'focus', pane: paneId };
      else if (row.kind === 'subagent' && generation) action = { kind: 'pane', request: { op: 'open-auxiliary', sessionId: row.sessionId, generation, view: { kind: 'subagent', runId: row.runId } } };
      else if (row.kind === 'console' && generation) action = { kind: 'pane', request: { op: 'open-auxiliary', sessionId: row.sessionId, generation, view: { kind: 'console', consoleId: row.consoleId, machineKey: row.machineKey } } };
      else if (row.sessionId && generation) action = { kind: 'pane', request: { op: 'open-existing', sessionId: row.sessionId, generation, slot: null } };
      else if (p?.role === 'shell') action = { kind: 'pane', request: { op: 'open-existing', presentationId: p.id, expectedRevision: p.revision,
        targetIncarnation: { coreId: p.target.coreId, terminalId: p.target.terminalId, createdMs: p.target.createdMs } } };
    }
    const target = { id, kind: row.kind === 'session' ? 'agent' : row.kind, ownerId: parent?.id ?? null, sessionId: row.sessionId,
      generation, presentationId: p?.id ?? null, expectedRevision: p?.revision ?? null,
      terminal: row.execution?.address ?? row.displayTerminal, pane: paneId, space: row.space, tab: row.tab, name: row.name, path: row.cwd,
      status: row.status, machine: row.machine, ...(row.groupMachine ? { groupMachine: row.groupMachine } : {}),
      ...(row.leftoverHomes ? { leftoverHomes: row.leftoverHomes } : {}),
      retained: row.kind === 'subagent' && ['done', 'failed', 'cancelled'].includes(row.status), action,
      disabledReason: row.unavailableReason === 'not-in-hc' ? 'Not in an hc terminal' : row.unavailableReason || (!action ? 'Owning session unavailable' : undefined) };
    targets.push(target);
    for (const child of row.children) add(child, target);
  }
  for (const row of projected) add(row);
  return targets;
}

/** Order the unpinned top-level members of one space without changing its group. */
export function orderSpaceAgents(members, { agents, panes, spaces }) {
  if (members.length < 2) return [...members];
  const space = spaces.find(space => space.id === members[0].space);
  const tabs = new Map(space?.tabs.map((tab, i) => [tab.id, Number.isFinite(tab.index) ? tab.index : i + 1]));
  const byPane = new Map(panes.map((pane, i) => [pane.pane, { pane, i }]));
  const incomplete = new Set();
  for (const agent of agents) {
    const pane = byPane.get(agent.pane)?.pane;
    if (pane && !pane.rect) incomplete.add(pane.tab);
  }
  const byTab = new Map(), unplaced = [];
  for (const [incoming, agent] of members.entries()) {
    const placement = byPane.get(agent.pane), tab = placement?.pane.tab;
    if (!tab || (space ? !tabs.has(tab) : tab !== agent.tab)) {
      unplaced.push(agent);
      continue;
    }
    const rank = tabs.get(tab) ?? (Number.isFinite(agent.tab_index) ? agent.tab_index : Infinity);
    if (!byTab.has(tab)) byTab.set(tab, { rank, firstPane: placement.i, entries: [] });
    const group = byTab.get(tab);
    group.rank = Math.min(group.rank, rank);
    group.firstPane = Math.min(group.firstPane, placement.i);
    group.entries.push({ agent, incoming, placement });
    if (!placement.pane.rect) incomplete.add(tab);
  }
  const ordered = [];
  const orderedTabs = [...byTab].sort(([, a], [, b]) => a.rank - b.rank || a.firstPane - b.firstPane);
  for (const [tab, { entries }] of orderedTabs) {
    if (incomplete.has(tab)) {
      ordered.push(...entries.sort((a, b) => a.placement.i - b.placement.i).map(entry => entry.agent));
      continue;
    }
    const rect = entry => entry.placement.pane.rect;
    entries.sort((a, b) => rect(a).top - rect(b).top);
    for (let start = 0; start < entries.length;) {
      // Compare to the top of the row, not to the previous pane. Pairwise
      // tolerance can make the sort non-transitive or merge staggered rows.
      const limit = rect(entries[start]).top + 0.02 + Number.EPSILON;
      let end = start + 1;
      while (end < entries.length && rect(entries[end]).top <= limit) end++;
      const row = entries.slice(start, end).sort((a, b) => rect(a).left - rect(b).left || a.incoming - b.incoming);
      ordered.push(...row.map(entry => entry.agent));
      start = end;
    }
  }
  return [...ordered, ...unplaced];
}

/** Adapt the shared rows to the native sidebar's sorting and fold model. */
export function navigationAgents(snapshot, targets = projectNavigation({ ...snapshot, includeChildren: false })) {
  return targets.filter(target => target.ownerId === null && target.kind === 'agent').map(target => {
    const native = snapshot.agents.find(agent => agent.address === target.terminal || agent.pane === target.pane && target.pane);
    return { ...native, address: target.terminal ?? target.id, pane: target.pane, space: target.space, tab: target.tab,
      space_name: snapshot.spaces.find(space => space.id === target.space)?.name ?? 'Unplaced', title: target.name,
      program: native?.program ?? { name: 'pi' }, status: target.status, focused: native?.focused ?? false, pinned: native?.pinned ?? false, navigation: target };
  });
}
