// With the repo dependencies, Edge, and CaskaydiaCove Nerd Font installed:
//   node scripts/readme-assets/render.mjs --display-font=<BebasNeue.woff2>
// Add --banner-only to leave the other screenshots untouched.
// Use --banner=filament for the centered variant, --tagline='…' to change the
// copy, or --terminal-font=<ttf> if CaskaydiaCove lives outside ~/Library/Fonts.
// Use --sheet-dir=<scratch-dir> to put both variants and the contact sheet there.
// Use --demo-local=<name> to set the local machine's demo label.
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { groupAgentsByMachine } from '../../packages/herdr/assets/agents/grouping.js';
import { selectMachine } from '../../packages/herdr/assets/machines/actions.js';
import { assignSpaceIdentities, identityPill } from '../../packages/herdr/assets/shared/look.js';

const src = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(src, '../..');
const assets = join(root, 'packages/herdr/assets');
const docs = join(root, 'docs/assets');
const output = join(docs, 'readme');
const scratch = join(root, '.spider', 'scratch');
const { values } = parseArgs({ options: {
  banner: { type: 'string', default: 'orbit' },
  tagline: { type: 'string', default: 'Give pi a memory and a team.' },
  'sheet-dir': { type: 'string', default: join(scratch, 'readme-assets') },
  'terminal-font': { type: 'string' },
  'display-font': { type: 'string' },
  'banner-only': { type: 'boolean', default: false },
  'demo-local': { type: 'string', default: 'laptop' },
} });
const directions = ['orbit', 'filament'];
assert.ok(directions.includes(values.banner), 'Use --banner=orbit or --banner=filament');
assert.ok(values.tagline.trim(), 'The banner tagline must not be empty');
assert.ok(values['display-font'], 'Pass --display-font=<BebasNeue.woff2>');
assert.match(values['demo-local'], /^[a-z0-9-]+$/, 'Use a simple demo machine name');
const review = resolve(values['sheet-dir']);
assert.ok(review.includes('/.spider/scratch/'), 'Put the contact sheet under .spider/scratch/');
await Promise.all([scratch, review, output].map(path => mkdir(path, { recursive: true })));
const work = await mkdtemp(join(scratch, 'readme-render-'));
const piDir = join(work, 'agent');
process.env.PI_CODING_AGENT_DIR = piDir;
process.env.SPIDER_GLOBAL_ROOT = join(work, 'spider');
process.env.COLORTERM = 'truecolor';
const piTheme = 'dracula-plus-glass';
await mkdir(join(piDir, 'themes'), { recursive: true });
await copyFile(join(assets, `themes/${piTheme}.json`), join(piDir, 'themes', `${piTheme}.json`));

const pi = await import('@earendil-works/pi-coding-agent');
const tui = await import('@earendil-works/pi-tui');
pi.initTheme(piTheme, false);
const theme = globalThis[Symbol.for('@earendil-works/pi-coding-agent:theme')];
assert.ok(theme, 'Pi did not install its rendering theme');
const markdown = pi.getMarkdownTheme();
const escape = text => String(text).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const template = (html, fields) => html.replace(/{{(\w+)}}/g, (_, field) => fields[field]);
const readText = path => readFile(path, 'utf8');
const readJson = async path => JSON.parse(await readText(path));
const font = async path => `url(data:font/ttf;base64,${(await readFile(path)).toString('base64')}) format('truetype')`;
const [css, bannerTemplate, windowTemplate, mark, herdrTheme, look, sans, mono, display] = await Promise.all([
  readText(join(src, 'assets.css')), readText(join(src, 'banner.html')), readText(join(src, 'window.html')),
  readText(join(docs, 'spider-mark-dark.svg')), readJson(join(assets, 'themes/spider-glass.json')),
  readJson(join(assets, 'look/layout-edits.json')), font(join(assets, 'fonts/GoogleSansFlex.ttf')),
  font(values['terminal-font'] ?? join(process.env.HOME, 'Library/Fonts/CaskaydiaCoveNerdFont-Regular.ttf')),
  readFile(values['display-font']).then(bytes => `url(data:font/woff2;base64,${bytes.toString('base64')}) format('woff2')`),
]);
const color = { ...herdrTheme.colors, ...Object.fromEntries(herdrTheme.ansi.map((value, i) => [`ansi${i}`, value])) };
const gradient = look.spacesA['0.1.18'].root.background;
const vars = {
  ...herdrTheme.colors, 'pane-border': look.pane.border.color, 'pane-gap': `${look.pane.gap}px`,
  'pane-radius': `${look.pane.radius}px`, 'pane-bg': look.spacesA['0.1.18'].paneBackground,
  sidebar: look.blur.sidebar, 'workspace-gradient': `linear-gradient(${gradient.angle}deg, ${gradient.gradient.join(', ')})`,
};
const styles = `<style>@font-face{font-family:"README Sans";src:${sans};font-weight:100 900}
@font-face{font-family:"README Mono";src:${mono}}
@font-face{font-family:"README Display";src:${display}}
:root{${Object.entries(vars).map(([key, val]) => `--${key}:${val}`).join(';')}}
${css}</style>`;
const doc = (title, body, style = styles) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>${style}</head><body>${body}</body></html>`;

// Pi draws the rows. Project its SGR styles into HTML without changing cell positions or colors.
function ansiRow(row) {
  row = row.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replaceAll(tui.CURSOR_MARKER, '').replaceAll('\x1b_pi:fc\x07', '\x1b[7m').replaceAll('\x1b_pi:/fc\x07', '\x1b[27m');
  let fg = color.terminal_foreground, bg = 'transparent', weight = '400', italic = 'normal', inverse = false;
  const render = text => {
    if (!text) return '';
    assert.equal(tui.stripTerminalSequences(text), text, 'Unexpected terminal control in frame');
    const edge = /^▀+$|^▄+$/.test(text);
    const [ink, paper] = inverse ? [bg === 'transparent' ? color.canvas : bg, fg] : [fg, bg];
    const paint = edge ? `linear-gradient(${text[0] === '▀' ? '180deg' : '0deg'},${ink} 50%,${paper} 50%)` : paper;
    return `<span class="cell${edge ? ' edge' : ''}" style="--cells:${tui.visibleWidth(text)};color:${ink};background:${paint};font-weight:${weight};font-style:${italic}">${escape(text)}</span>`;
  };
  let html = '', last = 0;
  for (const match of row.matchAll(/\x1b\[([0-9;]*)m/g)) {
    html += render(row.slice(last, match.index));
    last = match.index + match[0].length;
    const codes = match[1].split(';').map(Number);
    for (let i = 0; i < codes.length; ++i) {
      switch (codes[i]) {
        case 0: fg = color.terminal_foreground; bg = 'transparent'; weight = '400'; italic = 'normal'; inverse = false; break;
        case 1: weight = '700'; break;
        case 3: italic = 'italic'; break;
        case 7: inverse = true; break;
        case 22: weight = '400'; break;
        case 23: italic = 'normal'; break;
        case 27: inverse = false; break;
        case 39: fg = color.terminal_foreground; break;
        case 49: bg = 'transparent'; break;
        case 38: case 48: {
          assert.equal(codes[i + 1], 2, 'Expected truecolor terminal output');
          const paint = `rgb(${codes.slice(i + 2, i + 5).join(',')})`;
          if (codes[i] === 38) fg = paint;
          else bg = paint;
          i += 4;
          break;
        }
      }
    }
  }
  return `<div class="row">${html + render(row.slice(last))}</div>`;
}
const rowsHtml = (className, rows) => `<div class="${className}">${rows.map(ansiRow).join('')}</div>`;
const plain = rows => rows.map(tui.stripTerminalSequences).join('\n');
const trimBottom = rows => {
  while (rows.length && !tui.stripTerminalSequences(rows.at(-1)).trim()) rows.pop();
  return rows;
};

const nonInteractive = { terminal: { rows: 24 }, requestRender() {}, setFocus() {} };
const cwd = '~/code/shop-api';
const owner = 'spiderman';
const teammate = 'peter';
const local = values['demo-local'];
const remote = 'build-box';
const scout = { name: 'route map', agent: 'scout', status: 'done', token_count: 1900, task: 'Find the stock routes and their paging contract.' };
const worker = { name: 'stock limits', agent: 'worker', status: 'running', task: 'Cover low, zero, and ample stock.' };
const reviewer = { name: 'response check', agent: 'reviewer', status: 'failed', task: 'Check the response shape against the API guide.', result: 'Could not read the API guide.' };
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 2 });
const userMessage = text => new pi.UserMessageComponent(text, markdown, 1);
const reply = text => new pi.AssistantMessageComponent(assistant(text), true, markdown, undefined, 1);
const runArgs = { action: 'run', tasks: [scout, worker, reviewer].map(({ name, agent, task }) => ({ name, agent, task })) };

async function renderFrames() {
  const vite = await createServer({ root, cacheDir: join(work, 'vite'), configFile: false,
    server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  const load = path => vite.ssrLoadModule(`/${path}`);
  let unmount;
  try {
    const [cards, bands, editor, footer, viewer, agentFooter, agentStore, agentTheme] = await Promise.all([
      load('packages/host/src/render-result.ts'), load('packages/host/src/input-band/transcript.ts'),
      load('packages/host/src/input-band/editor.ts'), load('packages/host/src/usage/footer.ts'),
      load('packages/herdr/src/viewers/pi-app.ts'), load('packages/ui/src/agents/footer.ts'),
      load('packages/ui/src/agents/store.ts'), load('packages/host/src/agents/theme-adapter.ts'),
    ]);
    unmount = bands.installTranscriptBands({ ...pi, ...tui }, {
      inputBand: true, theme: () => theme, iconStyle: () => 'nerd', live: {}, timestamp: () => undefined,
    });
    const tool = (id, args, details) => {
      const opts = { args, expanded: false, iconStyle: 'nerd', state: {} };
      const component = new pi.ToolExecutionComponent('spider', id, args, { outputPad: 1 }, {
        renderCall: () => cards.renderSpiderCall(args, theme, opts),
        renderResult: (result, renderOptions) => cards.renderSpiderResult(result, renderOptions, theme, opts),
      }, nonInteractive, cwd);
      component.updateResult({ content: [], details, isError: false });
      return component;
    };
    const recalled = () => tool('recall', { action: 'recall', query: 'paging' }, [
      { category: 'convention', content: 'Use cursor paging.' },
    ]);
    const search = () => tool('search', { action: 'search', query: 'paging' }, [
      { kind: 'memory', title: 'convention', source: 'repo', snippet: 'Use cursor paging. Keep the existing cursor helper.' },
      { kind: 'memory', title: 'insight', source: 'repo', snippet: 'Paging stays stable when stock changes.' },
    ]);
    const run = () => tool('run', runArgs, { runs: [scout, worker, reviewer] });
    const exec = (command, stdout) => tool('exec', { action: 'exec', code: command }, { stdout, stderr: '', exitCode: 0, outcome: 'exited' });
    const done = () => cards.renderSubagentDone({ details: {
      name: scout.name, agent: scout.agent, status: 'done', tokenCount: scout.token_count,
      output: 'The stock routes already share a cursor helper.',
    } }, {}, theme, 'nerd');
    const frame = (columns, children) => {
      const container = new tui.Container();
      children.forEach(component => container.addChild(component));
      return trimBottom(container.render(columns));
    };
    const composer = columns => editor.renderInputBand(theme, columns, [' ']);
    const usage = (columns, inPane = false) => {
      const input = {
        cwd, branch: 'stock-alerts', sessionName: owner, modelId: null, thinking: 'off',
        context: { percent: 8.7, contextWindow: 128_000 }, subscription: false, inPane, iconStyle: 'nerd',
        totals: { input: 4100, output: 920, cacheRead: 7600, cacheWrite: 0, aic: 0, unpricedEntries: 1, latestCacheHitRate: null },
        counter: { availability: 'disabled', snapshot: null }, statuses: new Map(),
      };
      const component = footer.createUsageFooter(() => input, theme, {
        getGitBranch: () => input.branch, getExtensionStatuses: () => input.statuses,
        onBranchChange: () => () => {},
      }, nonInteractive.requestRender);
      try {
        const [heading, ...stats] = component.render(columns);
        // Omit the model/thinking column, including the no-model placeholder.
        const text = tui.stripTerminalSequences(heading);
        assert.match(text, /\s+no-model · off$/);
        const left = text.replace(/\s+no-model · off$/, '');
        return [tui.sliceByColumn(heading, 0, tui.visibleWidth(left), true), ...stats];
      } finally { component.dispose(); }
    };
    const transcript = frame(97, [
      userMessage('Add a low-stock endpoint. Keep the existing paging rules.'),
      search(), done(),
      exec('npm test -- stock', '8 tests passed'),
    ]);
    assert.match(plain(transcript), /Use cursor paging/);
    assert.match(plain(transcript), /2 results/);
    assert.match(plain(transcript), /convention/);
    assert.match(plain(transcript), /insight/);
    assert.match(plain(transcript), /route map/);
    assert.match(plain(transcript), /8 tests passed/);
    assert.ok(transcript.some(row => row.includes('\x1b[48;2;80;250;123m') && tui.stripTerminalSequences(row).includes('exec')), 'Exec title must have the success pill');
    const subagents = frame(97, [
      userMessage('Split the stock endpoint work and start the checks in parallel.'),
      reply('The route map is done. Tests are running; the review could not read the API guide.'),
      run(),
    ]);
    assert.match(plain(subagents), /parallel · 3 started/);
    assert.ok([scout, worker, reviewer].every(agent => plain(subagents).includes(agent.name)));
    const now = 30_000;
    const runs = [scout, worker, reviewer].map((run, i) => ({
      id: `demo-${i}`, session_id: owner, ...run, started_at: 1_000,
      ended_at: run.status === 'running' ? null : 28_000, step_count: 3 + i, token_count: 0,
    }));
    const store = new agentStore.AgentStore({ listActive: () => runs, getRun: id => runs.find(run => run.id === id), subscribe: () => () => {} }, () => now);
    store.start();
    const agentsFooter = new agentFooter.AgentFooter(store, agentTheme.piTheme(theme, 'nerd'), { now: () => now }).render(97);
    store.stop();
    assert.ok([scout, worker, reviewer].every(agent => plain(agentsFooter).includes(agent.name)));
    assert.ok(agentsFooter.some(row => row.includes('\x1b[38;2;255;110;110m') && tui.stripTerminalSequences(row).includes(reviewer.name)));
    assert.ok(agentsFooter.some(row => row.includes('\x1b[38;2;80;250;123m') && tui.stripTerminalSequences(row).includes(scout.name)));

    // Pi renders an explicit /skill:why invocation before its accompanying user message.
    const skillBlock = pi.parseSkillBlock('<skill name="why" location="~/.pi/skills/why/SKILL.md">\nInvestigate the motivation behind a decision.\n</skill>\n\nWhy do stock alerts use cursor paging?');
    assert.ok(skillBlock?.userMessage);
    const investigators = [
      { name: 'git history', agent: 'scout', status: 'done', task: 'Trace the paging decision in commits.' },
      { name: 'github issues', agent: 'scout', status: 'done', task: 'Find the original alert bug.' },
      { name: 'past sessions', agent: 'scout', status: 'done', task: 'Check earlier discussions.' },
    ];
    const synthesis = { name: 'synthesizer', agent: 'scout', status: 'done', task: 'Cross-check the evidence and explain why.' };
    const skillRun = runs => tool('run', { action: 'run', tasks: runs.map(({ name, agent, task }) => ({ name, agent, task })) }, { runs });
    const synthRun = () => tool('run', { action: 'run', agent: synthesis.agent, task: synthesis.task, name: synthesis.name }, { run: synthesis });
    const { KeybindingsManager } = await import(new URL('./core/keybindings.js', import.meta.resolve('@earendil-works/pi-coding-agent')));
    const priorKeys = tui.getKeybindings();
    tui.setKeybindings(KeybindingsManager.create(piDir));
    const invocation = new pi.SkillInvocationMessageComponent(skillBlock, markdown, 1);
    tui.setKeybindings(priorKeys);
    const skills = frame(97, [
      invocation, new tui.Spacer(1), userMessage(skillBlock.userMessage),
      skillRun(investigators), synthRun(),
      reply('Cursor paging avoids duplicate alerts when stock changes between pages. Commit `7c4e2a1` adds the cursor; issue #42 records the duplicate-alert bug.'),
    ]);
    const skillsText = plain(skills).replace(/\s+/g, ' ');
    for (const text of ['[skill] why (ctrl+o to expand)', 'Why do stock alerts use cursor paging?', 'parallel · 3 started',
      ...investigators.flatMap(run => [run.name, run.task]), synthesis.name, synthesis.task,
      'Cursor paging avoids duplicate alerts when stock changes between pages.',
      'Commit 7c4e2a1 adds the cursor; issue #42 records the duplicate-alert bug.']) {
      assert.ok(skillsText.includes(text), `Skills image is missing ${text}`);
    }

    const view = viewer.createPiRunView({ ui: nonInteractive, cwd: '/demo/shop-api', runName: worker.name, ownerName: owner, themeName: piTheme });
    let runView, runFooter;
    try {
      view.setState({ status: 'running', steerable: true, reachable: true, readOnlyReason: null });
      view.addEntries([
        { type: 'message', message: { role: 'user', content: 'Cover all stock levels.', timestamp: 1 } },
        { type: 'message', message: assistant('The low and zero cases pass.\nI’m checking ample stock next.') },
      ]);
      view.editor.setText('Check the threshold edge.');
      const rendered = view.render(39);
      runFooter = view.footerLines(39);
      runView = trimBottom(rendered.slice(0, -runFooter.length));
      runFooter = runFooter.slice(0, 1); // The next row contains model and thinking text.
      assert.match(plain(runView), /low and zero cases pass/);
    } finally { view.dispose(); }
    return {
      transcript: { rows: transcript, editor: composer(97), footer: usage(97) },
      subagents: { rows: subagents, widget: agentsFooter, editor: composer(97) },
      skills: { rows: skills },
      lead: { rows: frame(46, [userMessage('Add a low-stock endpoint.'), recalled(),
        reply('I’ll reuse the cursor helper.'),
        exec('npm test -- stock', '8 tests passed')]), editor: composer(46), footer: usage(46, true) },
      teammate: { rows: frame(39, [userMessage('Update the API guide.'), reply('I’ve added a low-stock example.')]), editor: composer(39) },
      viewer: { rows: runView, footer: runFooter },
      roamLocal: { rows: frame(43, [userMessage('Check the API examples.'), reply('The example now includes the threshold.')]), editor: composer(43) },
      roamRemote: { rows: frame(43, [userMessage('Run the stock tests.'),
        reply('All 8 stock tests pass.')]), editor: composer(43), footer: usage(43, true) },
    };
  } finally {
    unmount?.();
    await vite.close();
  }
}

const frames = await renderFrames();
const frameHtml = ({ rows, widget, editor, footer }) => rowsHtml('transcript-rows', rows) +
  (widget ? rowsHtml('agent-widget', widget) : '') + (editor ? rowsHtml('composer', editor) : '') +
  (footer ? rowsHtml('footer', footer) : '');

const space = { id: 'shop', name: 'shop-api' };
const shape = assignSpaceIdentities([space]).get(space.id).shape;
const iconFiles = { spider: 'tabs/spider.svg', bot: 'agents/bot.svg', back: 'agents/corner-up-left.svg',
  shape: `agents/space-${shape}.svg`, list: 'agents/list.svg', bell: 'agents/bell.svg' };
const icons = Object.fromEntries(await Promise.all(Object.entries(iconFiles).map(async ([name, path]) => [name, await readText(join(assets, path))])));
// Generic window controls and device outlines, in the same 24 px stroke grid.
const paths = {
  plus: 'M12 5v14M5 12h14', search: 'm21 21-4.4-4.4M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z', close: 'm6 6 12 12M6 18 18 6',
  down: 'm5 9 7 7 7-7', monitor: 'M3 4h18v13H3zM12 17v4M8 21h8', server: 'M3 4h18v7H3zM3 13h18v7H3zM7 7.5h.02M7 16.5h.02',
  split: 'M3 4h18v16H3zM12 4v16',
};
const icon = (name, extra = '') => `<span class="icon ${extra}" aria-hidden="true">${icons[name] ?? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`}</span>`;
const herdrChrome = `<div class="brand">Herdr</div><div class="tabs"><span class="tab">${icon('shape')}${space.name}</span>${icon('plus')}</div>`;
const session = (name, address, selected) => ({ name, address, selected });
const agent = (entry, child = false) => `<div class="agent-row ${entry.selected ? 'current' : ''} ${child ? 'child-row' : ''}">
  <span class="dot" style="--dot:${entry.selected ? '#82aaff' : color.idle}"></span>${icon(child ? 'bot' : 'spider')}<span>${escape(entry.name)}</span></div>`;
const sideTitle = (label, glyph) => `<div class="side-title"><h2>${label}</h2>${icon(glyph)}</div>`;
function sidebar(roaming) {
  const agents = [session(owner, 'pi-1', !roaming), session(teammate, roaming ? `${remote}/pi-2` : 'pi-2', roaming)];
  const list = roaming
    ? groupAgentsByMachine(agents, [], { labels: { kind: 'spider.kind' } }, [{ name: remote }], undefined, local).map(group =>
      `<div class="grouped"><div class="group">${icon('down', 'chevron')}${icon(group.machine ? 'server' : 'monitor')}${escape(group.label)}</div>${group.members.map(entry => agent(entry)).join('')}</div>`).join('')
    : agent(agents[0]) + agent({ name: worker.name }, true) + agent(agents[1]);
  return `<aside class="sidebar">${sideTitle('Spaces', 'plus')}<div class="space-row">${icon('shape')}${space.name}</div>
    ${sideTitle('Agents', 'list')}${list}<div class="side-footer">${icon('search')}${icon('bell')}</div></aside>`;
}
function pill(name, parent = false) {
  const paint = identityPill(name, color);
  return `<span class="pill ${parent ? 'parent-pill' : 'name-pill'}" style="background:${paint.background};color:${paint.text}">${parent ? icon('back') : ''}${escape(name)}</span>`;
}
function pane(name, frame, { focused = false, machine = local, parent } = {}) {
  return `<section class="pane ${focused ? 'focused' : ''}"><div class="pane-header">
    ${icon(parent ? 'bot' : 'spider')}${pill(name)}<span class="pill machine-pill">${machine}</span>
    ${parent ? pill(parent, true) : `<span class="cwd">${cwd}</span>`}
    <span class="pane-controls">${icon('split')}${icon('close')}</span></div>
    <div class="pane-body terminal">${frameHtml(frame)}</div></section>`;
}
function picker() {
  const machines = [
    { key: local, alias: null, label: local, state: 'connected', coreId: 'demo-local' },
    { key: remote, alias: remote, label: remote, state: 'connected', coreId: 'demo-remote' },
  ];
  const selected = selectMachine(machines, '', remote);
  return `<div class="picker" role="dialog" aria-label="Choose machine"><div class="picker-head">Choose machine<kbd>Esc</kbd></div>
    <div class="picker-filter">Filter machines</div>${machines.map(row => `<div class="picker-row${row.key === selected ? ' selected' : ''}">
    <span>${row.alias ?? 'This computer'}</span><small>Connected</small></div>`).join('')}</div>`;
}
const herdr = template(windowTemplate, {
  kind: 'herdr', chrome: herdrChrome, workspace: `<div class="workspace">${sidebar(false)}<div class="panes">
  ${pane(owner, frames.lead, { focused: true })}${pane(worker.name, frames.viewer, { parent: owner })}${pane(teammate, frames.teammate)}
  </div></div>`,
});
const roaming = template(windowTemplate, {
  kind: 'herdr roaming', chrome: herdrChrome, workspace: `<div class="workspace">${sidebar(true)}<div class="panes">
  ${pane(owner, frames.roamLocal)}${pane(teammate, frames.roamRemote, { machine: remote, focused: true })}</div></div>${picker()}`,
});
const piWindow = (frame, name) => template(windowTemplate, {
  kind: 'pi', chrome: `<div class="controls" aria-hidden="true"><i></i><i></i><i></i></div><span>pi · ${name} · shop-api</span>`,
  workspace: `<div class="terminal terminal-frame">${frameHtml(frame)}</div>`,
});
const webs = {
  orbit: `<svg viewBox="0 0 1280 360" fill="none" aria-hidden="true"><g transform="translate(1110 180)" stroke="#343438">
    <path d="M-440 0H280M0-280V280M-290-290 290 290M-290 290 290-290"/>
    ${[68, 115, 168, 231, 303, 390].map(r => { const d = (r * Math.SQRT1_2).toFixed(2); return `<path d="M0 ${-r} ${d} -${d} ${r} 0 ${d} ${d} 0 ${r} -${d} ${d} ${-r} 0 -${d} -${d}Z"/>`; }).join('')}
    </g><circle cx="991.2" cy="61.2" r="3" fill="#82aaff"/></svg>`,
  filament: `<svg viewBox="0 0 1280 360" fill="none" aria-hidden="true"><g stroke="#363639">
    <path d="M0 217h256l60-37h66M898 180h66l60 37h256M0 186h212l56-32h77M935 154h77l56 32h212M0 250h288l61-36h40M891 214h40l61 36h288"/>
    </g><circle cx="256" cy="217" r="3" fill="#82aaff"/><circle cx="1024" cy="217" r="3" fill="#82aaff"/></svg>`,
};
const banners = Object.fromEntries(directions.map(direction => [direction, template(bannerTemplate, {
  direction, mark, web: webs[direction], tagline: escape(values.tagline.trim()),
})]));

const terminalHeight = frame => 38 + 2 + 30 + (frame.editor ? 7 : 0) +
  19 * (frame.rows.length + (frame.widget?.length ?? 0) + (frame.editor?.length ?? 0) + (frame.footer?.length ?? 0));
const captures = [
  ['herdr', herdr, 1056, 540, 'Herdr workspace with two pi sessions and a subagent viewer'],
  ['roaming', roaming, 1056, 440, 'Herdr agents grouped by machine, a remote pane, and the machine picker'],
  ['transcript', piWindow(frames.transcript, owner), 984, terminalHeight(frames.transcript), 'Pi transcript with memory search results, a completed subagent, and shell output'],
  ['subagents', piWindow(frames.subagents, owner), 984, terminalHeight(frames.subagents), 'Pi transcript and agents footer with running, completed, and failed subagents'],
  ['skills', piWindow(frames.skills, owner), 984, terminalHeight(frames.skills), 'Pi skill invocation with parallel investigators, a synthesizer, and a cited answer'],
];
assert.ok(terminalHeight(frames.skills) <= terminalHeight(frames.transcript),
  `Skills image exceeds transcript height (${terminalHeight(frames.skills)} > ${terminalHeight(frames.transcript)}):\n${plain(frames.skills.rows)}`);
const context = await chromium.launchPersistentContext(join(work, 'edge'), {
  channel: 'msedge', headless: true, deviceScaleFactor: 2, reducedMotion: 'reduce',
  // Use software rasterization to avoid differences between GPU compositor runs.
  args: ['--use-mock-keychain', '--password-store=basic', '--no-first-run', '--disable-sync',
    '--disable-gpu', '--disable-gpu-compositing', '--force-color-profile=srgb'],
});
try {
  await context.route('**/*', route => route.abort()); // Capture is entirely offline.
  const page = context.pages()[0] ?? await context.newPage();
  async function capture(title, html, width, height, file, style, save = true) {
    await page.setViewportSize({ width, height });
    await page.setContent(doc(title, html, style));
    if (title === 'roaming') {
      assert.deepEqual(await page.locator('.group').allTextContents(), [local, remote]);
    }
    await page.evaluate(() => document.fonts.ready);
    const loadedFonts = await page.evaluate(() => [...document.fonts].filter(font => font.status === 'loaded').map(font => font.family));
    if (title.startsWith('Banner:')) {
      assert.ok(loadedFonts.includes('README Display'), 'Bebas Neue did not load');
      assert.ok(loadedFonts.includes('README Mono'), 'CaskaydiaCove did not load');
      assert.equal(await page.locator('.wordmark h1').innerText(), 'SPIDER');
      assert.match(await page.locator('.wordmark h1').evaluate(el => getComputedStyle(el).fontFamily), /README Display/);
      assert.match(await page.locator('.lockup p').evaluate(el => getComputedStyle(el).fontFamily), /README Mono/);
      assert.equal(await page.locator('.banner').evaluate(el => getComputedStyle(el).borderRadius), '0px');
    } else {
      assert.ok(loadedFonts.includes('README Sans'), 'Google Sans Flex did not load');
      if (html.includes('terminal')) assert.ok(loadedFonts.includes('README Mono'), 'CaskaydiaCove did not load');
      if (html.includes('window pi')) {
        assert.equal(await page.locator('.window').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(16, 16, 18)');
      }
    }
    const text = await page.locator('main').innerText();
    assert.doesNotMatch(text, /\b(?:AIC|credits?|budget|no-model|no model yet|gpt|claude|gemini|llama|mistral)\b|\$\d|\/(?:Users|home)\//i);
    const clipped = await page.locator('.row, .pane-body, .window, .lockup').evaluateAll(elements => elements
      .filter(el => el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)
      .map(el => [el.className, el.textContent.trim().slice(0, 100), el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight]));
    assert.deepEqual(clipped, [], `${title} has clipped content`);
    const png = await page.screenshot({ omitBackground: true, animations: 'disabled' });
    assert.equal(png.readUInt32BE(16), width * 2);
    assert.equal(png.readUInt32BE(20), height * 2);
    assert.ok(file.startsWith(review + '/') || png.length < 600_000, `${file} exceeds 600 KB`);
    if (save) {
      await writeFile(file, png);
      console.log(`${file}: ${width * 2}×${height * 2}, ${png.length} bytes`);
    }
    return png;
  }
  // A rounded clip changes SVG antialiasing across the whole banner in Chromium.
  // Keep the original interior and use the square render only for the four corners.
  async function squareBanner(square) {
    const roundedClip = await page.addStyleTag({ content: '.banner { border-radius: 22px; }' });
    const rounded = await page.screenshot({ omitBackground: true, animations: 'disabled' });
    await roundedClip.evaluate(style => style.remove());
    const data = await page.evaluate(async ({ square, rounded }) => {
      const image = async data => {
        const img = new Image();
        img.src = `data:image/png;base64,${data}`;
        await img.decode();
        return img;
      };
      const [squareImage, roundedImage] = await Promise.all([image(square), image(rounded)]);
      const canvas = document.createElement('canvas');
      canvas.width = squareImage.width;
      canvas.height = squareImage.height;
      const context = canvas.getContext('2d');
      context.drawImage(roundedImage, 0, 0);
      const corner = 48; // 22 CSS pixels plus the border, at 2x scale.
      for (const x of [0, canvas.width - corner]) for (const y of [0, canvas.height - corner]) {
        context.drawImage(squareImage, x, y, corner, corner, x, y, corner, corner);
      }
      return canvas.toDataURL('image/png').split(',')[1];
    }, { square: square.toString('base64'), rounded: rounded.toString('base64') });
    return Buffer.from(data, 'base64');
  }
  const sheet = [];
  for (const direction of directions) {
    const file = join(review, `readme-banner-${direction}.png`);
    const square = await capture(`Banner: ${direction}`, banners[direction], 1280, 360, file, undefined, false);
    const png = await squareBanner(square);
    await writeFile(file, png);
    console.log(`${file}: 2560×720, ${png.length} bytes`);
    if (direction === values.banner) {
      assert.ok(png.length < 600_000, 'banner.png exceeds 600 KB');
      await writeFile(join(output, 'banner.png'), png);
      sheet.push(['banner', `SPIDER. ${values.tagline.trim()}`, png]);
    }
  }
  for (const [name, html, w, h, alt] of values['banner-only'] ? [] : captures) {
    const png = await capture(name, html, w, h, join(output, `${name}.png`));
    sheet.push([name, alt, png]);
  }
  const sheetStyle = `<style>html{background:#0d1117;color:#e6edf3;font:14px/1.5 system-ui}body{margin:0;padding:24px}
    main{max-width:896px;margin:auto}h1{font-size:20px;margin:0 0 20px}figure{margin:0 0 30px}
    figcaption{color:#9198a1;margin-bottom:8px}img{width:100%;height:auto;display:block}</style>`;
  const sheetBody = `<main><h1>README visuals</h1>${sheet.map(([name, alt, png]) => `<figure>
    <figcaption>${name}.png</figcaption><img alt="${escape(alt)}" src="data:image/png;base64,${png.toString('base64')}"></figure>`).join('')}</main>`;
  const sheetTitle = 'README visuals';
  await writeFile(join(review, 'readme-visuals.html'), doc(sheetTitle, sheetBody, sheetStyle));
  await page.setViewportSize({ width: 944, height: 900 });
  await page.setContent(doc(sheetTitle, sheetBody, sheetStyle));
  await page.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
  await page.screenshot({ path: join(review, 'readme-visuals-sheet.png'), fullPage: true });
} finally { await context.close(); }
