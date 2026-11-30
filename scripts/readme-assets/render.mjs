// With the repo dependencies, Edge, and CaskaydiaCove Nerd Font installed:
//   node scripts/readme-assets/render.mjs --display-font=<BebasNeue.woff2>
// Add --banner-only to leave the other screenshots untouched.
// Use --banner=filament for the centered variant, --tagline='…' to change the
// copy, or --terminal-font=<ttf> if CaskaydiaCove lives outside ~/Library/Fonts.
// Use --sheet-dir=<scratch-dir> to put both variants and the contact sheet there.
// Use --demo-local=<name> to set the local machine's demo label.
import assert from 'node:assert/strict';
import { access, copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { groupAgentsByMachine } from '../../packages/herdr/assets/agents/grouping.js';
import { SPACE_SLOT, SPACE_ROW, SPACES_TOP, SPACES_BOTTOM } from '../../packages/herdr/assets/spaces/sidebar.js';
import { panelSessionState, projectSpaceNotifications, relativeAge } from '../../packages/herdr/assets/mods/spider/data.js';
import { createUiModules } from '../../packages/herdr/src/__tests__/strict-mod-api.mjs';
import { assignSpaceIdentities, identityPill } from '../../packages/herdr/assets/shared/look.js';
import { italicName } from '../../packages/herdr/assets/shared/italic.js';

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
  manifest: { type: 'string' },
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
const manifest = resolve(values.manifest ?? join(review, 'readme-pngs.json'));
assert.ok(manifest.includes('/.spider/scratch/'), 'Put the PNG manifest under .spider/scratch/');
await Promise.all([scratch, review, output].map(path => mkdir(path, { recursive: true })));
const work = await mkdtemp(join(review, 'readme-render-'));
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
const [css, bannerTemplate, windowTemplate, mark, herdrTheme, look, mono, display] = await Promise.all([
  readText(join(src, 'assets.css')), readText(join(src, 'banner.html')), readText(join(src, 'window.html')),
  readText(join(docs, 'spider-mark-dark.svg')), readJson(join(assets, 'themes/spider-glass.json')),
  readJson(join(assets, 'look/layout-edits.json')),
  font(values['terminal-font'] ?? join(process.env.HOME, 'Library/Fonts/CaskaydiaCoveNerdFont-Regular.ttf')),
  readFile(values['display-font']).then(bytes => `url(data:font/woff2;base64,${bytes.toString('base64')}) format('woff2')`),
]);
const color = { ...herdrTheme.colors, ...Object.fromEntries(herdrTheme.ansi.map((value, i) => [`ansi${i}`, value])) };
const gradient = look.spacesA['0.1.18'].root.background;
const vars = {
  ...herdrTheme.colors, accent: '#82aaff', 'pane-border': look.pane.border.color, 'pane-gap': `${look.pane.gap}px`,
  'pane-radius': `${look.pane.radius}px`, 'pane-bg': look.spacesA['0.1.18'].paneBackground,
  sidebar: look.blur.sidebar, 'workspace-gradient': `linear-gradient(${gradient.angle}deg, ${gradient.gradient.join(', ')})`,
};
const styles = `<style>@font-face{font-family:"README Mono";src:${mono}}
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

async function hasScene(name, paths) {
  for (const path of paths) {
    try { await access(join(root, path)); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (!values['banner-only']) console.log(`Skip ${name}: ${path} is not in this checkout.`);
      return false;
    }
  }
  return true;
}
const agentTablePath = 'packages/ui/src/agents/agents-table.ts';
const hasAgentTable = await hasScene('agent dock and table', [agentTablePath]);
const runViewPath = 'packages/host/src/run-view/overlay.ts';
const hasRunView = await hasScene('full-screen run view', [runViewPath, agentTablePath]);
const moveModPaths = ['shared/move-progress.js', 'agents/move-rows.js', 'toast/move-progress.js'];
const hasMove = await hasScene('move progress', moveModPaths.map(path => `packages/herdr/assets/${path}`));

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

async function renderFrames(paneColumns = { herdr: [46, 39], roaming: [43, 43] }) {
  const vite = await createServer({ root, cacheDir: join(work, 'vite'), configFile: false,
    server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  const load = path => vite.ssrLoadModule(`/${path}`);
  let unmount;
  try {
    const [cards, bands, editor, footer, viewer, agentFooter, agentStore, agentTheme, decisionUI, statusUI, introUI, tableUI] = await Promise.all([
      load('packages/host/src/render-result.ts'), load('packages/host/src/input-band/transcript.ts'),
      load('packages/host/src/input-band/editor.ts'), load('packages/host/src/usage/footer.ts'),
      load('packages/herdr/src/viewers/pi-app.ts'), load('packages/ui/src/agents/footer.ts'),
      load('packages/ui/src/agents/store.ts'), load('packages/host/src/agents/theme-adapter.ts'),
      load('packages/ui/src/decisions/decision-screen.ts'), load('packages/ui/src/decisions/status-screen.ts'),
      load('packages/ui/src/components/intro-header.ts'), hasAgentTable ? load(agentTablePath) : null,
    ]);
    unmount = bands.installTranscriptBands({ ...pi, ...tui }, {
      inputBand: true, theme: () => theme, iconStyle: () => 'nerd', live: {}, timestamp: () => undefined,
    });
    const tool = (id, args, details, partialText) => {
      const opts = { args, expanded: false, iconStyle: 'nerd', state: {} };
      const component = new pi.ToolExecutionComponent('spider', id, args, { outputPad: 1 }, {
        renderCall: () => cards.renderSpiderCall(args, theme, opts),
        renderResult: (result, renderOptions) => cards.renderSpiderResult(result, renderOptions, theme, opts),
      }, nonInteractive, cwd);
      component.updateResult({ content: partialText === undefined ? [] : [{ type: 'text', text: partialText }], details, isError: false },
        partialText !== undefined);
      return component;
    };
    const recalled = () => tool('recall', { action: 'recall', query: 'paging' }, [
      { category: 'convention', content: 'Use cursor paging.' },
    ]);
    const search = () => tool('search', { action: 'search', query: 'paging' }, [
      { kind: 'memory', title: 'convention', source: 'repo', snippet: 'Use cursor paging. Keep the existing cursor helper.' },
      { kind: 'memory', title: 'insight', source: 'repo', snippet: 'Paging stays stable when stock changes.' },
    ]);
    const demoAgents = [scout, worker, reviewer].map(agent => hasAgentTable ? { ...agent, status: 'running' } : agent);
    const run = () => tool('run', runArgs, { runs: demoAgents });
    const exec = (command, stdout) => tool('exec', { action: 'exec', code: command }, { stdout, stderr: '', exitCode: 0, outcome: 'exited' });
    const execRunning = command => tool('exec', { action: 'exec', code: command }, undefined, '');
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
        // Keep the pane footer's visible statistics unchanged at the wider width.
        totals: { input: 4100, output: 920, cacheRead: inPane ? 0 : 7600, cacheWrite: 0, aic: 0, unpricedEntries: 1, latestCacheHitRate: null },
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
    const intro = new introUI.StartupHeader(theme, {
      iconStyle: 'nerd', version: '1.2.0', cwd, branch: 'stock-alerts',
      session: { compactions: 0, turns: 2, ageMs: 180_000, todos: 2 },
      resources: { context: 1, skills: 12, extensions: 4, prompts: 2, promptTokens: 1400 },
    }, { requestRender() {}, openResources() {}, reducedMotion: true });
    intro.showUpdateNotice({ kind: 'packages', names: ['spider'] });
    const transcript = frame(97, [
      intro, new tui.Spacer(1), userMessage('Add a low-stock endpoint. Keep the existing paging rules.'),
      search(), done(),
      exec('npm test -- stock', '8 tests passed'),
    ]);
    intro.dispose();
    assert.match(plain(transcript), /1 package update: spider · pi update --extensions/);
    assert.match(plain(transcript), /Use cursor paging/);
    assert.match(plain(transcript), /2 results/);
    assert.match(plain(transcript), /convention/);
    assert.match(plain(transcript), /insight/);
    assert.match(plain(transcript), /route map/);
    assert.match(plain(transcript), /8 tests passed/);
    const execTitle = transcript.find(row => tui.stripTerminalSequences(row).includes(' exec'));
    assert.match(ansiRow(execTitle ?? ''), /background:rgb\(80,250,123\)/, 'The exec success pill must be green');
    const subagents = frame(97, [
      userMessage('Split the stock endpoint work and start the checks in parallel.'),
      reply(hasAgentTable ? 'The route map, stock tests, and response check are running in parallel.'
        : 'The route map is done. Tests are running; the review could not read the API guide.'),
      run(),
    ]);
    assert.match(plain(subagents), /parallel · 3 started/);
    assert.ok(demoAgents.every(agent => plain(subagents).includes(agent.name)));
    const now = () => 30_000;
    const runs = demoAgents.map((run, i) => ({
      id: `demo-${i}`, session_id: owner, ...run, started_at: 1_000,
      ended_at: run.status === 'running' ? null : 28_000, step_count: 3 + i, token_count: 0,
      thinking: 'low',
    }));
    const makeStore = rows => new agentStore.AgentStore({
      listActive: () => rows, getRun: id => rows.find(run => run.id === id), subscribe: () => () => {},
    }, now);
    const terminalTheme = agentTheme.piTheme(theme, 'nerd');
    const store = makeStore(runs);
    store.start();
    const agentsFooter = new agentFooter.AgentFooter(store, terminalTheme, { now }).render(97);
    const agentsTable = tableUI && new tableUI.AgentsTable(store, {
      theme: terminalTheme, now, height: () => 13, requestRender() {}, drill() {}, close() {},
    }).render(116);
    store.stop();
    let singleDock;
    if (agentsTable) {
      assert.equal(agentsFooter.length, 1);
      assert.match(plain(agentsFooter), /1 reviewer.*1 worker.*1 other/);
      assert.ok(demoAgents.every(agent => !plain(agentsFooter).includes(agent.name)));
      const table = plain(agentsTable);
      assert.match(table, /role\s+name\s+turns\s+time\s+thinking\s+task/i);
      assert.doesNotMatch(table, /\b(?:model|aic)\b/i);
      assert.ok(demoAgents.every(agent => table.includes(agent.name)));
      const single = makeStore(runs.filter(run => run.name === worker.name));
      single.start();
      singleDock = new agentFooter.AgentFooter(single, terminalTheme, { now }).render(paneColumns.herdr[0]);
      single.stop();
      assert.match(plain(singleDock), /stock limits.*29s/);
    } else {
      assert.ok(demoAgents.every(agent => plain(agentsFooter).includes(agent.name)));
    }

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
      const rendered = view.render(paneColumns.herdr[1]);
      runFooter = view.footerLines(paneColumns.herdr[1]);
      runView = trimBottom(rendered.slice(0, -runFooter.length));
      runFooter = runFooter.slice(0, 1); // The next row contains model and thinking text.
      assert.match(plain(runView), /low and zero cases pass/);
    } finally { view.dispose(); }

    let fullRun;
    if (hasRunView) {
      const [{ createRunViewOverlay }, { RUN_VIEW_PROTOCOL }] = await Promise.all([
        load(runViewPath), load('packages/herdr/src/contracts.ts'),
      ]);
      const columns = 97, rows = 22;
      const runId = 'demo-run';
      const sessionFile = join(work, 'stock-limits.jsonl');
      await writeFile(sessionFile, [
        { type: 'session', cwd: '/demo/shop-api' },
        { type: 'message', message: { role: 'user', content: worker.task, timestamp: 1 } },
        { type: 'message', message: { ...assistant('The low and zero cases pass. I am checking ample stock next.'),
          provider: 'example', model: 'demo-model', usage: { input: 10_400, output: 736, cacheRead: 0, cacheWrite: 0, totalTokens: 11_136,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
      ].map(entry => JSON.stringify(entry)).join('\n') + '\n');
      const keys = KeybindingsManager.create(piDir);
      const screen = createRunViewOverlay({
        tui: { ...nonInteractive, terminal: { columns, rows } }, theme, keys, components: { ...pi, ...tui },
        runId, cwd: '/demo/shop-api', ownerName: owner, now, iconStyle: 'nerd', back() {}, kill() {},
        readRun: () => ({ runId, name: worker.name, agent: worker.agent, task: worker.task, status: 'running', startedAt: 1_000, stepCount: 4 }),
        message: async () => ({ accepted: true, delivered: true, queued: false, delivery: 'delivered' }),
        source: { subscribe(_id, _cursor, emit) {
          emit({ kind: 'snapshot', runId, cursor: 'demo', data: {
            run: { id: runId, ownerSessionId: 'shop-session', name: worker.name, status: 'running', childMode: 'rpc',
              canSteer: true, startedAt: 1_000, finishedAt: null, viewer: null, result: null },
            view: { protocol: RUN_VIEW_PROTOCOL, sessionFile, model: 'example/demo-model', contextWindow: 128_000, thinking: 'off', working: false },
          } });
          return () => {};
        }, dispose() {} },
      });
      try {
        screen.focused = true;
        screen.handleInput('Check the threshold edge.');
        fullRun = screen.render(columns).map(row => {
          const text = tui.stripTerminalSequences(row);
          const model = /\s+demo-model · off\s*$/.exec(text);
          return model ? tui.sliceByColumn(row, 0, tui.visibleWidth(text.slice(0, model.index)), true) : row;
        });
        assert.equal(fullRun.length, rows);
        const rendered = plain(fullRun);
        assert.match(rendered, /8\.7%\/128k/, 'Run view must show known context usage');
        assert.match(tui.stripTerminalSequences(fullRun[1]).trim(), /^Run demo-run$/, 'Run view header must not show token counts or cost');
        assert.doesNotMatch(rendered, /\b(?:aic|credits?|budget|demo-model)\b|\$/i, 'Run view must not show costs, credits, or the demo model');
        for (const text of [worker.name, 'The low and zero cases pass.', 'Check the threshold edge.', 'Esc clear draft', 'Alt+X stop']) {
          assert.ok(rendered.includes(text), `Run view is missing ${text}`);
        }
      } finally { screen.dispose(); }
    }
    // The Decisions and Status images use the actual in-process screen renderers.
    const decisions = [
      { id: 'D1', title: 'Cache strategy', why: 'Stock reads are slow during inventory refresh. The cache policy determines how fresh the displayed counts stay.',
        question: 'Which cache policy should the stock API use?', revision: 1, seenRevision: 1, multiSelect: false,
        options: [{ label: 'Write-through', effect: 'Refresh counts on each write. Reads stay current, but writes do more work.' },
          { label: 'Short TTL', effect: 'Let counts expire after 30 seconds. Writes stay fast, but counts can lag.' }],
        recommended: { label: 'Write-through', reason: 'Stock counts need to stay current during checkout.' } },
      { id: 'D2', title: 'Release timing', why: 'The stock update needs a release window.', question: 'When should we release?',
        revision: 2, seenRevision: 1, multiSelect: false, options: [{ label: 'Today', effect: 'Release after the checks pass.' }] },
    ];
    const nowStatus = 72 * 60_000;
    const reports = [
      { sessionId: owner, sessionName: owner, createdAt: nowStatus - 12 * 60_000,
        report: { headline: 'Stock API changes are underway; release is on hold.', done: ['Profiled the endpoint.'],
          now: ['Check the release path.', 'Compare cache reads.'], next: ['Finish stock alerts.'], risks: ['Counts may be stale.'] } },
      { sessionId: 'alerts', sessionName: 'stock alerts', createdAt: nowStatus - 13 * 60_000,
        report: { headline: 'The alert tests are ready.', done: [], now: ['Review alert coverage.'], next: ['Send the draft.'] } },
    ];
    const screenPorts = { theme: agentTheme.piTheme(theme, 'nerd'), projectPath: cwd, sessionName: owner,
      close() {}, requestRender() {} };
    const decisionScreen = new decisionUI.DecisionScreen({ ...screenPorts, height: () => 28, shortcutHint: 'Option+Shift+D',
      readOpen: () => decisions, markSeen() {}, submit() {}, takeWithdrawal() {}, drafts: new Map(),
      renderMarkdown: (text, width) => decisionUI.renderDecisionPreview(text, width, markdown) });
    const statusScreen = new statusUI.StatusScreen({ ...screenPorts, height: () => 38, shortcutHint: 'Option+Shift+S',
      currentSessionId: owner, readStatus: () => reports, readOpen: () => decisions, openDecision() {}, now: () => nowStatus });
    const decisionsRows = { decisions: decisionScreen.render(120), status: statusScreen.render(120) };
    decisionScreen.dispose(); statusScreen.dispose();
    assert.match(plain(decisionsRows.decisions), /Decisions · 2 open/);
    assert.match(plain(decisionsRows.status), /Waiting on you/);
    const lead = frame(paneColumns.herdr[0], [userMessage('Add a low-stock endpoint.'), recalled(),
      reply('I’ll reuse the cursor helper.'), execRunning('npm test -- stock')]);
    assert.match(plain(lead), /running…/);
    assert.doesNotMatch(plain(lead), /exit 0/);
    return {
      decisionsRows,
      transcript: { rows: transcript, editor: composer(97), footer: usage(97) },
      subagents: { rows: subagents, widget: agentsFooter, editor: composer(97) },
      agentsTable: agentsTable && { rows: agentsTable },
      fullRun: fullRun && { rows: fullRun },
      skills: { rows: skills },
      lead: { rows: lead, widget: singleDock, editor: composer(paneColumns.herdr[0]), footer: usage(paneColumns.herdr[0], true) },
      teammate: { rows: frame(39, [userMessage('Update the API guide.'), reply('I’ve added a low-stock example.')]), editor: composer(39) },
      viewer: { rows: runView, footer: runFooter },
      roamLocal: { rows: frame(paneColumns.roaming[0], [userMessage('Check the API examples.'), reply('The example now includes the threshold.')]), editor: composer(paneColumns.roaming[0]) },
      roamRemote: { rows: frame(paneColumns.roaming[1], [userMessage('Run the stock tests.'),
        reply('All 8 stock tests pass.')]), editor: composer(paneColumns.roaming[1]), footer: usage(paneColumns.roaming[1], true) },
    };
  } finally {
    unmount?.();
    await vite.close();
  }
}

let frames = await renderFrames();
const frameHtml = ({ rows, widget, editor, footer }) => rowsHtml('transcript-rows', rows) +
  (widget ? rowsHtml('agent-widget', widget) : '') + (editor ? rowsHtml('composer', editor) : '') +
  (footer ? rowsHtml('footer', footer) : '');

// Project the real Herdr mod render trees to HTML. Geometry comes from the same
// layout and mod constants used by the app; the transcript rows above are Pi's.
const source = path => readText(join(assets, path));
const [tabsSource, railSource, machineSource, menuSource, actionsSource, panelSource, patches] = await Promise.all([
  source('tabs/autohide.js'), source('mods/spider-rail/main.js'), source('pane/machine.js'),
  source('agent-machine/main.js'), source('agent-machine/roam-actions.js'), source('mods/spider/main.js'),
  readJson(join(assets, 'look/patches.json')),
]);
const number = (text, name) => {
  const match = new RegExp(`\\b${name} = ([0-9]+)\\b`).exec(text);
  assert.ok(match, `Missing mod constant ${name}`);
  return Number(match[1]);
};
const geometry = { tabs: number(tabsSource, 'TAB_BAR_HEIGHT'), rail: number(railSource, 'RAIL_WIDTH'),
  railCell: number(railSource, 'CELL_HEIGHT'), railIcon: number(railSource, 'ICON_SIZE'), railCount: number(railSource, 'COUNT_SIZE'),
  panel: look.dock.size.px, panelPadding: look.dock.padding, spaceSlot: SPACE_SLOT, spaceRow: SPACE_ROW,
  spacesTop: SPACES_TOP, spacesBottom: SPACES_BOTTOM };
assert.equal(geometry.tabs, look.tabs.fullPx);
assert.equal(look.pane.radius, 0);
const sessionPatch = patches.mods.pane.find(patch => patch.id === 'spider-header-name').replacement;
const sessionShape = sessionPatch.match(/\.px\((\d+)\)\.h\((\d+)\).*?\.rounded\((\d+)\)/s).slice(1).map(Number);
assert.equal(sessionShape[2], 0);
const moonPatch = patches.mods.agents.find(patch => patch.id === 'moon-working').replacement;
const moonFrames = JSON.parse(`[${moonPatch.match(/\.frames\(\[([^\]]+)\]/)[1]}]`);
assert.equal(moonFrames.length, 14);
const geometryStyle = `<style>:root{${Object.entries(geometry).map(([name, value]) => `--geo-${name}:${value}px`).join(';')};
  --session-padding:${sessionShape[0]}px;--session-height:${sessionShape[1]}px}</style>`;

const space = { id: 'shop', name: 'shop-api', tabs: [{ id: 'work' }] };
const shape = assignSpaceIdentities([space]).get(space.id).shape;
const iconFiles = { spider: 'tabs/spider.svg', bot: 'agents/bot.svg', back: 'agents/corner-up-left.svg',
  shape: `agents/space-${shape}.svg`, list: 'agents/list.svg', search: 'sharp/search.svg',
  sidebar: 'sharp/sidebar.svg', settings: 'sharp/settings.svg', brand: 'look/brand/spider-mark.svg', wordmark: 'look/brand/spider-wordmark.svg',
  files: 'mods/spider-rail/icons/folder_open.svg', changes: 'mods/spider-rail/icons/compare_arrows.svg',
  sessions: 'mods/spider-rail/icons/terminal.svg', bell: 'mods/spider-rail/icons/notifications.svg',
  decisions: 'mods/spider-rail/icons/balance.svg', status: 'mods/spider-rail/icons/route.svg', dismiss: 'sharp/x.svg' };
const icons = Object.fromEntries(await Promise.all(Object.entries(iconFiles).map(async ([name, path]) => [name, await source(path)])));
const paths = { plus: 'M12 5v14M5 12h14', close: 'm6 6 12 12M6 18 18 6',
  down: 'm5 9 7 7 7-7', monitor: 'M3 4h18v13H3zM12 17v4M8 21h8', server: 'M3 4h18v7H3zM3 13h18v7H3zM7 7.5h.02M7 16.5h.02',
  split: 'M3 4h18v16H3zM12 4v16' };
const icon = (name, extra = '') => `<span class="icon ${extra}" aria-hidden="true">${icons[name] ?? `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`}</span>`;

// Translate the native mod tree rather than reproducing its menu or notice rows.
const ui = createUiModules(), { div, View } = ui['gpui-kit'];
const flex = (factory, direction) => () => Object.assign(factory(), { htmlDirection: direction });
const v_flex = flex(ui['gpui-base'].v_flex, 'column'), h_flex = flex(ui['gpui-base'].h_flex, 'row');
const svg = path => Object.assign(div(), { svgPath: path });
const image = svg;
const iconByPath = { ...Object.fromEntries(Object.entries(iconFiles).map(([name, path]) => [path, name])),
  'mods/workspace-chrome/settings.svg': 'settings', 'mods/workspace-chrome/search.svg': 'search',
  'mods/workspace-chrome/sidebar.svg': 'sidebar', 'mods/spider-chrome/spider-mark.svg': 'brand',
  'mods/spider-chrome/spider-wordmark.svg': 'wordmark', 'mods/spider-chrome/x.svg': 'dismiss' };
assert.ok(icons.brand.includes(mark.match(/<path[^>]*\/>/)[0]), 'The sidebar tile must use the documented spider mark');
function modHtml(node) {
  if (typeof node === 'string') return escape(node);
  const s = node.styles;
  const css = [];
  const lengths = { w: 'width', h: 'height', size: 'width', max_w: 'max-width', min_w: 'min-width', min_h: 'min-height',
    gap: 'gap', text_size: 'font-size', rounded: 'border-radius', p: 'padding', pl: 'padding-left', pr: 'padding-right', mt: 'margin-top',
    pb: 'padding-bottom', mr: 'margin-right', border_b: 'border-bottom-width', border_t: 'border-top-width' };
  for (const [key, property] of Object.entries(lengths)) if (s[key]) css.push(`${property}:${s[key][0]}px`);
  if (s.size) css.push(`height:${s.size[0]}px`);
  for (const [key, property] of [['bg', 'background'], ['text_color', 'color'], ['border_color', 'border-color']]) if (s[key]) css.push(`${property}:${s[key][0]}`);
  if (s.border_b) css.push('border-bottom-style:solid');
  if (s.border_t) css.push('border-top-style:solid');
  if (s.border_1) css.push('border:1px solid', `border-color:${s.border_color?.[0] ?? 'currentColor'}`);
  if (s.font_family?.[0] === 'CaskaydiaCove Nerd Font') css.push('font-family:"README Mono",monospace');
  if (s.px) css.push(`padding-inline:${s.px[0]}px`);
  if (s.py) css.push(`padding-block:${s.py[0]}px`);
  if (s.w_full || s.size_full) css.push('width:100%');
  if (s.max_w_full) css.push('max-width:100%');
  if (s.max_w_1_2) css.push('max-width:50%');
  if (s.h_full || s.size_full) css.push('height:100%');
  if (node.htmlDirection || s.flex || s.flex_col) css.push('display:flex', `flex-direction:${node.htmlDirection ?? (s.flex_col ? 'column' : 'row')}`);
  if (s.items_center) css.push('align-items:center');
  if (s.justify_center) css.push('justify-content:center');
  if (s.items_start) css.push('align-items:flex-start');
  if (s.flex_1) css.push('flex:1');
  if (s.flex_none) css.push('flex:none');
  if (s.flex_shrink_0) css.push('flex-shrink:0');
  if (s.overflow_hidden) css.push('overflow:hidden');
  if (s.truncate) css.push('overflow:hidden', 'text-overflow:ellipsis', 'white-space:nowrap');
  if (s.font_semibold) css.push('font-weight:600');
  if (s.overflow_y_scroll || s.overflow_y_scrollbar) css.push('overflow-y:auto');
  const svgMarkup = node.svgPath ? icons[iconByPath[node.svgPath]] : '';
  if (node.svgPath) assert.ok(svgMarkup, `Unknown mod icon ${node.svgPath}`);
  const attrs = [['data-mod-id', s.id], ['title', s.tooltip], ['aria-label', s.accessibility_label], ['role', s.role]]
    .map(([name, arg]) => typeof arg?.[0] === 'string' ? ` ${name}="${escape(arg[0])}"` : '').join('');
  const classes = node.svgPath ? ` class="mod-svg${iconByPath[node.svgPath] === 'brand' ? ' brand-mark' : ''}"` : '';
  return `<div${attrs}${classes} style="${escape(css.join(';'))}">${svgMarkup ?? ''}${node.richHtml ?? node.items.map(modHtml).join('')}</div>`;
}
const chromePatch = patches.mods['workspace-chrome'].find(patch => patch.id === 'square-sidebar-chrome').replacement;
const chromeClass = new Function('View', 'div', 'svg', 'image', 'h_flex', 'v_flex', 'theme', 'narrow', 'props', 'updates', 'run', 'toggleSidebar',
  `${chromePatch.replace('export default class WorkspaceChrome', 'class WorkspaceChrome')};return WorkspaceChrome;`);
function workspaceChrome(footer) {
  const Chrome = chromeClass(View, div, svg, image, h_flex, v_flex, () => fixtureTheme, () => false, () => ({ footer }),
    () => ({ app: { ready: false } }), () => {}, () => {});
  return modHtml(new Chrome().render());
}
const cleanModule = text => text.replace(/^import .*;\s*$/gm, '').replace(/export (default )?/g, '');
const modExport = (text, ports, expression) => new Function('ports',
  `const {${Object.keys(ports).join(',')}}=ports;${cleanModule(text)};return ${expression};`)(ports);
const machine = new Function('div', `${cleanModule(machineSource)};return {renderMachinePill,readAgentRoamFeedback,renderAgentRoamNotice,writeAgentRoamFeedback};`)(div);
const actions = new Function(`${cleanModule(actionsSource)};return {createAgentRoamActions,AGENT_ROAM_ACTION_TIMEOUT_MS};`)();
const fixtureTheme = { ...color, background: color.canvas, accent: '#82aaff', selected: '#ffffff14', hover: '#ffffff12', popover: '#161618' };
const labels = { 'spider.kind': 'session', 'spider.session': owner };
const target = { pane: 'pane-1', terminal: 'pi-1', sessionId: owner, labels, overlay: 'popup' };
const jobs = [], herdrHost = {
  props: () => target, theme: () => fixtureTheme, panes: () => [target], terminals: () => [{ address: target.terminal, labels }],
  shared: () => null, setShared() {}, appHome: () => '/demo', checking: () => false, openOverlay() {}, closeOverlay() {},
  readTextFile: async () => JSON.stringify({ version: 1, nodePath: '/demo/node', roamCliPath: '/demo/roam.mjs', fonts: { label: 'CaskaydiaCove Nerd Font' } }),
  exec: async () => ({ code: 0, stdout: JSON.stringify({ enabled: true, role: 'hub', hubMachineId: local, available: true,
    peers: [{ machineId: remote, alias: remote }], sessions: [{ sessionId: owner, machineId: local, homeEpoch: 1, homeState: 'running', status: null }] }), stderr: '' }),
};
const ports = { View, div, v_flex, h_flex, herdr: herdrHost, ...machine, ...actions };
const Menu = modExport(menuSource, ports, 'AgentMachineMenu');
const cx = { focus_handle: () => ({ focus() {} }), notify() {}, spawn(fn) { const job = Promise.resolve().then(() => fn(cx)); jobs.push(job); return job; } };
const menu = new Menu(); menu.init({}, cx); await Promise.all(jobs);
const menuHtml = modHtml(menu.render());
for (const label of ['This computer', 'Current home', `Move agent to ${remote}`, 'Stop', 'Stop now']) assert.ok(menuHtml.includes(label));
const machinePill = (label, host = herdrHost, paneLabels = labels) => modHtml(machine.renderMachinePill({ label, known: true }, fixtureTheme, 'CaskaydiaCove Nerd Font', {
  pane: target.pane, header: { address: target.terminal, labels: paneLabels }, host,
}));

const now = 86_400_000;
const feed = { sessionId: owner, lifecycle: 'live', updatedAt: now, needs: { openDecisions: 2, waiting: true,
  decision: { id: 'D1', at: now - 120_000, preview: 'Which cache policy should the stock API use?' },
  status: { at: now - 180_000, headline: 'Stock API changes are underway; release is on hold.' } },
  owner: { name: owner, terminal: { address: 'pi-1', terminalId: 'pi-1', coreId: 'demo' } },
  ipc: { socketPath: '/demo/session.sock' } };
const notices = projectSpaceNotifications({ feeds: [feed], space, now, read: 'ready', errors: [],
  scope: { spaces: [space], panes: [{ terminal: 'pi-1', tab: 'work' }], terminals: [{ address: 'pi-1', state: 'live', labels }], liveOwners: new Set([owner]) } });
assert.deepEqual(notices.rows.map(row => `${row.name} ${row.action}`), [`${owner} is waiting on 2 decisions`, `${owner} posted a status update`]);
const panelPorts = { View, div, svg, h_flex, v_flex, TextView: ui['gpui-base'].TextView, relativeAge, panelSessionState,
  identityPill, italicName, theme: () => fixtureTheme };
const Panel = modExport(panelSource, panelPorts, 'SpiderPanel');
const hasNotificationActions = typeof Panel.prototype.activateSpaceNotification === 'function';
if (!hasNotificationActions && !values['banner-only']) console.log('Skip notification actions: the Herdr panel has no row actions.');
const panel = new Panel();
panel.notifications = () => notices;
panel.feeds = [feed];
panel.config = { labelContract: { kind: 'spider.kind' } };
panel.pendingActions = new Set();
const closePanel = div().text_color(fixtureTheme.dim).p(4).child(svg('mods/spider-chrome/x.svg').size(14));
const panelHtml = modHtml(panel.notificationsView(v_flex(), closePanel, space, 'all', now));

async function moveScenes() {
  const [progressSource, rowSource, toastSource] = await Promise.all(moveModPaths.map(source));
  const progress = modExport(progressSource, {}, '{ createMoveDisplays, MOVE_DISPLAYS_KEY, MOVE_POPUPS_KEY, dismissMoveToast }');
  const row = modExport(rowSource, { div, h_flex, v_flex }, '{ renderMoveStatus, renderMoveRow }');
  const sessionId = 'shop-session'; // Distinct from the visible owner name.
  const moveLabels = { ...labels, 'spider.session': sessionId };
  const record = {
    sessionId, requestId: 'demo-move', moveId: 'demo-transfer', state: 'active', revision: 1,
    sourceLabel: local, destinationLabel: remote, phase: 'copying', step: 'push-destination',
    updatedAt: now, startedAt: now - 12_000, phaseStartedAt: now - 3_000, stepStartedAt: now - 2_000,
    elapsedMs: 12_000, completedPhases: ['preparing', 'stopping'], outcome: null,
    availability: { state: 'stopped', machineLabel: local, homeEpoch: 1 },
  };
  function scene(changes) {
    const state = new Map(), overlay = 'move';
    const shared = key => state.get(key) ?? null;
    const setShared = (key, value) => state.set(key, value);
    let popup;
    const ports = { shared, setShared, closeOverlay() {}, openOverlay(options) { popup = options; return overlay; },
      getBounds: () => ({ left: 0, right: 850, top: 0, bottom: 450, zoom: 1 }) };
    const renderToast = modExport(toastSource, { div, h_flex, v_flex, ...ports, ...progress }, 'renderMoveToast');
    const model = progress.createMoveDisplays(ports);
    model.observe({ [sessionId]: { ...record, ...changes } }, [{ ...feed, sessionId }], now);
    const view = model.value()?.[sessionId];
    assert.ok(view && popup, 'The fixture must display a move in the sidebar and the popup');
    const toast = renderToast({ ...popup.props, overlay }, fixtureTheme, popup.width);
    return {
      pill: machinePill(changes.availability?.machineLabel ?? local, { ...herdrHost, shared }, moveLabels),
      status: modHtml(row.renderMoveStatus(view, fixtureTheme)),
      row: modHtml(row.renderMoveRow(view, fixtureTheme, false, 268)),
      toast: `<div class="move-toast" style="width:${popup.width}px;height:${popup.height}px">${modHtml(toast)}</div>`,
    };
  }
  return {
    active: scene({}),
    arrival: scene({ state: 'settled', outcome: 'relocated', finishedAt: now, elapsedMs: 18_000,
      availability: { state: 'running', machineLabel: remote, homeEpoch: 2 } }),
    failed: scene({ state: 'settled', outcome: 'failed', finishedAt: now, reasonCode: 'transfer-failed',
      recoveryActions: ['retry-same-route'] }),
  };
}
const moves = hasMove ? await moveScenes() : null;
const railRows = [['files', 'files'], ['changes', 'changes'], ['sessions', 'sessions'], ['all', 'bell'], ['decisions', 'decisions'], ['status', 'status']];
const rail = open => `<aside class="rail">${railRows.map(([id, name], i) => `${i === 3 ? '<div class="rail-divider"></div>' : ''}<div class="rail-cell ${open && id === 'all' ? 'selected' : ''}">${icon(name)}${notices.counts[id] ? `<sup>${notices.counts[id]}</sup>` : ''}</div>`).join('')}</aside>`;
const tabs = `<div class="tabs"><div class="tab selected">${icon('shape')}${space.name}<span class="tab-close">×</span></div><div class="add-tab">${icon('plus')}</div></div>`;
const session = (name, address, selected) => ({ name, address, selected });
const agent = (entry, child = false, move = null) => `<div class="agent-row ${entry.selected ? 'current' : ''} ${child ? 'child-row' : ''}">
  <span class="moon">${escape(child ? moonFrames[5] : moonFrames[0])}</span>${icon(child ? 'bot' : 'spider')}<span class="agent-name">${escape(entry.name)}</span>${move?.status ?? ''}</div>`;
function sidebar(roaming) {
  const agents = [session(owner, 'pi-1', true), session(teammate, roaming ? `${remote}/pi-2` : 'pi-2', false)];
  const list = roaming
    ? groupAgentsByMachine(agents, [], { labels: { kind: 'spider.kind' } }, [{ name: remote }], undefined, local).map(group =>
      `<div class="grouped"><div class="group">${icon('down')}${icon(group.machine ? 'server' : 'monitor')}${escape(group.label)}</div>${group.members.map(entry => agent(entry, false, entry.selected ? moves?.active : null)).join('')}</div>`).join('')
    : `<div class="group">${icon('down')}${icon('shape')}${space.name}</div>${agent(agents[0])}${agent({ name: worker.name }, true)}${agent(agents[1])}`;
  return `<aside class="sidebar"><header class="brand">${workspaceChrome(false)}</header>
    <div class="space-list"><div class="side-row space-row current"><span class="space-slot">${icon('shape')}</span><span>${space.name}</span></div>
      <div class="side-row space-row"><span class="space-slot">${icon('plus')}</span><span>New space</span></div></div>
    <div class="agent-list"><div class="side-title">Agents ${icon('list')}</div>${list}</div>
    <div class="side-footer">${workspaceChrome(true)}</div></aside>`;
}
function pill(name, parent = false) {
  const paint = identityPill(name, color);
  return `<span class="pill ${parent ? 'parent-pill' : 'name-pill'}" style="background:${paint.background};color:${paint.text}">${parent ? icon('back') : ''}${escape(name)}</span>`;
}
function pane(name, frame, { focused = false, machine: home = local, parent, menuOpen = false, move } = {}) {
  return `<section class="pane ${focused ? 'focused' : ''}"><div class="pane-header">
    ${icon(parent ? 'bot' : 'spider')}${pill(name)}${move?.pill ?? machinePill(home)}
    ${parent ? pill(parent, true) : `<span class="cwd">${cwd}</span>`}
    <span class="pane-controls">${icon('split')}${icon('close')}</span></div>
    <div class="pane-body terminal">${frameHtml(frame)}</div>${menuOpen ? `<div class="machine-menu">${menuHtml}</div>` : ''}</section>`;
}
function shell(roaming) {
  const panes = roaming
    ? pane(owner, frames.roamLocal, { focused: true, menuOpen: !moves, move: moves?.active }) + pane(teammate, frames.roamRemote, { machine: remote })
    : pane(owner, frames.lead, { focused: true }) + pane(worker.name, frames.viewer, { parent: owner });
  return `<main class="window herdr ${roaming ? 'roaming' : ''}">${sidebar(roaming)}<div class="work">${tabs}<div class="work-body ${roaming ? 'no-panel' : ''}"><div class="panes">${panes}</div>${roaming ? moves?.active.toast ?? '' : `<div class="notice-panel">${panelHtml}</div>`}</div></div>${rail(!roaming)}</main>${geometryStyle}`;
}
const outcomes = moves && `<main class="window move-outcomes">${[moves.arrival, moves.failed].map(move => `<section>
  <div class="outcome-row"><div class="outcome-agent">${move.row}</div>${move.pill}</div>${move.toast}</section>`).join('')}</main>`;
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
assert.ok(terminalHeight(frames.skills) <= terminalHeight(frames.transcript),
  `Skills image exceeds transcript height (${terminalHeight(frames.skills)} > ${terminalHeight(frames.transcript)}):\n${plain(frames.skills.rows)}`);
if (!values['banner-only']) {
  const rowsFile = join(work, 'decision-rows.json');
  await writeFile(rowsFile, JSON.stringify(frames.decisionsRows));
  execFileSync(process.execPath, [join(root, 'scripts/capture-decisions-readme.mjs'), rowsFile, join(output, 'decisions-status.png'),
    '--font', values['terminal-font'] ?? join(process.env.HOME, 'Library/Fonts/CaskaydiaCoveNerdFont-Regular.ttf')],
    { stdio: 'inherit', env: { ...process.env, SPIDER_README_SCRATCH: review } });
}
const context = await chromium.launchPersistentContext(join(work, 'edge'), {
  channel: 'msedge', headless: true, deviceScaleFactor: 2, reducedMotion: 'reduce',
  // Use software rasterization to avoid differences between GPU compositor runs.
  args: ['--use-mock-keychain', '--password-store=basic', '--no-first-run', '--disable-sync',
    '--disable-gpu', '--disable-gpu-compositing', '--force-color-profile=srgb'],
});
try {
  await context.route('**/*', route => route.abort()); // Capture is entirely offline.
  const page = context.pages()[0] ?? await context.newPage();
  if (!values['banner-only']) {
    const paneColumns = {};
    for (const [name, roaming, width, height] of [['herdr', false, 1512, 530], ['roaming', true, 1320, 500]]) {
      await page.setViewportSize({ width, height });
      await page.setContent(doc(name, shell(roaming)));
      await page.evaluate(() => document.fonts.ready);
      paneColumns[name] = await page.locator('.pane-body').evaluateAll(panes => panes.map(pane => {
        const ruler = document.createElement('span');
        ruler.style.cssText = 'display:inline-block;width:1ch';
        pane.append(ruler);
        const cellWidth = ruler.getBoundingClientRect().width;
        ruler.remove();
        return Math.floor(pane.querySelector('.row').getBoundingClientRect().width / cellWidth);
      }));
    }
    console.log(`Pane columns: ${JSON.stringify(paneColumns)}`);
    frames = await renderFrames(paneColumns);
  }
  const captures = [
    ['herdr', shell(false), 1512, 530, 'Herdr workspace with two agent panes and Notifications open'],
    ['roaming', shell(true), 1320, 500, moves ? 'A Herdr session moving to build-box, with the phase and elapsed time in the sidebar, pane, and popup'
      : 'Herdr agents grouped by machine with the agent machine menu open'],
    ...(outcomes ? [['move-outcomes', outcomes, 728, 166, 'Move popups after a session arrives and after a copy fails']] : []),
    ['transcript', piWindow(frames.transcript, owner), 984, terminalHeight(frames.transcript), 'Pi transcript with memory search results, a completed subagent, and shell output'],
    ['subagents', piWindow(frames.subagents, owner), 984, terminalHeight(frames.subagents), hasAgentTable
      ? 'Pi transcript with a one-row agent dock above the chat bar' : 'Pi transcript and agents footer with running, completed, and failed subagents'],
    ...(frames.agentsTable ? [['agents-table', piWindow(frames.agentsTable, owner), 1168, terminalHeight(frames.agentsTable),
      'Full-screen agents table with one row per subagent']] : []),
    ...(frames.fullRun ? [['run-view', piWindow(frames.fullRun, owner), 984, terminalHeight(frames.fullRun),
      'A full-screen agent transcript with a steering draft in the chat bar']] : []),
    ['skills', piWindow(frames.skills, owner), 984, terminalHeight(frames.skills), 'Pi skill invocation with parallel investigators, a synthesizer, and a cited answer'],
  ];
  async function capture(title, html, width, height, file, style, save = true) {
    await page.setViewportSize({ width, height });
    await page.setContent(doc(title, html, style));
    if (title === 'roaming') {
      assert.deepEqual((await page.locator('.group').allTextContents()).map(text => text.trim()), [local, remote]);
      if (moves) {
        assert.match(await page.locator('.agent-row.current').innerText(), /Copying · 12 s/);
        assert.match(await page.locator('.pane.focused [data-mod-id="spider-machine-pill"]').innerText(), /Copying · 12 s/);
        const popup = await page.locator('.move-toast').innerText();
        for (const phase of ['✓ Preparing', '✓ Stopping', '◆ Copying', '◇ Starting']) assert.ok(popup.includes(phase));
      } else {
        for (const label of ['This computer', 'Current home', `Move agent to ${remote}`, 'Stop now']) assert.ok((await page.locator('.machine-menu').innerText()).includes(label));
      }
    }
    if (title === 'move-outcomes') {
      assert.match(await page.locator('.outcome-row').first().innerText(), new RegExp(`Now on ${remote}`));
      assert.match(await page.locator('.move-toast').first().innerText(), new RegExp(`is now on ${remote}`));
      assert.match(await page.locator('.move-toast').last().innerText(), new RegExp(`Copy to ${remote} failed`));
      assert.match(await page.locator('.move-toast').last().innerText(), /Retry the move/);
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
      if (html.includes('window')) assert.ok(loadedFonts.includes('README Mono'), 'CaskaydiaCove did not load');
      if (html.includes('window pi')) {
        assert.equal(await page.locator('.window').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(16, 16, 18)');
      }
    }
    if (html.includes('window')) assert.equal(await page.locator('.window').evaluate(el => getComputedStyle(el).borderRadius), '0px');
    if (title === 'herdr' || title === 'roaming') {
      assert.equal((await page.locator('.tabs').boundingBox()).height, geometry.tabs);
      assert.equal((await page.locator('.rail').boundingBox()).width, geometry.rail);
      assert.equal(await page.locator('.pane').count(), 2);
      const paneWidths = await page.locator('.pane-body').evaluateAll(panes => panes.map(pane => {
        const style = getComputedStyle(pane);
        const right = pane.getBoundingClientRect().right - parseFloat(style.paddingRight);
        const cell = document.createElement('span');
        cell.style.width = '1ch'; cell.style.display = 'inline-block';
        pane.append(cell);
        const cellWidth = cell.getBoundingClientRect().width;
        cell.remove();
        const groups = [...pane.children].filter(group => ['transcript-rows', 'composer'].includes(group.className)).map(group => {
          const rows = [...group.querySelectorAll('.row')].map(row => {
            const cells = [...row.querySelectorAll('.cell')];
            return {
              right: cells.at(-1)?.getBoundingClientRect().right,
              wideBackground: cells.some(cell => cell.style.background !== 'transparent' && cell.getBoundingClientRect().width >= 10 * cellWidth),
            };
          }).filter(row => row.wideBackground);
          return { name: group.className, rows };
        });
        return { right, cellWidth, groups };
      }));
      for (const pane of paneWidths) {
        for (const group of pane.groups) {
          assert.ok(group.rows.length, `${title} ${group.name} has no wide bands`);
          for (const row of group.rows) {
            assert.ok(pane.right - row.right >= -0.1 && pane.right - row.right < pane.cellWidth + 0.1,
              `${title} ${group.name} does not fill the pane: ${JSON.stringify(pane)}`);
          }
        }
      }
      assert.equal(await page.locator('.brand-mark > svg').count(), 1);
      assert.equal(await page.locator('[data-mod-id="settings"]').innerText(), 'Settings');
      assert.ok((await page.locator('.tab, .pill, [data-mod-id="spider-machine-pill"]').evaluateAll(elements => elements.map(el => getComputedStyle(el).borderRadius))).every(radius => radius === '0px'));
      assert.equal(await page.locator('.rail-cell.selected').count(), title === 'herdr' ? 1 : 0);
    }
    if (title === 'herdr') {
      assert.equal((await page.locator('.notice-panel').boundingBox()).width, geometry.panel);
      const titles = page.locator('[data-mod-id="notifications-list"] > [data-mod-id^="notification-"]');
      assert.deepEqual((await titles.allTextContents()).map(text => text.trim()), notices.rows.map(row => row.name + row.action + row.detail + relativeAge(now - row.at)));
      assert.deepEqual(await titles.locator('i').allTextContents(), notices.rows.map(row => row.name));
      if (hasNotificationActions) {
        assert.equal(await page.getByRole('button', { name: 'Clear all', exact: true }).count(), 1);
        assert.equal(await page.getByRole('button', { name: 'Dismiss', exact: true }).count(), notices.rows.length);
        assert.deepEqual(await titles.locator('[role="button"][title^="Open"]').evaluateAll(elems => elems.map(el => el.title)),
          ['Open Decisions', 'Open Status']);
      }
    }
    const text = await page.locator('main').innerText();
    assert.doesNotMatch(title === 'agents-table' ? text.replace(/\baic(?=\s+task\b)/i, '') : text,
      /\b(?:aic|credits?|budget|no-model|no model yet|gpt|claude|gemini|llama|mistral)\b|\$\d|\/(?:Users|home)\//i);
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
  if (!values['banner-only']) sheet.push(['decisions-status', 'Decisions and status screens', await readFile(join(output, 'decisions-status.png'))]);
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
  await writeFile(manifest, JSON.stringify(sheet.map(([name]) => `${name}.png`)) + '\n');
} finally { await context.close(); }
