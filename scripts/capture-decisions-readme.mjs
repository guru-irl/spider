// Render the decorated 120-column rows exported by the staged screen test.
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { stripTerminalSequences, visibleWidth } from '@earendil-works/pi-tui';

const WIDTH = 120;
const PALETTE = ['#19191b', '#e8707c', '#9cce91', '#ecd894', '#7aa2f7', '#be9af7', '#81cbc1', '#d2d3d8',
  '#777781', '#ffa1a8', '#b6e4aa', '#f4e3a9', '#a8bdf7', '#d3b6fd', '#a0e2d9', '#f8f8fb'];
const rgb = (r, g, b) => `rgb(${r},${g},${b})`;
const byte = value => Number.isInteger(value) && value >= 0 && value <= 255;
function indexedColor(value) {
  if (!byte(value)) return;
  if (value < 16) return PALETTE[value];
  if (value >= 232) return rgb(...Array(3).fill(8 + (value - 232) * 10));
  const level = index => index === 0 ? 0 : 55 + index * 40;
  const cube = value - 16;
  return rgb(level(Math.floor(cube / 36)), level(Math.floor(cube / 6) % 6), level(cube % 6));
}
function escape(text) {
  return text.replace(/[<>&]/g, char => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[char]);
}
function rowHtml(row) {
  let fg, bg, bold, dim, italic, underlined, reverse;
  const runs = [];
  const sgr = /\x1b\[([\d;]*)m/g;
  function append(text) {
    const clean = stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f]/g, '');
    if (!clean) return;
    const foreground = (reverse ? bg : fg) ?? (reverse ? '#18181a' : '#dedee3');
    const background = (reverse ? fg : bg) ?? (reverse ? '#dedee3' : 'transparent');
    runs.push(`<span style="width:${visibleWidth(clean)}ch;color:${foreground};background:${background};${bold ? 'font-weight:bold;' : ''}${dim ? 'opacity:.6;' : ''}${italic ? 'font-style:italic;' : ''}${underlined ? 'text-decoration:underline;' : ''}">${escape(clean)}</span>`);
  }
  let index = 0;
  for (const match of row.matchAll(sgr)) {
    append(row.slice(index, match.index));
    index = match.index + match[0].length;
    const options = match[1].split(';').map(Number);
    for (let i = 0; i < options.length; i++) {
      const code = options[i];
      if (code === 0) { fg = bg = undefined; bold = dim = italic = underlined = reverse = false; }
      else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 3) italic = true;
      else if (code === 4) underlined = true;
      else if (code === 7) reverse = true;
      else if (code === 22) bold = dim = false;
      else if (code === 23) italic = false;
      else if (code === 24) underlined = false;
      else if (code === 27) reverse = false;
      else if (code === 39) fg = undefined;
      else if (code === 49) bg = undefined;
      else if (code >= 30 && code <= 37) fg = PALETTE[code - 30];
      else if (code >= 40 && code <= 47) bg = PALETTE[code - 40];
      else if (code >= 90 && code <= 97) fg = PALETTE[code - 82];
      else if (code >= 100 && code <= 107) bg = PALETTE[code - 92];
      else if (code === 38 || code === 48) {
        const mode = options[++i];
        let color;
        if (mode === 2) {
          const channels = options.slice(i + 1, i + 4);
          if (channels.length === 3 && channels.every(byte)) color = rgb(...channels);
          i += 3;
        } else if (mode === 5) color = indexedColor(options[++i]);
        if (color && code === 38) fg = color;
        if (color && code === 48) bg = color;
      }
    }
  }
  append(row.slice(index));
  return `<div class="row">${runs.join('')}</div>`;
}
function terminalHtml(title, rows) {
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > 100 ||
    rows.some(row => typeof row !== 'string' || /[\r\n]/.test(row) || visibleWidth(row) > WIDTH)) {
    throw new Error(`${title}: expected 1 to 100 decorated rows of at most ${WIDTH} columns`);
  }
  return `<figure aria-label="${title}">${rows.map(rowHtml).join('')}</figure>`;
}

const [input, output, mode] = process.argv.slice(2);
if (!input || !output || (mode !== undefined && mode !== '--html')) {
  throw new Error('Usage: node scripts/capture-decisions-readme.mjs <rows-json> <png> [--html]');
}
const rows = JSON.parse(await readFile(input, 'utf8'));
const html = `<!doctype html><meta charset="utf-8"><title>Spider decisions and status</title><style>
body { margin: 0; background: #101012; }
main { display: grid; gap: 14px; padding: 18px; width: max-content; }
figure { margin: 0; padding: 14px; width: ${WIDTH}ch; background: #18181a; border: 1px solid #3b3b40; border-radius: 6px;
  font: 14px/19px ui-monospace, Menlo, Consolas, monospace; font-variant-ligatures: none; }
.row { white-space: pre; height: 19px; }
.row span { display: inline-block; vertical-align: top; }
</style><main>${terminalHtml('Decisions', rows.decisions)}${terminalHtml('Status', rows.status)}</main>`;
if (mode === '--html') {
  await writeFile(output, html);
} else {
  const { chromium } = await import('@playwright/test');
  const scratch = resolve(import.meta.dirname, '../.spider/scratch');
  await mkdir(scratch, { recursive: true });
  const profile = await mkdtemp(resolve(scratch, 'decision-capture-'));
  let browser;
  try {
    browser = await chromium.launchPersistentContext(profile, {
      channel: process.env.SPIDER_PLAYWRIGHT_CHANNEL ?? 'msedge', headless: true,
      deviceScaleFactor: 2, viewport: { width: 1400, height: 1400 },
      args: ['--use-mock-keychain', '--password-store=basic', '--no-first-run', '--disable-sync'],
    });
    const page = await browser.newPage();
    await page.setContent(html);
    await page.evaluate(() => document.fonts.ready);
    await page.locator('main').screenshot({ path: output });
  } finally {
    try { await browser?.close(); }
    finally { await rm(profile, { recursive: true, force: true }); }
  }
}
