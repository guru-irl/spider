// With the repo dependencies, Edge, and CaskaydiaCove Nerd Font installed:
//   node scripts/readme-assets/render.mjs --display-font=<BebasNeue.woff2>
// Add --banner-only to leave the other screenshots untouched.
// Use --banner=filament for the centered variant, --tagline='…' to change the
// copy, or --terminal-font=<ttf> if CaskaydiaCove lives outside ~/Library/Fonts.
// Use --sheet-dir=<scratch-dir> to put both variants and the contact sheet there.
// Use --demo-local=<name> to set the local machine's demo label.
import assert from 'node:assert/strict';
import { access, copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import * as panelData from '../../packages/herdr/assets/mods/spider-panel/data.js';
import { cleanModule, loadSidebar, modExport } from './herdr-look.mjs';
import { duskWallpaper } from './wallpaper.mjs';
import { captureUsage } from './usage.mjs';
import { createUiModules } from '../../packages/herdr/src/__tests__/strict-mod-api.mjs';
import { assignSpaceIdentities, identityPill } from '../../packages/herdr/assets/shared/look.js';
import { cleanDisplayName } from '../../packages/herdr/assets/shared/feed.js';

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
  values['display-font'].endsWith('.ttf') ? font(values['display-font'])
    : readFile(values['display-font']).then(bytes => `url(data:font/woff2;base64,${bytes.toString('base64')}) format('woff2')`),
]);
const color = { ...herdrTheme.colors, ...Object.fromEntries(herdrTheme.ansi.map((value, i) => [`ansi${i}`, value])) };
const herdrVersion = '0.1.21';
const { root: { background: gradient }, paneBackground, workBody } = look.spacesA[herdrVersion];
const sidebarWidth = 232, roamingSidebarWidth = 284;
const vars = {
  ...herdrTheme.colors, accent: '#82aaff', 'pane-border': look.pane.border.color, 'pane-gap': `${look.pane.gap}px`,
  'pane-radius': `${look.pane.radius}px`, 'pane-bg': paneBackground, 'herdr-backdrop': duskWallpaper(gradient),
  'herdr-sidebar-width': `${sidebarWidth}px`, 'roaming-sidebar-width': `${roamingSidebarWidth}px`, 'herdr-focus': color[look.pane.focus.color],
  'herdr-pane-line': `${look.pane.border.width}px`, 'herdr-focus-line': `${look.pane.focus.width}px`,
  'herdr-work-padding': workBody.padding.map(n => `${n}px`).join(' '),
};
const styles = `<style>@font-face{font-family:"README Mono";src:${mono}}
@font-face{font-family:"README Display";src:${display}}
:root{${Object.entries(vars).map(([key, val]) => `--${key}:${val}`).join(';')}}
${css}</style>`;
const doc = (title, body, style = styles) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escape(title)}</title>${style}</head><body>${body}</body></html>`;

// Pi draws the rows. Project its SGR styles into HTML without changing cell positions or colors.
function ansiRow(row, glass = false) {
  row = row.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replaceAll(tui.CURSOR_MARKER, '').replaceAll('\x1b_pi:fc\x07', '\x1b[7m').replaceAll('\x1b_pi:/fc\x07', '\x1b[27m');
  let fg = color.terminal_foreground, bg = 'transparent', weight = '400', italic = 'normal', inverse = false;
  const render = text => {
    if (!text) return '';
    assert.equal(tui.stripTerminalSequences(text), text, 'Unexpected terminal control in frame');
    const edge = /^▀+$|^▄+$/.test(text);
    let [ink, paper] = inverse ? [bg === 'transparent' ? color.canvas : bg, fg] : [fg, bg];
    // Composite the dark Pi strips like Herdr's terminal cell background.
    if (glass) {
      const tintStrip = paint => paint === 'rgb(16,16,18)' ? `rgb(16 16 18 / ${look.root.cell_background_opacity})` : paint;
      paper = tintStrip(paper);
      if (edge) ink = tintStrip(ink);
    }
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
const rowsHtml = (className, rows, glass) => `<div class="${className}">${rows.map(row => ansiRow(row, glass)).join('')}</div>`;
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
const cwd = '~/shop-api';
const owner = 'atlas';
const teammate = 'nova';
const local = values['demo-local'];
const remote = 'build-box';
const guide = 'sage';
const guideFolder = '~/shop-api';
const ownerAccent = '#ff6e6e';
const peerAccent = '#82aaff';
const guideAccent = '#c792ea';
const now = 86_400_000;
const moveSession = 'shop-session'; // Fixture key, distinct from the visible owner name.
const scout = { name: 'route map', agent: 'scout', status: 'done', token_count: 1900, task: 'Find the stock routes and their paging contract.' };
const worker = { name: 'stock limits', agent: 'worker', status: 'running', task: 'Cover low, zero, and ample stock.' };
const reviewer = { name: 'response check', agent: 'reviewer', status: 'failed', task: 'Check the response shape against the API guide.', result: 'Could not read the API guide.' };
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: 2 });
const userMessage = text => new pi.UserMessageComponent(text, markdown, 1);
const reply = text => new pi.AssistantMessageComponent(assistant(text), true, markdown, undefined, 1);
const runArgs = { action: 'run', tasks: [scout, worker, reviewer].map(({ name, agent, task }) => ({ name, agent, task })) };

async function renderFrames(paneColumns = { herdr: [40, 40], roaming: [46, 46], 'herdr-grid': [49, 49, 49, 49], feature: [84] }) {
  const vite = await createServer({ root, cacheDir: join(work, 'vite'), configFile: false,
    server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  const load = path => vite.ssrLoadModule(`/${path}`);
  let unmount;
  try {
    const [cards, bands, editor, footer, viewer, agentFooter, agentStore, agentTheme, decisionUI, statusUI, ageUI, highlight, introUI, tableUI, accents, palette, ledgerUI] = await Promise.all([
      load('packages/host/src/render-result.ts'), load('packages/host/src/input-band/transcript.ts'),
      load('packages/host/src/input-band/editor.ts'), load('packages/host/src/usage/footer.ts'),
      load('packages/herdr/src/viewers/pi-app.ts'), load('packages/ui/src/agents/footer.ts'),
      load('packages/ui/src/agents/store.ts'), load('packages/host/src/agents/theme-adapter.ts'),
      load('packages/ui/src/decisions/decision-screen.ts'), load('packages/ui/src/screens/ledger-status.ts'),
      load('packages/ui/src/screens/age.ts'), load('packages/ui/src/highlight.ts'),
      load('packages/ui/src/components/intro-header.ts'), hasAgentTable ? load(agentTablePath) : null,
      load('packages/host/src/accent/theme.ts'), load('packages/host/src/accent/palette.ts'),
      load('packages/ui/src/screens/ledger-view.ts'),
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
    const composer = (columns, paint = theme, cursor = false) =>
      editor.renderInputBand(paint, columns, [cursor ? '\x1b[7m \x1b[27m' : ' ']);
    const accentTheme = hex => accents.copyAccentTheme(theme, palette.ACCENTS.find(accent => accent.hex === hex));
    const leadTheme = accentTheme(ownerAccent), guideTheme = accentTheme(guideAccent);
    const usage = (columns, paneUsage) => {
      const inPane = paneUsage !== undefined;
      const input = {
        cwd, branch: 'stock-alerts', sessionName: owner, modelId: null, thinking: 'off',
        context: { percent: paneUsage?.percent ?? 8.7, contextWindow: 128_000 }, subscription: false, inPane, iconStyle: 'nerd',
        totals: { input: 4100, output: 920, cacheRead: 7600, cacheWrite: inPane ? 240 : 0,
          aic: 0, unpricedEntries: 1, latestCacheHitRate: inPane ? 98.4 : null, ...paneUsage?.totals },
        counter: { availability: 'disabled', snapshot: null }, statuses: new Map(),
      };
      const component = footer.createUsageFooter(() => input, theme, {
        getGitBranch: () => input.branch, getExtensionStatuses: () => input.statuses,
        onBranchChange: () => () => {},
      }, nonInteractive.requestRender);
      try {
        // Budget separately for the model placeholder the public image omits.
        const placeholder = 'no-model · off';
        const [heading, ...stats] = component.render(columns + (inPane ? tui.visibleWidth(placeholder) : 0));
        return [withoutFooterModel(heading, placeholder), ...stats];
      } finally { component.dispose(); }
    };
    const intro = new introUI.StartupHeader(theme, {
      iconStyle: 'nerd', version: '1.6.0', cwd, branch: 'stock-alerts',
      session: { compactions: 0, turns: 2, ageMs: 180_000, runs: undefined,
        ledger: { active: 4, paused: 1, ended: 1, due: 0, review: 0, staleReport: false } },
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
    assert.match(plain(transcript), /4 active · 1 paused · 1 ended/);
    assert.match(plain(transcript), /\/ledger\b/);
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
    if (agentsTable) {
      assert.equal(agentsFooter.length, 1);
      assert.match(plain(agentsFooter), /1 reviewer.*1 worker.*1 other/);
      assert.ok(demoAgents.every(agent => !plain(agentsFooter).includes(agent.name)));
      const table = plain(agentsTable);
      assert.match(table, /role\s+name\s+turns\s+time\s+thinking\s+task/i);
      assert.doesNotMatch(table, /\b(?:model|aic)\b/i);
      assert.ok(demoAgents.every(agent => table.includes(agent.name)));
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

    function withoutFooterModel(row, placeholder) {
      const text = tui.stripTerminalSequences(row);
      assert.ok(text.endsWith(placeholder), `Missing footer placeholder: ${text}`);
      return tui.sliceByColumn(row, 0, tui.visibleWidth(text.slice(0, -placeholder.length).trimEnd()), true);
    }
    // A running view's footer moon follows the wall clock. Pin Date.now while the view
    // renders, so every render draws the same moon frame.
    function workerView(columns) {
      const wallClock = Date.now;
      Date.now = now;
      try { return renderWorkerView(columns); } finally { Date.now = wallClock; }
    }
    function renderWorkerView(columns) {
      const view = viewer.createPiRunView({ ui: nonInteractive, cwd: '/demo/shop-api', runName: worker.name, ownerName: owner, themeName: piTheme });
      try {
        view.setRunInfo({ protocol: 2, iconStyle: 'nerd', accent: 'bright-red' });
        view.setState({ status: 'running', steerable: true, reachable: true, readOnlyReason: null });
        view.addEntries([
          { type: 'message', message: { role: 'user', content: 'Cover all stock levels.', timestamp: 1 } },
          { type: 'message', message: { ...assistant('The low and zero cases pass.\nI’m checking ample stock next.'),
            usage: { input: 1900, output: 160, cacheRead: 0, cacheWrite: 0, totalTokens: 2060 } } },

        ]);
        view.editor.setText('Check the threshold edge.');
        const { transcript, composer } = view.parts;
        const placeholder = 'no model yet · thinking unknown';
        const [identity] = view.footerLines(columns);
        const [, stats] = view.footerLines(columns + tui.visibleWidth(placeholder));
        const rows = trimBottom(transcript.render(columns));
        assert.match(plain(rows).replace(/\s+/g, ' '), /low and zero cases pass/);
        return { rows, editor: composer.render(columns), footer: [identity, withoutFooterModel(stats, placeholder)] };
      } finally { view.dispose(); }
    }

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
    const nowStatus = Date.UTC(2030, 3, 15);
    const screenPorts = { theme: agentTheme.piTheme(theme, 'nerd'), projectPath: cwd, sessionName: owner,
      close() {}, requestRender() {} };

    // These are view-model fixtures, not a copy of any session or database.
    const featureWidth = paneColumns.feature[0];
    const clock = nowStatus;
    const active = [
      { id: 'stock', displayNumber: 1, goal: 'Ship low-stock alerts', state: 'Ongoing', next: 'Review the alert tests', latest: 'Endpoint and paging checks pass', changedAt: clock - 3 * 60_000, progress: { done: 2, total: 4 } },
      { id: 'release', displayNumber: 2, goal: 'Release the stock API', state: 'Blocked', next: 'Choose a cache policy', latest: 'Waiting for a decision', changedAt: clock - 8 * 60_000, progress: { done: 1, total: 3 } },
      { id: 'guide', displayNumber: 3, goal: 'Update the API guide', state: 'Next', next: 'Add a stock example', latest: '', changedAt: clock - 20 * 60_000, progress: { done: 0, total: 2 } },
      { id: 'paging', displayNumber: 4, goal: 'Check cursor paging', state: 'Ongoing', next: 'Review page boundaries', latest: '', changedAt: clock - 30 * 60_000, progress: { done: 1, total: 2 } },
    ];
    const detail = { work: active[0], completion: 'Alerts pass the stock and paging checks', workers: [], blockers: [], linkCount: 2,
      steps: [{ text: 'Add the endpoint', done: true }, { text: 'Test cursor paging', done: true },
        { text: 'Review alert coverage', done: false }, { text: 'Verify alerts in use', done: false }] };
    const ledgerPage = { owner, kind: 'active', counts: { active: 4, paused: 1, ended: 1, due: 0 }, staleReport: false,
      now: clock, incomplete: false, hiddenBefore: 0, hiddenAfter: 0, rows: active, selected: detail };
    const ledger = (columns, height) => ({ rows: ledgerUI.renderLedger(ledgerPage, 0, columns, height, screenPorts.theme, 0).lines });
    const evidencePage = { ...ledgerPage, kind: 'evidence', workId: active[0].id, goal: active[0].goal,
      rows: [{ id: 'tests', label: 'Stock and paging tests', reference: 'https://example.com/shop-api/tests' },
        { id: 'review', label: 'Alert review', reference: 'https://example.com/shop-api/review' }] };
    const ledgerLinks = { rows: ledgerUI.renderLedger(evidencePage, 0, featureWidth, 13, screenPorts.theme, 0).lines };
    assert.match(plain(ledgerLinks.rows), /https:\/\/example\.com\/shop-api\/tests/);
    const report = { title: 'Status', at: clock - 3 * 60_000, overview: 'The stock API release is blocked on a cache decision.', openDecisions: 1,
      warnings: [], items: [
        { lines: ['The endpoint is ready for release.'], work: { state: 'Blocked', goal: 'Release the stock API', blocker: 'Cache policy decision', next: 'Apply the chosen policy', links: 1 } },
        { lines: ['The endpoint and paging checks pass.'], work: { state: 'Ongoing', goal: 'Ship low-stock alerts', next: 'Review the alert tests', links: 2 } },
        { lines: ['The paging contract is documented.'], work: { state: 'Delivered', goal: 'Document cursor paging', outcome: 'Guide verified against the API', links: 1 } },
      ], hints: [['↑↓', 'move'], ['Enter', 'open in Ledger'], ['v', 'links'], ['h', 'history'], ['r', 'refresh'], ['Esc', 'close']] };
    const featureStatus = { rows: statusUI.renderLedgerStatus(report, 0, 0, featureWidth, 25, screenPorts.theme, clock,
      label => highlight.renderOpaquePill(theme, label, { fg: theme.colors.text, bg: theme.colors.selectedBg })).lines };
    const decision = new decisionUI.DecisionScreen({ ...screenPorts, height: () => 25, shortcutHint: 'Option+Shift+D',
      readOpen: () => [decisions[0]], markSeen() {}, submit() {}, takeWithdrawal() {}, drafts: new Map(),
      renderMarkdown: (text, width) => decisionUI.renderDecisionPreview(text, width, markdown) });
    const featureDecision = { rows: decision.render(featureWidth) };
    decision.dispose();
    const routed = [
      { name: 'stock tests', agent: 'worker', status: 'running', task: 'Test low and zero stock.', model: 'github-copilot/gpt-6.1-terra', thinking: 'xhigh' },
      { name: 'api changes', agent: 'worker', status: 'running', task: 'Add the stock endpoint.', model: 'github-copilot/gpt-6.2-sol', thinking: 'high' },
      { name: 'release design', agent: 'worker', status: 'running', task: 'Design the release flow.', model: 'github-copilot/gpt-6.3-astra', thinking: 'medium' },
    ];
    const routedArgs = { action: 'run', tasks: routed.map(({ name, agent, task }) => ({ name, agent, task })) };
    const routedDetails = { runs: routed, routeDiagnostics: ['routine', 'integration', 'architecture'].map((slot, i) => ({ item: i + 1, slot, reason: 'classified', copies: 1 })) };
    const routing = { rows: frame(featureWidth, [userMessage('Start the stock work in parallel.'), tool('route', routedArgs, routedDetails)]),
      editor: composer(featureWidth, leadTheme, true), footer: usage(featureWidth, {}) };
    const statusText = plain(featureStatus.rows), ledgerText = plain(ledger(featureWidth, 25).rows), routingText = plain(routing.rows);
    for (const text of ['Ship low-stock alerts', 'Done when', '2 links', 'Review alert coverage', 'Paused 1']) assert.ok(ledgerText.includes(text), text);
    for (const text of ['Blocked', 'Ongoing', 'Delivered', 'decision', 'Release the stock API']) assert.ok(statusText.toLowerCase().includes(text.toLowerCase()), text);
    for (const text of ['Automatic: #1 routine', 'Automatic: #2 integration', 'Automatic: #3 architecture', 'xhigh', 'medium']) assert.ok(routingText.includes(text), text);
    assert.match(plain(featureDecision.rows), /recommended/);
    function sessionFrame(columns, children, { age, paint = theme, showWorker = false, cursor = false, usageSample = {} }) {
      const store = makeStore(showWorker ? runs.filter(run => run.name === worker.name) : []);
      store.start();
      let widget;
      try {
        const statusAt = nowStatus - age * 60_000;
        widget = new agentFooter.AgentFooter(store, agentTheme.piTheme(paint, 'nerd', true), {
          now, decisionLinks: () => [{ id: 'status', label: `status · ${ageUI.statusAge(statusAt, nowStatus).label}`, open() {} }],
        }).render(columns);
      } finally { store.stop(); }
      assert.match(plain(widget), new RegExp(`${age}m ago$`));
      if (showWorker) assert.match(plain(widget), /worker stock limits/);
      return { rows: frame(columns, children), widget, editor: composer(columns, paint, cursor), footer: usage(columns, usageSample) };
    }
    const lead = (columns, grid = false) => sessionFrame(columns, [userMessage('Add a low-stock endpoint.'),
      ...(grid ? [] : [recalled()]), reply('I’ll reuse the cursor helper.'), execRunning('npm test -- stock')],
    { age: 3, paint: leadTheme, showWorker: true, cursor: true });
    const peerUsage = { percent: 6.4, totals: { input: 5300, output: 680, cacheRead: 2700, cacheWrite: 120, latestCacheHitRate: 96.2 } };
    const guideUsage = { percent: 3.2, totals: { input: 2800, output: 420, cacheRead: 0, cacheWrite: 0, latestCacheHitRate: null } };
    const [gridLead, gridPeer, gridWorker, gridGuide] = paneColumns['herdr-grid'];
    const herdrLead = sessionFrame(paneColumns.herdr[0], [userMessage('Add a low-stock endpoint.'), recalled(),
      reply('I’ll reuse the cursor helper.'), execRunning('npm test -- stock')],
    { age: 3, paint: accentTheme(peerAccent), cursor: true });
    assert.match(plain(herdrLead.rows), /running…/);
    assert.doesNotMatch(plain(herdrLead.rows), /exit 0/);
    return {
      ledger: ledger(featureWidth, 25), 'ledger-links': ledgerLinks, status: featureStatus, decisions: featureDecision, routing,
      transcript: { rows: transcript, editor: composer(97), footer: usage(97) },
      subagents: { rows: subagents, widget: agentsFooter, editor: composer(97) },
      agentsTable: agentsTable && { rows: agentsTable },
      fullRun: fullRun && { rows: fullRun },
      skills: { rows: skills },
      herdr: [herdrLead, ledger(paneColumns.herdr[1], 25)],
      roaming: [sessionFrame(paneColumns.roaming[0], [userMessage('Check the API examples.'),
        reply('The example now includes the threshold.')], { age: 3, paint: leadTheme }),
      sessionFrame(paneColumns.roaming[1], [userMessage('Run the stock tests.'), reply('All 8 stock tests pass.')], { age: 4, usageSample: peerUsage })],
      'herdr-grid': [lead(gridLead, true),
        sessionFrame(gridPeer, [userMessage('Update the API guide.'), reply('The new example shows a stock count below the threshold.\nI kept the paging example next to it so both can use the same cursor.')],
          { age: 4, cursor: true, usageSample: peerUsage }),
        workerView(gridWorker),
        sessionFrame(gridGuide, [userMessage('Document the stock threshold.'), reply('The guide explains when alerts fire. It covers items below the threshold, out of stock, and back in stock.')],
          { age: 47, paint: guideTheme, usageSample: guideUsage })],
    };
  } finally {
    unmount?.();
    await vite.close();
  }
}

let frames = await renderFrames();
const frameHtml = ({ rows, widget, editor, footer }, glass = false) => rowsHtml('transcript-rows', rows, glass) +
  (widget ? rowsHtml('agent-widget', widget, glass) : '') + (editor ? rowsHtml('composer', editor, glass) : '') +
  (footer ? rowsHtml('footer', footer, glass) : '');

// Project the real Herdr mod render trees to HTML. Geometry comes from the same
// layout and mod constants used by the app; the transcript rows above are Pi's.
const source = path => readText(join(assets, path));
const [railSource, machineSource, menuSource, actionsSource, paneSource, chromeSource] = await Promise.all([
  source('mods/spider-rail/main.js'), source('pane/machine.js'), source('agent-machine/main.js'),
  source('agent-machine/roam-actions.js'), source('mods/spider-pane/main.js'), source('mods/spider-chrome/main.js'),
]);
const number = (text, name) => {
  const match = new RegExp(`\\b${name} = ([0-9]+)\\b`).exec(text);
  assert.ok(match, `Missing mod constant ${name}`);
  return Number(match[1]);
};
const geometry = { rail: number(railSource, 'RAIL_WIDTH'), panel: Math.min(look.dock.size.px, 352), panelPadding: look.dock.padding };
assert.equal(look.pane.radius, 0);
const sessionPatch = paneSource.split('/* spider-look:spider-header-name */')[1];
const sessionShape = sessionPatch.match(/\.px\((\d+)\)\.h\((\d+)\).*?\.rounded\((\d+)\)/s).slice(1).map(Number);
assert.equal(sessionShape[2], 0);
const geometryStyle = `<style>:root{${Object.entries(geometry).map(([name, value]) => `--geo-${name}:${value}px`).join(';')};
  --session-padding:${sessionShape[0]}px;--session-height:${sessionShape[1]}px}</style>`;

const spaceList = [{ id: 'shop', name: 'shop-api', active: true, folder: cwd, tabs: [{ id: 'work' }] },
  { id: 'guides', name: 'guides', folder: guideFolder, tabs: [{ id: 'guide' }] },
  ...['tooling', 'tests'].map(name => ({ id: name, name, tabs: [] }))].map((space, index) => ({ ...space, index, machine: null }));
const [space, guideSpace] = spaceList;
const spaceIdentities = assignSpaceIdentities(spaceList);
const chromeIcons = ['file-text', 'check', 'chevron-down', 'chevron-right', 'layers', 'monitor', 'plus', 'search', 'server', 'settings', 'sidebar', 'terminal', 'x'];
const modIcons = await Promise.all([
  ...chromeIcons.map(async name => [`mods/spider-chrome/${name}.svg`, await source(`sharp/${name}.svg`)]),
  ...['spider-mark', 'spider-wordmark'].map(async name => [`mods/spider-chrome/${name}.svg`, await source(`look/brand/${name}.svg`)]),
  ...['bot', 'list', 'corner-up-left', ...new Set([...spaceIdentities.values()].map(({ shape }) => `space-${shape}`))]
    .map(async name => [`mods/spider-agents/${name}.svg`, await source(`agents/${name}.svg`)]),
  ...['folder_open', 'compare_arrows', 'terminal', 'dns', 'notifications', 'balance', 'route']
    .map(async name => [`mods/spider-rail/icons/${name}.svg`, await source(`mods/spider-rail/icons/${name}.svg`)]),
  ['mods/spider-tabs/spider.svg', await source('tabs/spider.svg')],
]);
const icons = Object.fromEntries(modIcons);
const paneIcons = Object.fromEntries(await Promise.all(['split-right', 'split-down', 'zoom']
  .map(async name => [name, await source(`mods/spider-pane/${name}.svg`)])));
const icon = markup => `<span class="icon" aria-hidden="true">${markup}</span>`;

// Translate the native mod tree rather than reproducing its menu or notice rows.
const ui = createUiModules(), { div, View } = ui['gpui-kit'];
const flex = (factory, direction) => () => Object.assign(factory(), { htmlDirection: direction });
const v_flex = flex(ui['gpui-base'].v_flex, 'column'), h_flex = flex(ui['gpui-base'].h_flex, 'row');
const svg = path => Object.assign(div(), { svgPath: path });
const image = svg;
const brandIcon = 'mods/spider-chrome/spider-mark.svg';
assert.ok(icons[brandIcon].includes(mark.match(/<path[^>]*\/>/)[0]), 'The sidebar tile must use the documented spider mark');
function modHtml(node) {
  if (typeof node === 'string') return escape(node);
  const s = node.styles;
  const css = [];
  const lengths = { w: 'width', h: 'height', size: 'width', max_w: 'max-width', min_w: 'min-width', min_h: 'min-height',
    gap: 'gap', text_size: 'font-size', p: 'padding', mt: 'margin-top', mr: 'margin-right', border_b: 'border-bottom-width', border_t: 'border-top-width',
    top: 'top', bottom: 'bottom', left: 'left', right: 'right' };
  for (const [key, property] of Object.entries(lengths)) if (s[key]) css.push(`${property}:${s[key][0]}px`);
  if (s.size) css.push(`height:${s.size[0]}px`);
  for (const [key, property] of [['bg', 'background'], ['text_color', 'color'], ['border_color', 'border-color']]) if (s[key]) css.push(`${property}:${s[key][0]}`);
  if (s.border_b) css.push('border-bottom-style:solid');
  if (s.border_t) css.push('border-top-style:solid');
  if (s.border_1) css.push('border:1px solid', `border-color:${s.border_color?.[0] ?? 'currentColor'}`);
  if (s.font_family?.[0] === 'CaskaydiaCove Nerd Font') css.push('font-family:"README Mono",monospace');
  if (s.px) css.push(`padding-inline:${s.px[0]}px`);
  if (s.py) css.push(`padding-block:${s.py[0]}px`);
  // In the native tree a side-specific padding overrides the axis shorthand.
  for (const [style, side] of [['pl', 'left'], ['pr', 'right'], ['pt', 'top'], ['pb', 'bottom']]) {
    if (s[style]) css.push(`padding-${side}:${s[style][0]}px`);
  }
  if (s.mx) css.push(`margin-inline:${s.mx[0]}px`);
  if (s.my) css.push(`margin-block:${s.my[0]}px`);
  if (s.relative) css.push('position:relative');
  if (s.absolute) css.push('position:absolute');
  if (s.inset_0) css.push('inset:0');
  if (s.line_height) css.push(`line-height:${s.line_height[0]}`);
  if (s.w_full || s.size_full) css.push('width:100%');
  if (s.max_w_full) css.push('max-width:100%');
  if (s.max_w_1_2) css.push('max-width:50%');
  if (s.h_full || s.size_full) css.push('height:100%');
  if (node.htmlDirection || s.flex || s.flex_col) css.push('display:flex', `flex-direction:${node.htmlDirection ?? (s.flex_col ? 'column' : 'row')}`);
  if (s.items_center) css.push('align-items:center');
  if (s.justify_center) css.push('justify-content:center');
  if (s.justify_between) css.push('justify-content:space-between');
  if (s.justify_end) css.push('justify-content:flex-end');
  if (s.items_start) css.push('align-items:flex-start');
  if (s.flex_1) css.push('flex:1');
  if (s.flex_auto) css.push('flex:auto');
  if (s.flex_none) css.push('flex:none');
  if (s.flex_shrink_0) css.push('flex-shrink:0');
  if (s.overflow_hidden) css.push('overflow:hidden');
  if (s.truncate) css.push('overflow:hidden', 'text-overflow:ellipsis', 'white-space:nowrap');
  if (s.whitespace_nowrap) css.push('white-space:nowrap');
  if (s.font_medium) css.push('font-weight:500');
  if (s.font_semibold) css.push('font-weight:600');
  if (s.font_bold) css.push('font-weight:700');
  if (s.overflow_y_scroll || s.overflow_y_scrollbar) css.push('overflow-y:auto');
  const svgMarkup = node.svgPath ? icons[node.svgPath] : '';
  if (node.svgPath) assert.ok(svgMarkup, `Unknown mod icon ${node.svgPath}`);
  const attrs = [['data-mod-id', s.id], ['title', s.tooltip], ['aria-label', s.accessibility_label], ['role', s.role]]
    .map(([name, arg]) => typeof arg?.[0] === 'string' ? ` ${name}="${escape(arg[0])}"` : '').join('');
  const classes = node.svgPath ? ` class="mod-svg${node.svgPath === brandIcon ? ' brand-mark' : ''}"` : '';
  const animationFrame = s.frames ? escape(s.frames[0][5]) : ''; // A fixed half-moon for still captures.
  return `<div${attrs}${classes} style="${escape(css.join(';'))}">${svgMarkup ?? ''}${animationFrame}${node.richHtml ?? node.items.map(modHtml).join('')}</div>`;
}
const chromePatch = chromeSource.split('/* spider-look:square-sidebar-chrome */')[1];
const chromeClass = new Function('View', 'div', 'svg', 'image', 'h_flex', 'v_flex', 'theme', 'narrow', 'props', 'updates', 'run', 'toggleSidebar',
  `${chromePatch.replace('export default class WorkspaceChrome', 'class WorkspaceChrome').replaceAll('mods/workspace-chrome/', 'mods/spider-chrome/')};return WorkspaceChrome;`);
function workspaceChrome(footer) {
  const Chrome = chromeClass(View, div, svg, image, h_flex, v_flex, () => fixtureTheme, () => false, () => ({ footer }),
    () => ({ app: { ready: false } }), () => {}, () => {});
  return modHtml(new Chrome().render());
}
const machine = new Function('div', `${cleanModule(machineSource)};return {renderMachinePill,readAgentRoamFeedback,renderAgentRoamNotice,writeAgentRoamFeedback};`)(div);
const actions = new Function('cleanDisplayName', `${cleanModule(actionsSource)};return {createAgentRoamActions,AGENT_ROAM_ACTION_TIMEOUT_MS};`)(cleanDisplayName);
const fixtureTheme = { ...color, background: '#00000000', ...look.root.colors, border: look.dock.border.color };
const labels = { 'spider.kind': 'session', 'spider.session': owner, 'spider.session-accent': `${owner}:${ownerAccent}` };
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

const { projectSpaceNotifications } = panelData;
const feed = { sessionId: owner, lifecycle: 'live', updatedAt: now, needs: { openDecisions: 1, waiting: true,
  decision: { id: 'D1', at: now - 120_000, preview: 'Which cache policy fits?' },
  status: { at: now - 180_000, headline: 'Stock API changes are underway.' } },
  owner: { name: owner, terminal: { address: 'pi-1', terminalId: 'pi-1', coreId: 'demo' } },
  runs: { rows: [], total: 0, truncated: false },
  ipc: { socketPath: '/demo/session.sock' } };
const scope = { spaces: [space], panes: [{ terminal: 'pi-1', tab: 'work' }], terminals: [{ address: 'pi-1', state: 'live', labels }], liveOwners: new Set([owner]) };
const notices = projectSpaceNotifications({ feeds: [feed], space, now, read: 'ready', errors: [], scope });
assert.deepEqual(notices.rows.map(row => `${row.name} ${row.action}`), [`${owner} is waiting on 1 decision`, `${owner} posted a status update`]);

async function moveScenes() {
  const [progressSource, rowSource, toastSource] = await Promise.all(moveModPaths.map(source));
  const progress = modExport(progressSource, { cleanDisplayName }, '{ createMoveDisplays, MOVE_DISPLAYS_KEY, MOVE_POPUPS_KEY, dismissMoveToast }');
  const row = modExport(rowSource, { div, h_flex, v_flex }, '{ renderMoveStatus, renderMoveRow }');
  const sessionId = moveSession;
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
      views: model.value(),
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
const sidebarVite = await createServer({ root, cacheDir: join(work, 'vite'), configFile: false,
  server: { middlewareMode: true, hmr: false }, appType: 'custom' });
let renderSidebar, labelContract;
try {
  const contracts = await sidebarVite.ssrLoadModule('/packages/herdr/src/contracts.ts');
  labelContract = contracts.HerdrLabelContract;
  renderSidebar = await loadSidebar({ source,
    ui: { View, div, svg, image, v_flex, h_flex, Scrollbar: ui['gpui-base'].Scrollbar, TextView: ui['gpui-base'].TextView } });
} finally { await sidebarVite.close(); }

const spacePanes = { pane: 'pane-1', tab: 'work' };
function sidebar(scene) {
  const roaming = scene === 'roaming', grid = scene === 'herdr-grid';
  const agent = (address, name, status, placement, focused = false) => ({
    address, terminal: address, title: name, status, focused, ...placement, program: { key: 'pi', name: 'pi', agent: true },
  });
  const shop = { space: space.id, space_name: space.name, cwd };
  const agents = [agent('pi-1', owner, 'done', { ...shop, ...spacePanes }, !grid),
    agent(`${roaming || grid ? `${remote}/` : ''}pi-2`, teammate, 'done', { ...shop, pane: 'pane-2', tab: 'work' }, grid)];
  if (grid) agents.push(agent('pi-3', guide, 'idle', { space: guideSpace.id, space_name: guideSpace.name, cwd: guideFolder, pane: 'pane-3', tab: 'guide' }));
  const sessionId = roaming ? moveSession : feed.sessionId;
  const rows = roaming ? [] : [worker, scout, reviewer].map(({ name, status }, i) => ({
    id: `demo-child-${i}`, ownerSessionId: sessionId, name, status,
    finishedAt: status === 'running' ? null : now - 60_000, viewer: status === 'running' ? 'viewer-1' : null,
  }));
  const terminals = agents.map(({ address, status }, i) => ({ address, status, state: 'live',
    labels: { ...labels, 'spider.session': i === 0 ? sessionId : `demo-peer-${i}` } }));
  const { spaces, agents: tree } = renderSidebar({ spaceList, agentList: agents, terminals,
    feeds: [{ ...feed, sessionId, runs: { rows, total: rows.length, truncated: false } }],
    focused: { agent: agents.find(a => a.focused).address }, sort: roaming ? 'machine' : 'grouped',
    moves: roaming ? moves?.active.views : null, machines: roaming || grid ? [{ name: remote, layout: 'ready' }] : [],
    labelContract, local, now, theme: fixtureTheme, width: roaming ? roamingSidebarWidth : sidebarWidth });
  return `<aside class="sidebar"><header class="brand">${workspaceChrome(false)}</header>
    <div class="space-list">${modHtml(spaces)}</div><div class="agent-list">${modHtml(tree)}</div>
    <div class="side-footer">${workspaceChrome(true)}</div></aside>`;
}
function rail(open) {
  const layout = () => ({ id: 'panel', hidden: !open, children: [{ id: 'panel-body', active: 'spider' }] });
  const Rail = modExport(railSource, { View, div, svg, v_flex, ...panelData, ...herdrHost, herdr: herdrHost,
    panes: () => scope.panes, terminals: () => scope.terminals, spaces: () => scope.spaces, layout, Date: { now: () => now },
    shared: key => key === `spider.dock-view/${space.id}` ? { view: 'notifications', filter: 'all' } : null,
  }, 'SpiderRail');
  const view = Object.assign(new Rail(), { entries: [], feeds: [feed], read: 'ready', errors: [], liveOwners: scope.liveOwners });
  return `<aside class="rail">${modHtml(view.render())}</aside>`;
}
function pill(name, { accent, parent = false } = {}) {
  const paint = identityPill(name, color, accent ? { labels: { 'spider.session-accent': `${name}:${accent}` }, sessionId: name } : undefined);
  return `<span class="pill ${parent ? 'parent-pill' : 'name-pill'}" style="background:${paint.background};color:${paint.text}">
    ${parent ? icon(icons['mods/spider-agents/corner-up-left.svg']) : ''}<i>${escape(name)}</i></span>`;
}
function pane(name, frame, { focused = false, machine: home = local, parent, menuOpen = false, move, accent, folder = cwd } = {}) {
  const controls = focused ? `<span class="pane-controls">${['split-right', 'split-down', 'zoom'].map(name => icon(paneIcons[name])).join('')}${icon(icons['mods/spider-chrome/x.svg'])}</span>` : '';
  return `<section class="pane ${focused ? 'focused' : ''} ${parent ? 'viewer' : ''}"><div class="pane-header">
    ${icon(icons[parent ? 'mods/spider-agents/bot.svg' : 'mods/spider-tabs/spider.svg'])}${pill(name, { accent })}${move?.pill ?? machinePill(home)}
    ${parent ? pill(parent, { parent: true, accent: ownerAccent }) : ''}<span class="cwd">${parent ? '' : escape(folder)}</span>${controls}</div>
    <div class="pane-body terminal">${frameHtml(frame, true)}</div>${menuOpen ? `<div class="machine-menu">${menuHtml}</div>` : ''}</section>`;
}
function shell(scene) {
  const [first, second, third, fourth] = frames[scene], open = false, grid = scene === 'herdr-grid';
  const ownerPane = pane(owner, first, { focused: !grid, menuOpen: !moves && scene === 'roaming',
    move: scene === 'roaming' ? moves?.active : null, accent: ownerAccent });
  const workerPane = frame => pane(worker.name, frame, { parent: owner });
  const peer = () => pane(teammate, second, { machine: remote, focused: grid, accent: peerAccent });
  const panes = (scene === 'herdr'
    ? pane(teammate, first, { accent: peerAccent }) + pane(owner, second, { focused: true, accent: ownerAccent })
    : ownerPane + peer()) + (grid ? workerPane(third) + pane(guide, fourth, { accent: guideAccent, folder: guideFolder }) : '');
  return `<main class="window herdr ${scene}">${sidebar(scene)}<div class="work"><div class="work-body no-panel">
    <div class="panes ${grid ? 'grid' : ''}">${panes}</div>${scene === 'roaming' ? moves?.active.toast ?? '' : ''}</div></div>${rail(open)}</main>${geometryStyle}`;
}
function featureShell(name) {
  return `<main class="window herdr feature"><div class="work"><div class="work-body no-panel"><div class="panes single">${pane(owner, frames[name], { focused: true, accent: ownerAccent })}</div></div></div>${rail(false)}</main>${geometryStyle}`;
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
const context = await chromium.launchPersistentContext(join(work, 'edge'), {
  channel: 'msedge', headless: true, deviceScaleFactor: 2, reducedMotion: 'reduce',
  // Use software rasterization to avoid differences between GPU compositor runs.
  args: ['--headless=new', '--use-mock-keychain', '--password-store=basic', '--no-first-run', '--disable-sync',
    '--disable-gpu', '--disable-gpu-compositing', '--force-color-profile=srgb'],
});
try {
  await context.route('**/*', route => route.abort()); // Capture is entirely offline.
  const page = context.pages()[0] ?? await context.newPage();
  const scenes = [['herdr', 1160, 536], ['roaming', 1200, 486], ['herdr-grid', 1260, 784]];
  const features = [['ledger', 900, 520], ['ledger-links', 900, 320], ['status', 900, 520], ['decisions', 900, 520], ['routing', 900, 460]];
  if (!values['banner-only']) {
    const paneColumns = {};
    for (const [name, width, height] of scenes) {
      await page.setViewportSize({ width, height });
      await page.setContent(doc(name, shell(name)));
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
    await page.setViewportSize({ width: 900, height: 520 });
    await page.setContent(doc('feature', featureShell('ledger')));
    await page.evaluate(() => document.fonts.ready);
    paneColumns.feature = await page.locator('.pane-body').evaluateAll(panes => panes.map(pane => {
      const ruler = document.createElement('span'); ruler.style.cssText = 'display:inline-block;width:1ch'; pane.append(ruler);
      const cellWidth = ruler.getBoundingClientRect().width; ruler.remove();
      return Math.floor(pane.querySelector('.row').getBoundingClientRect().width / cellWidth);
    }));
    console.log(`Pane columns: ${JSON.stringify(paneColumns)}`);
    frames = await renderFrames(paneColumns);
  }
  const captures = [
    ...scenes.map(([name, width, height]) => [name, shell(name), width, height, {
      herdr: 'Herdr workspace with two agent panes and Notifications open',
      roaming: 'A Herdr session moving to build-box, with progress in the sidebar, machine pill, and popup',
      'herdr-grid': 'Four Herdr panes with the Agents sidebar and no open panel',
    }[name]]),
    ...features.map(([name, width, height]) => [name, featureShell(name), width, height, `${name} in a Herdr session pane`]),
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
      assert.deepEqual(await page.locator('[data-mod-id="ag-list"] > [data-mod-id^="machine:"]').allTextContents(), [local, remote]);
      if (moves) {
        assert.match(await page.locator('[data-mod-id="ag-list"]').innerText(), /Copying · 12 s/);
        assert.match(await page.locator('.pane.focused [data-mod-id="spider-machine-pill"]').innerText(), /Copying · 12 s/);
        const popup = page.locator('.move-toast');
        const popupText = await popup.innerText();
        for (const phase of ['✓ Preparing', '✓ Stopping', '◆ Copying', '◇ Starting']) assert.ok(popupText.includes(phase));
        const bounds = await popup.boundingBox();
        const dock = await page.locator('.pane').last().locator('.agent-widget').boundingBox();
        assert.ok(bounds.y + bounds.height <= dock.y, 'Move popup covers the status dock');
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
    if (scenes.some(([scene]) => scene === title)) {
      assert.equal(await page.locator('.tabs').count(), 0);
      assert.deepEqual(await page.locator('[data-mod-id="spaces-list"] i').allTextContents(), spaceList.map(space => space.name));
      // The git tail shows commits behind upstream; the space's machine pill follows it.
      assert.match(await page.locator(`[data-mod-id="spaces-list"] > [data-mod-id="space-${space.id}"]`).innerText(), new RegExp(`↓3\\n${values['demo-local']}$`));
      assert.equal(await page.locator('.pane.focused .pane-controls .icon').count(), 4);
      for (const [id, count] of Object.entries(notices.counts)) {
        assert.equal(await page.locator(`[data-mod-id="rail-${id}-count"]`).innerText(), String(count));
      }
      assert.equal((await page.locator('.rail').boundingBox()).width, geometry.rail);
      assert.equal(await page.locator('.pane').count(), title === 'herdr-grid' ? 4 : 2);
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
      for (const [paneIndex, pane] of paneWidths.entries()) {
        if (title === 'herdr' && paneIndex === 1) continue; // Ledger rows are not transcript bands.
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
      assert.equal(await page.locator('[data-mod-id="rail-all-pressed"]').count(), 0);
    }
    if (title === 'herdr-grid') {
      assert.equal(await page.locator('.notice-panel').count(), 0);
      assert.match(await page.locator('[data-mod-id="ag-list"]').innerText(), new RegExp(`${guide}\\s+47m`));
    }
    if (title === 'herdr') {
      assert.equal(await page.locator('[data-mod-id="finished-toggle-pi-1"]').innerText(), '2 finished');
      assert.match(await page.locator('.pane').last().innerText(), /Ledger/);
    }
    const text = await page.locator('main').innerText();
    if (scenes.some(([scene]) => scene === title) || title === 'move-outcomes') {
      assert.ok(!text.includes(moveSession), 'The move session key must not be visible');
      assert.doesNotMatch(text, /\bdemo-(?:child|peer|move|transfer)[-\w]*\b/);
    }
    if (title !== 'routing') assert.doesNotMatch(title === 'agents-table' ? text.replace(/\baic(?=\s+task\b)/i, '') : text,
      /\b(?:aic|credits?|budget|no-model|no model yet|gpt|claude|gemini|llama|mistral)\b|\$\d|\/(?:Users|home)\//i);
    const clipped = await page.locator('.row, .pane-body, .pane-header, .window, .lockup').evaluateAll(elements => elements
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
    const grid = name === 'herdr-grid';
    const png = await capture(name, html, w, h, join(grid ? review : output, `${name}.png`));
    if (['herdr', 'roaming', 'move-outcomes'].includes(name)) await writeFile(join(review, `${name}.png`), png);
    if (!grid) sheet.push([name, alt, png]);
  }
  if (!values['banner-only']) {
    const png = await captureUsage({ page, root, work, styles, output: join(output, 'usage.png') });
    sheet.push(['usage', 'Usage dashboard with synthetic account balances and model activity', png]);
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
  await writeFile(manifest, JSON.stringify(sheet.map(([name]) => `${name}.png`)) + '\n');
} finally { await context.close(); }
