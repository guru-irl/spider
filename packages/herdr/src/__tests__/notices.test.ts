// SPDX-License-Identifier: MIT
import { describe, expect, it } from 'vitest';
import { HerdrError } from '../client/parse.js';
import { HERDR_NOTICES, herdrErrorNotice, herdrErrorNoticeKey, remoteUnavailableNotice } from '../notices.js';
import { readFile } from 'node:fs/promises';
import { killTarget } from '../../assets/agents/move.js';
import { describeOpenFailure } from '../../assets/shared/open-failure.js';

const jargon = /\b(?:lease|capability|adoption|generation|epoch|journal|descriptor|IPC|core identity|token|ancestor)\b/i;

describe('Herdr notices', () => {
  it('uses plain, complete sentences and names the promised actions', () => {
    const messages = Object.values(HERDR_NOTICES);
    expect(messages.length).toBeGreaterThan(10);
    for (const { text, action } of messages) {
      expect(text).toMatch(/^[A-Z]/);
      expect(text).toMatch(/\.$/);
      expect(text).not.toContain('—');
      expect(text).not.toMatch(jargon);
      if (action) expect(text).toContain(action);
    }
  });

  it('gives each catalog code its own message', () => {
    const texts = Object.values(HERDR_NOTICES).map(notice => notice.text);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('explains a feed stall without suggesting repairs to a working session', () => {
    const error = new HerdrError('feed-write-stalled', 'private detail');
    expect(herdrErrorNoticeKey(error)).toBe('feedWriteStalled');
    expect(herdrErrorNotice(error)).toBe("Spider couldn't update this session's sidebar status for 20 seconds. It keeps retrying, and everything else still works.");
    expect(herdrErrorNotice(error)).not.toContain('private detail');
  });

  it('names only supported slash commands and the Herdr panel doctor button', () => {
    const allowed = new Set(['/reload', '/herdr-setup', 'Run doctor']);
    const seen = new Set<string>();
    for (const { text } of Object.values(HERDR_NOTICES)) {
      for (const [command] of text.matchAll(/\/[a-z][a-z0-9-]*|\bRun doctor\b/gi)) {
        expect(allowed.has(command), `${command} in ${text}`).toBe(true);
        seen.add(command);
      }
      if (/\bRun doctor\b/.test(text)) expect(text).toContain('spider panel');
      if (text.includes('/herdr-setup')) expect(text).toContain('doctor command');
    }
    expect(seen).toEqual(allowed);
  });

  it('keeps explicit-kill and durable-close confirmation copy free of internal terms', async () => {
    const messages: string[] = [];
    await killTarget({ kind: 'session', ownsSession: true, terminal: 'parent', descriptor: { generation: 'gen' } }, {
      ipc: async () => { throw new Error('No action before confirmation'); }, run() { throw new Error('No native kill'); },
      confirm: spec => { messages.push(String(spec.title), String(spec.detail)); },
    });
    const pane = await readFile(new URL('../../assets/mods/spider-pane/main.js', import.meta.url), 'utf8');
    const close = pane.slice(pane.indexOf('  closePane(args) {'), pane.indexOf('  close() {'));
    for (const match of close.matchAll(/\b(?:title|detail):\s*("(?:[^"\\]|\\.)*")/g)) messages.push(JSON.parse(match[1]));
    expect(messages).toHaveLength(4);
    for (const text of messages) { expect(text).not.toMatch(jargon); expect(text).toMatch(/[.!?]$/); }
  });

  it.each(['unsafe-feed-path', 'feed-too-large', 'invalid-feed'])('gives reader failure %s plain recovery advice', code => {
    const text = herdrErrorNotice(new HerdrError(code, 'private descriptor details'));
    expect(text).toBe(HERDR_NOTICES.feedRefresh.text); expect(text).not.toMatch(jargon);
  });

  it('explains a failed session handoff without exposing internals', () => {
    expect(herdrErrorNotice(new HerdrError('lease-token-invalid', 'Lease adoption requires the launcher capability')))
      .toBe("Spider couldn't register this session with Herdr, so reopening it later may not work. This session still works. Close and reopen the session in Herdr.");
  });

  it.each([
    ['caller-mismatch', "This session isn't running in the Herdr pane it belongs to, so spider's Herdr features are off here. Close this session and open a new session in Herdr."],
    ['unavailable', "Herdr couldn't respond to spider, so some Herdr features may not work. Everything else in spider still works. Run /herdr-setup to print the doctor command for this machine."],
    ['invalid-reply', "Herdr sent a response spider couldn't understand, so the sidebar or panes may be out of date. Run /reload once Herdr is running. If that doesn't help, run /herdr-setup to print the doctor command for this machine."],
    ['pane-timeout', "Herdr couldn't open a pane for this session. The session and other spider features still work. Try opening the pane again, or run /herdr-setup to print the doctor command for this machine."],
    ['session-unavailable', "Spider couldn't open this view because its session is no longer active. Open a session and try again."],
    ['invalid-journal', "Spider couldn't read some saved Herdr session information. Other Herdr features may still work. Use Run doctor in the spider panel, or run /herdr-setup to print the doctor command for this machine."],
    ['core-epoch-unavailable', "Spider couldn't start its Herdr features in this session. Everything else in spider still works. Run /herdr-setup to print the doctor command for this machine."],
    ['remote-home-probe-failed', "Spider couldn't start the remote command. Your session and local commands still work. Use Run doctor in the spider panel, or run /herdr-setup to print the doctor command for this machine."],
  ])('explains %s without exposing its internal error', (code, expected) => {
    expect(herdrErrorNotice(new HerdrError(code, 'private detail'))).toBe(expected);
  });

  it.each([
    ['viewer-exited', 'The viewer stopped while starting. Use Run doctor in the spider panel, or run /herdr-setup to print the doctor command for this machine.'],
    ['pane-not-owned', "Herdr couldn't open or move this pane. The session still works. Try again."],
    ['owner-unplaced', "Herdr couldn't find the session pane, so it couldn't open the viewer. The session still works. Open the session pane and try again."],
    ['owner-tab-changed', 'The session moved while Herdr was opening its pane. The session still works. Try opening the pane again.'],
    ['observer-unplaced', "Herdr couldn't open a pane for this command. The command may still be running. Try opening the pane again."],
    ['observer-timeout', "Herdr couldn't open a pane for this command. The command may still be running. Try opening the pane again."],
    ['auxiliary-disabled', 'This tab has no free pane slot. The session still works. Close a pane and try again.'],
    ['agent-pane-protected', "Spider couldn't change this session pane because it is protected. The session still works."],
    ['viewer-closing', 'The live viewer is still closing. The run is finished. Open the saved view again.'],
    ['run-finished', 'This run has already finished. Open its saved view instead.'],
  ])('describes %s accurately', (code, expected) => {
    expect(herdrErrorNotice(new HerdrError(code, 'private detail'))).toBe(expected);
  });

  it('explains a viewer startup failure in the pane opener', () => {
    expect(describeOpenFailure({ ok: false, code: 'unavailable', message: 'viewer-exited' }))
      .toBe('The viewer stopped while starting');
  });

  it('does not catalog the suppressed pane-removal diagnostic', () => {
    expect(HERDR_NOTICES).not.toHaveProperty('paneHideSlow');
    expect(herdrErrorNotice(new HerdrError('pane-removal-timeout', 'private detail')))
      .toBe("Spider's Herdr features hit a problem in this session. Everything else in spider still works. Use Run doctor in the spider panel, or run /herdr-setup to print the doctor command for this machine (pane-removal-timeout).");
  });

  it('describes a missing command viewer launcher as a setup problem', () => {
    expect(herdrErrorNotice(new HerdrError('remote-observer-unavailable', 'missing launcher'))).toBe(HERDR_NOTICES.generic.text);
  });

  it('explains an output timeout without suggesting doctor', () => {
    const error = new HerdrError('output-unavailable', 'private detail', { jobId: '01234567-89ab-4cde-8123-456789abcdef', machine: 'build-box.invalid' });
    const message = herdrErrorNotice(error);
    expect(message).toBe("Spider couldn't read output for job 01234567 on build-box.invalid. The result shows as unknown for now. The command itself isn't affected.");
    expect(message).not.toMatch(/doctor/i);
    expect(HERDR_NOTICES[herdrErrorNoticeKey(error)].action).toBeNull();
  });

  it('sanitizes output timeout identifiers and handles missing details', () => {
    const error = new HerdrError('output-unavailable', 'private detail', { jobId: 'abcd\nxyz-more', machine: 'build\x1b[31m-box.invalid' });
    expect(herdrErrorNotice(error)).toBe("Spider couldn't read output for job abcd?xyz on build??31m-box.invalid. The result shows as unknown for now. The command itself isn't affected.");
    expect(herdrErrorNotice(new HerdrError('output-unavailable', 'private detail'))).toBe("Spider couldn't read output for job unknown on unknown. The result shows as unknown for now. The command itself isn't affected.");
  });

  it('gives an unknown error code and a concrete next step without exposing raw details', () => {
    expect(herdrErrorNotice(new HerdrError('future-failure', 'secret details')))
      .toBe("Spider's Herdr features hit a problem in this session. Everything else in spider still works. Use Run doctor in the spider panel, or run /herdr-setup to print the doctor command for this machine (future-failure).");
    expect(herdrErrorNotice(new Error('secret details')))
      .toBe("Spider's Herdr features hit a problem in this session. Everything else in spider still works. Use Run doctor in the spider panel, or run /herdr-setup to print the doctor command for this machine.");
    expect(herdrErrorNotice(new HerdrError('constructor', 'secret details')))
      .toBe("Spider's Herdr features hit a problem in this session. Everything else in spider still works. Use Run doctor in the spider panel, or run /herdr-setup to print the doctor command for this machine (constructor).");
  });
});


it('shows actionable setup refusals with every session name in the panel', () => {
  const notice = herdrErrorNotice(new HerdrError('running-session-unplaced', 'internal fallback', { sessions: ['First', 'Second'] }));
  expect(herdrErrorNoticeKey(new HerdrError('running-session-unplaced', ''))).not.toBe('generic');
  expect(notice).toContain('Setup left "Second" running');
  expect(notice).toContain('Setup left "First" running');
  expect(notice).toContain('/reload in that session');
  expect(notice).toContain('/herdr-setup prints the command.');
  expect(notice).not.toContain('running-session-unplaced');
});

it.each([
  ['reply-too-large', 'a reply exceeded its byte limit'],
  ['invalid-reply', 'a reply could not be read'],
  ['missing-hc', 'the core command could not start'],
  ['spawn-error', 'the core command could not start'],
  ['unknown-external-code', 'the connection could not be established'],
])('remote failure %s uses catalog wording rather than external text', (code, cause) => {
  const notice = remoteUnavailableNotice(new HerdrError(code, 'private-terminal /private/binary untrusted-core-text'), 'session', 'monitor');
  expect(notice).toContain(cause);
  expect(notice).not.toMatch(/private-terminal|private\/binary|untrusted-core-text/);
  expect(notice).toContain('Use Run doctor in the spider panel');
});

it.each([['terminal-core-mismatch', 'retired'], ['core-unavailable', 'coreDown'], ['invalid-config', 'configProblem']] as const)('remote %s keeps its specific recovery guidance', (code, key) => {
  expect(remoteUnavailableNotice(new HerdrError(code, 'untrusted'), 'session', 'activation')).toBe(HERDR_NOTICES[key].text);
});

it('subagent failures name an action the child can take instead of UI commands', () => {
  const notice = remoteUnavailableNotice(new HerdrError('invalid-reply', 'private'), 'subagent', 'monitor');
  expect(notice).toContain('Report back so the parent can restore Herdr and start a new run');
  expect(notice).not.toMatch(/\/reload|Run doctor|\/herdr-setup|private/);
});
