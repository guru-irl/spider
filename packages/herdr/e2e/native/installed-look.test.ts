import { describe, expect, it } from 'vitest';
import { validateInstalledLook } from './installed-look.js';
import { createNativeAppDriver } from '../harness/app.js';

function observations(): Record<string, unknown> {
  return {
    appSettings: { theme: 'spider-glass' }, piSettings: { theme: 'dracula-plus-glass' },
    appTheme: { colors: { accent: '#d9d9db' }, background: '#161618', foreground: '#f8f8f2', cursor: '#eceff4', ansi: ['#21222c','#ff5555','#50fa7b','#ffcb6b','#82aaff','#c792ea','#8be9fd','#f8f8f2','#545454','#ff6e6e','#69ff94','#ffcb6b','#d6acff','#ff92df','#a4ffff','#f8f8f2'] },
    layout: { theme: 'spider-glass', ui_font: 'CaskaydiaCove Nerd Font', terminal_opacity: 0, terminal_padding: [13, 13], colors: { chrome: '#00000000', canvas: '#00000000', hover: '#ffffff12', selected: '#ffffff14', raised: '#ffffff1c', border: '#00000000', popover: '#161618f0', surface: '#161618f0' }, children: [{ id: 'work-body', gap: 6, padding: 0, border: { width: 0.5, color: '#58585b' }, content: { tab: 'active', pane: { gap: 0, radius: 0, background: '#161618f0', border: { width: 0.5, color: '#58585b' }, focus: { width: 0.5, color: 'accent' } } }, children: [{ id: 'panel', radius: 0, border: { width: 1, color: '#58585b' }, padding: 5, background: '#161618f0' }] }] },
    piTheme: { name: 'dracula-plus-glass', vars: { base: '#161618', strip: '#101012' }, colors: { text: '', muted: '#a6a6a7', border: '#656567', borderMuted: '#58585b', scrollbarTrack: '#58585b', selectedBg: '#29292a', searchMatchBg: '#303031', userMessageBg: 'strip', customMessageBg: 'strip', toolPendingBg: 'strip', toolSuccessBg: 'strip', toolErrorBg: 'strip', thinkingLow: '#8be9fd' } },
    keys: { terminal: { 'cmd-shift-a': 'send:\u001b[97;6u', 'cmd-shift-o': 'send:\u001b[111;6u', 'cmd-shift-u': 'send:\u001b[117;6u', 'cmd-shift-m': 'send:\u001b[109;6u', 'cmd-shift-k': 'send:\u001b[107;6u', 'ctrl-v': 'original-paste' } },
    previousKeys: { terminal: { 'ctrl-v': 'original-paste' } },
  };
}
describe('installed look observations', () => {
  it('never treats valid look observations as native application ownership', async () => {
    validateInstalledLook(observations());
    let invoked = false;
    const driver = createNativeAppDriver({ binary: '/Applications/Herdr.app/Contents/MacOS/Herdr', env: { HERDR_APP_HOME: 'unowned', TMPDIR: 'unowned' }, ownPath: p => p,
      invoke: async () => { invoked = true; throw new Error('must not run'); } });
    await expect(driver.status()).rejects.toMatchObject({ code: 'isolation-unproved' });
    expect(invoked).toBe(false);
  });
  it('accepts the promised palette, surfaces, contrast and receiving key fragment', () => {
    const report = validateInstalledLook(observations());
    expect(report.contrast.some(row => row.token === 'text' && row.ratio >= 4.5)).toBe(true);
    expect(report.contrast.find(row => row.token === 'borderMuted')?.required).toBe(0);
  });
  it.each([
    { found: 'its node id', node: { id: 'status', content: { mod: 'other-mod' } } },
    { found: 'its mod', node: { id: 'other', content: { mod: 'workspace-status' } } },
  ])('rejects a bottom status bar found by $found', ({ node }) => {
    const actual = observations();
    (actual.layout as any).children.push(node);
    expect(() => validateInstalledLook(actual)).toThrow(/status bar/);
  });
  it('catches wrong active theme, tinted panes, missing keys and changed paste', () => {
    const active = observations(); (active.appSettings as Record<string, unknown>).theme = 'other';
    expect(() => validateInstalledLook(active)).toThrow(/active app theme/);
    const tinted = observations(); (tinted.appTheme as Record<string, unknown>).background = '#282a36';
    expect(() => validateInstalledLook(tinted)).toThrow(/background/);
    const keys = observations(); delete ((keys.keys as { terminal: Record<string, unknown> }).terminal)['cmd-shift-a'];
    expect(() => validateInstalledLook(keys)).toThrow(/shortcut/);
    const paste = observations(); (paste.keys as { terminal: Record<string, unknown> }).terminal['ctrl-v'] = 'changed';
    expect(() => validateInstalledLook(paste)).toThrow(/Ctrl-V/);
    const font = observations(); delete (font.layout as Record<string, unknown>).ui_font;
    expect(() => validateInstalledLook(font)).toThrow(/body font/);
  });
  it('rejects the old outer pane insets', () => {
    const sides = observations(); (sides.layout as any).children[0].padding = [0, 6];
    expect(() => validateInstalledLook(sides)).toThrow(/work padding/);
    const bottom = observations(); (bottom.layout as any).children.push({ id: 'work-foot' });
    expect(() => validateInstalledLook(bottom)).toThrow(/work-foot/);
  });
  it('rejects a blue accent in the installed app theme', () => {
    const actual = observations();
    (actual.appTheme as { colors: { accent: string } }).colors.accent = '#82aaff';
    expect(() => validateInstalledLook(actual)).toThrow(/app accent/);
  });
  it('rejects wrong pane or panel frames and borders on unrelated chrome', () => {
    const pane = observations();
    const work = (pane.layout as any).children[0];
    work.content.pane.border.color = '#00000000';
    expect(() => validateInstalledLook(pane)).toThrow(/pane border/);
    const focus = observations(); (focus.layout as any).children[0].content.pane.focus.width = 0;
    expect(() => validateInstalledLook(focus)).toThrow(/pane focus/);
    const panel = observations(); (panel.layout as any).children[0].children[0].radius = 12;
    expect(() => validateInstalledLook(panel)).toThrow(/panel radius/);
    const border = observations(); (border.layout as any).children[0].children[0].border.width = 0;
    expect(() => validateInstalledLook(border)).toThrow(/panel border/);
    const inset = observations(); (inset.layout as any).children[0].children[0].padding = 0;
    expect(() => validateInstalledLook(inset)).toThrow(/panel padding/);
    const backing = observations(); (backing.layout as any).children[0].children[0].background = '#00000000';
    expect(() => validateInstalledLook(backing)).toThrow(/panel background/);
    const unrelated = observations(); (unrelated.layout as any).children.push({ id: 'unrelated', border: { width: 1, color: '#ffffff' } });
    expect(() => validateInstalledLook(unrelated)).toThrow(/app border width/);
  });
  it('rejects palette substitutions, unreadable text, pane shadows and malformed observations', () => {
    const palette = observations(); (palette.appTheme as { ansi: string[] }).ansi[0] = '#161618';
    expect(() => validateInstalledLook(palette)).toThrow(/ANSI palette/);
    const unreadable = observations(); (unreadable.piTheme as { colors: Record<string, unknown> }).colors.muted = '#303031';
    expect(() => validateInstalledLook(unreadable)).toThrow(/contrast/);
    const shadow = observations(); (shadow.layout as { children: Record<string, unknown>[] }).children[0].shadow = { blur: 1 };
    expect(() => validateInstalledLook(shadow)).toThrow(/shadow/);
    expect(() => validateInstalledLook({})).toThrow(/observations|object/);
  });
});
