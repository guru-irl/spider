// SPDX-License-Identifier: MIT
import { expect, it } from 'vitest';
import { createJobStore } from '../jobs/store.js';
import { herdrErrorNotice } from '../notices.js';
import { monitorFixture, on, program } from './herdr-monitor-fixture.js';

it.each([[true, false, true], [false, false, true], [false, true, true], [false, false, false]])('a lost launch reply without release reports no start (events: %s, created observed: %s, terminal made: %s)', async (eventsAvailable, createdObserved, terminalMade) => {
  const h = await monitorFixture(), events = h.hc.events, run = h.hc.run;
  let online = true, launches = 0;
  const writes: string[] = [];
  h.hc.events = () => {
    const stream = events();
    return { ...stream, get ready() { return online ? stream.ready : Promise.reject(new Error('events unavailable')); },
      subscribe: listener => stream.subscribe(event => { if (event.type !== 'created' || createdObserved) listener(event); }) };
  };
  h.hc.run = async request => { launches++; if (terminalMade) await run(request); online = eventsAvailable; throw new Error('launch reply lost'); };
  h.hc.fileWrite = async (_machine, path) => { writes.push(path); };
  const error = await h.monitor().start(program, h.owner, on, {}).catch(error => error);
  expect(error).toMatchObject({ code: eventsAvailable ? 'launch-uncertain' : 'launch-failed', details: { releaseNotStarted: true } });
  expect(String(error)).toMatch(/command did not start/i);
  expect(herdrErrorNotice(error)).toMatch(/command did not start/i);
  expect(launches).toBe(1);
  expect(h.terminals.size).toBe(terminalMade ? 1 : 0);
  expect(writes.filter(path => path.endsWith('/release.json'))).toEqual([]);
  expect((await createJobStore(h.f.root, h.owner.sessionId).read()).jobs[0].phase.kind).toBe(eventsAvailable ? 'preparing' : 'launch-failed');
});
