// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Gurupungav Narayanan
import { expect, test } from 'vitest';
import { readFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { parseFeed } from '../../assets/shared/feed.js';
import { parseRunViewFrame, parseSessionIpcReply, type IpcDescriptor, type RunCursor, type RunId, type RunViewFrame, type SessionId } from '../contracts.js';
import { submitViewerSteer, type ViewerSteerClient } from '../viewers/steering.js';
import { runViewer } from '../viewers/program.js';

const fixtureDir = resolve('packages/herdr/src/__tests__/fixtures/pane-release-n');
const fixture = (name: string) => readFile(join(fixtureDir, name), 'utf8');
const runId = 'fixture-run-a' as RunId;

test('decodes the release N steer replies', async () => {
  const accepted = parseSessionIpcReply(await fixture('steer-accepted.json'));
  const refused = parseSessionIpcReply(await fixture('steer-refused.json'));
  expect(accepted).toEqual({ ok: true, op: 'steerRun', acknowledgement: { accepted: true, delivered: false, queued: false, delivery: 'accepted but not confirmed' } });
  expect(refused).toEqual({ ok: false, code: 'refused', reason: 'slash-prefixed', message: 'Slash commands cannot steer a run.' });
  if (!accepted || !refused) throw new Error('Release N replies failed to decode');
  const client: ViewerSteerClient = { steerRun: async (_run: RunId, text: string) => text === 'accepted' ? accepted : refused };
  expect(await submitViewerSteer(client, runId, 'accepted')).toEqual({ accepted: true, delivered: false, queued: false, delivery: 'accepted but not confirmed' });
  expect(await submitViewerSteer(client, runId, 'refused')).toEqual({ accepted: false, delivered: false, queued: false, delivery: 'refused', error: 'Slash commands cannot steer a run.' });
});

test('decodes the release N subscribeRun snapshot and transcript in the viewer', async ({ onTestFinished }) => {
  const snapshot = await fixture('subscribe-run-snapshot.json');
  const events = await fixture('subscribe-run-events.json');
  const feed = parseFeed(await fixture('live-feed.json'));
  if (!feed) throw new Error('Release N feed failed to decode');
  const input = new PassThrough(), output = new PassThrough(), status = new PassThrough();
  const abort = new AbortController();
  onTestFinished(() => { abort.abort(); input.destroy(); output.destroy(); status.destroy(); });
  let transcript = '', diagnostics = '';
  output.on('data', (bytes: Buffer) => { transcript += bytes.toString(); });
  status.on('data', (bytes: Buffer) => { diagnostics += bytes.toString(); });
  await runViewer({
    runId, sessionId: 'fixture-owner' as SessionId, feedRoot: '/__synthetic__/feed', stdin: input, stdout: output, statusOutput: status, signal: abort.signal,
    feedSource: { read: async () => ({ ...feed, ipc: { address: 'synthetic/ipc.sock', capabilityFile: 'synthetic/ipc.cap' } }), subscribe: (_listener: () => void) => () => {} },
    createClient: (_descriptor: IpcDescriptor) => ({
      subscribeRun: async (_run: RunId, _cursor: RunCursor | null, emit: (frame: RunViewFrame) => void) => {
        for (const line of [snapshot, events]) {
          const frame = parseRunViewFrame(line);
          if (!frame) throw new Error('Release N frame failed to decode');
          emit(frame);
        }
        abort.abort();
        return { closed: Promise.resolve(), dispose() {} };
      },
    }),
  });
  expect(diagnostics).toContain('[running · rpc]');
  expect(transcript).toBe('Synthetic transcript text.\n');
});
