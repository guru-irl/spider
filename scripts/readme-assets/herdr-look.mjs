import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as grouping from '../../packages/herdr/assets/agents/grouping.js';
import * as connections from '../../packages/herdr/assets/agents/connections.js';
import * as consoleGroups from '../../packages/herdr/assets/agents/console-groups.js';
import * as localSpaces from '../../packages/herdr/assets/spaces/local.js';
import * as sidebar from '../../packages/herdr/assets/spaces/sidebar.js';
import * as feed from '../../packages/herdr/assets/shared/feed.js';
import * as look from '../../packages/herdr/assets/shared/look.js';
import * as presentations from '../../packages/herdr/assets/shared/presentations.js';
import { italicName } from '../../packages/herdr/assets/shared/italic.js';

// The captured views run against read-only snapshots, not the live Herdr host.
export const cleanModule = text => text.replace(/^(?:\/\* spider-look:[\w-]+ \*\/\s*)*import .*;[ \t]*$/gm, '')
  .replace(/^export (?:default )?/gm, '');
export const modExport = (text, ports, expression) => new Function('ports',
  `const {${Object.keys(ports).join(',')}}=ports;${cleanModule(text)};return ${expression};`)(ports);

const childExports = '{ indexAgentChildren, projectAgentChildren, filterTopLevelAgents, selectAgentChildren, agentRenderInputs, agentChildRows, agentModelInputKey, agentModelRowKey, agentModelOutputKey, agentModelChildStats, agentModelTreeStates }';
const navigationExports = '{ projectNavigation, orderSpaceAgents, navigationAgents, indexPaneNavigation }';

export async function loadSidebar({ source, stock, recipe, ui, applyModPatches, crossMachine, italicizeClone, notifications }) {
  const [agents, spaces, childrenSource, navigationSource, progressSource, moveSource] = await Promise.all([
    stock('agents/main.js'), stock('spaces/main.js'), source('agents/children.js'), source('shared/navigation.js'),
    source('shared/move-progress.js'), source('agents/move-rows.js'),
  ]);
  const selectMoveRows = modExport(progressSource, {}, 'selectMoveRows');
  const moveRows = modExport(moveSource, ui, '{ renderMoveStatus, renderMoveRow, withMoveDetail }');
  const children = modExport(childrenSource, feed, childExports);
  const navigation = modExport(navigationSource, { ...children, ...feed, ...presentations }, navigationExports);
  const clone = (kind, main) => {
    let files = applyModPatches({ 'main.js': main }, recipe.mods[kind], kind);
    if (kind === 'agents') {
      files = applyModPatches(files, crossMachine.mods.agents, kind);
      files = applyModPatches(files, notifications, kind);
    }
    return italicizeClone(files['main.js'], kind).replaceAll('mods/workspace-chrome/', 'mods/spider-chrome/');
  };
  const agentCode = clone('agents', agents), spaceCode = clone('spaces', spaces);
  const noOp = () => {};
  return ({ spaceList, agentList, terminals, feeds, focused, moves, sort, machines, labelContract, local, now, theme, width }) => {
    const props = () => ({ modId: 'spider-agents', labelContract, localMachineName: local });
    const host = { props, theme: () => theme, spaces: () => spaceList, agents: () => agentList, terminals: () => terminals,
      panes: () => agentList, machines: () => machines, focused: () => focused, window: () => null,
      layout: () => ({ id: 'sidebar', size: { px: width } }), setAgentOrder: noOp,
      shared: key => key === 'agents.sort' ? sort : null };
    const common = { ...host, herdr: host, ...ui, ...look, italicName, SpiderItalicTextView: ui.TextView, Date: { now: () => now } };
    const Spaces = modExport(spaceCode, { ...common, ...localSpaces, ...sidebar }, 'Spaces');
    const Agents = modExport(agentCode, { ...common, ...feed, ...grouping, ...connections, ...consoleGroups, ...children,
      ...navigation, ...moveRows, selectMoveRows }, 'Agents');
    const spacesView = Object.assign(new Spaces(), {
      pressed: null, // The git tail shows commits behind upstream, not agent count.
      git: { [JSON.stringify([null, spaceList[0].folder])]: { branch: 'main', ahead: 0, behind: 3 } },
    });
    const agentsView = Object.assign(new Agents(), {
      changed: Object.fromEntries(agentList.map((agent, i) => [agent.address, {
        s: agent.status === 'done' ? 'idle' : agent.status, at: now - [30_000, 180_000, 2_820_000][i],
      }])),
      folded: new Set(), foldedMachines: new Set(), pendingPins: [], migratingPins: new Set(),
      expandedConsoles: new Set(), expandedConsoleGroups: new Set(), expandedSubagents: new Set(),
      spiderFeeds: feeds, spiderModelEnabled: true, spiderRefreshing: true, spiderMoveDisplays: { value: () => moves },
    });
    const agentTree = agentsView.render({ notify: noOp });
    assert.equal(agentsView.spiderRowDiagnostics.size, 0, 'Invalid agent-sidebar fixture');
    return { spaces: spacesView.render(), agents: agentTree };
  };
}

export function stockSource(root, version) {
  return path => readFile(join(root, `packages/herdr/src/__tests__/fixtures/herdr-${version}/mods`, path), 'utf8');
}
